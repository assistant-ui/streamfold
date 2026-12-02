import assert from "node:assert/strict";
import test from "node:test";
import { DefaultChatTransport, streamText, tool } from "ai";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { z } from "zod";
import { readStructured } from "../packages/core/src/index.js";
import { vercelAI } from "../packages/core/src/vercel-ai.js";

const sdkToolCall = (streamed, inputSchema = z.object({ city: z.string() }), {
  input = '{"city":"Paris"}', failure, finishReason = failure ? "error" : "tool-calls",
} = {}) => {
  const chunks = [
    { type: "stream-start", warnings: [] },
    ...(streamed ? [
      { type: "tool-input-start", id: "weather-1", toolName: "weather" },
      { type: "tool-input-delta", id: "weather-1", delta: input },
      ...(finishReason === "error" ? [] : [{ type: "tool-input-end", id: "weather-1" }]),
    ] : []),
    ...(failure ? [{ type: "error", error: failure }]
      : finishReason === "error" ? []
        : [{ type: "tool-call", toolCallId: "weather-1", toolName: "weather", input }]),
    {
      type: "finish",
      finishReason: { unified: finishReason, raw: finishReason === "error" ? "error" : "tool_calls" },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
    },
  ];
  return streamText({
    model: new MockLanguageModelV4({ doStream: {
      stream: simulateReadableStream({ chunks, initialDelayInMs: null, chunkDelayInMs: null }),
    } }),
    prompt: "Weather in Paris?",
    tools: { weather: tool({ description: "Get weather", inputSchema }) },
    onError() {},
  });
};

async function readSdkToolCall(streamed, inputSchema = z.object({ city: z.string() }), format = "ui") {
  const result = sdkToolCall(streamed, inputSchema);
  const updates = [];
  const source = format === "full" ? result.fullStream : result.toUIMessageStream();
  for await (const update of readStructured(source, { integration: vercelAI })) {
    if (update.type === "complete") updates.push({ id: update.id, value: update.value });
  }
  return updates;
}

test("streamed SDK arguments produce a completed tool input", async () => {
  assert.deepEqual(await readSdkToolCall(true), [{ id: "weather-1", value: { city: "Paris" } }]);
});

for (const streamed of [false, true]) {
  test(`fullStream preserves final inputs ${streamed ? "after" : "without"} deltas`, async () => {
    assert.deepEqual(await readSdkToolCall(streamed, z.object({
      city: z.string(),
      units: z.string().default("celsius"),
    }), "full"), [{ id: "weather-1", value: { city: "Paris", units: "celsius" } }]);
    assert.deepEqual(await readSdkToolCall(streamed, z.object({
      city: z.string(),
    }).transform(({ city }) => ({ location: city })), "full"), [
      { id: "weather-1", value: { location: "Paris" } },
    ]);
  });
}

test("completed SDK input survives when no argument deltas were emitted", async () => {
  assert.deepEqual(await readSdkToolCall(false), [{ id: "weather-1", value: { city: "Paris" } }]);
});

test("SDK defaults and transforms survive streamed arguments", async () => {
  for (const streamed of [false, true]) {
    assert.deepEqual(await readSdkToolCall(streamed, z.object({
      city: z.string(),
      units: z.string().default("celsius"),
    })), [{ id: "weather-1", value: { city: "Paris", units: "celsius" } }]);
    assert.deepEqual(await readSdkToolCall(streamed, z.object({
      city: z.string(),
    }).transform(({ city }) => ({ location: city }))), [
      { id: "weather-1", value: { location: "Paris" } },
    ]);
  }
});

for (const format of ["full", "ui"]) {
  for (const [kind, input] of [["no", undefined], ["complete", '{"city":"Paris"}'], ["incomplete", '{"city":']]) {
    test(`${format} SDK error finish reasons reject ${kind} pending arguments`, async () => {
      const result = sdkToolCall(input !== undefined, undefined, { input, finishReason: "error" });
      const source = format === "full" ? result.fullStream : result.toUIMessageStream();
      const completed = [];
      let ending;
      let closed = false;
      let readPastFailure = false;
      const events = (async function* () {
        try {
          for await (const event of source) {
            if (event.finishReason === "error") ending = event;
            yield event;
            if (event.finishReason === "error") readPastFailure = true;
          }
        } finally {
          closed = true;
        }
      })();
      await assert.rejects(async () => {
        for await (const update of readStructured(events, { integration: vercelAI })) {
          if (update.type === "complete") completed.push(update);
        }
      }, (error) => {
        assert.equal(ending?.type, format === "full" ? "finish-step" : "finish");
        assert.equal(error.message, "Vercel AI generation failed");
        assert.equal(error.code, "INTEGRATION_ERROR");
        assert.equal(error.eventType, ending.type);
        assert.equal(error.cause, ending);
        return true;
      });
      assert.deepEqual(completed, []);
      assert.equal(closed, true);
      assert.equal(readPastFailure, false);
    });
  }

  test(`${format} SDK abort events reject pending arguments without a shared reader signal`, { timeout: 3000 }, async () => {
    const controller = new AbortController();
    const result = streamText({
      abortSignal: controller.signal,
      model: new MockLanguageModelV4({ doStream: {
        stream: new ReadableStream({
          start(stream) {
            stream.enqueue({ type: "stream-start", warnings: [] });
            stream.enqueue({ type: "tool-input-start", id: "weather", toolName: "weather" });
            stream.enqueue({ type: "tool-input-delta", id: "weather", delta: '{"city":"Paris"}' });
          },
        }),
      } }),
      prompt: "Weather in Paris?",
      tools: { weather: tool({ inputSchema: z.object({ city: z.string() }) }) },
      onError() {},
    });
    const source = format === "full" ? result.fullStream : result.toUIMessageStream();
    let abortEvent;
    let closed = false;
    const events = (async function* () {
      try {
        for await (const event of source) {
          if (event.type === "abort") abortEvent = event;
          yield event;
          if (event.type === "tool-input-delta") controller.abort(new Error("cancelled by user"));
        }
      } finally {
        closed = true;
      }
    })();
    const completed = [];
    await assert.rejects(async () => {
      for await (const update of readStructured(events, { integration: vercelAI })) {
        if (update.type === "complete") completed.push(update);
      }
    }, (error) => {
      assert.equal(abortEvent?.type, "abort");
      assert.equal(error.message, "Error: cancelled by user");
      assert.equal(error.cause, abortEvent);
      assert.equal(error.code, "INTEGRATION_ERROR");
      return true;
    });
    assert.deepEqual(completed, []);
    assert.equal(closed, true);
  });

  for (const snapshots of ["live", "immutable"]) {
    for (const streamed of [false, true]) {
      for (const kind of ["provider-error", "invalid-input"]) {
        test(`${format} ${kind} terminates ${snapshots} input ${streamed ? "after" : "without"} deltas`, async () => {
          const providerError = new Error("provider disconnected");
          const result = sdkToolCall(streamed, undefined, kind === "provider-error"
            ? { failure: providerError }
            : { input: '{"city":42}' });
          const source = format === "full" ? result.fullStream
            : result.toUIMessageStream({ onError: (error) => error.message });
          const diagnostics = [];
          const completed = [];
          let sdkErrorEvent;
          let closed = false;
          const events = (async function* () {
            try {
              for await (const event of source) {
                if (event.type === "error" || event.type === "tool-input-error" || event.invalid === true) sdkErrorEvent = event;
                yield event;
              }
            } finally {
              closed = true;
            }
          })();
          await assert.rejects(async () => {
            for await (const update of readStructured(events, {
              integration: vercelAI, limits: { snapshots },
              onDiagnostic: (value) => diagnostics.push(value),
            })) {
              if (update.type === "complete") completed.push(update);
            }
          }, (error) => {
            assert.ok(sdkErrorEvent);
            assert.equal(error.code, "INTEGRATION_ERROR");
            assert.equal(error.adapter, "vercel-ai");
            assert.equal(error.eventType, sdkErrorEvent.type);
            if (format === "full") assert.equal(error, sdkErrorEvent.error);
            else assert.equal(error.message, sdkErrorEvent.errorText);
            if (kind === "invalid-input") assert.equal(error.id, "weather-1");
            return true;
          });
          assert.deepEqual(completed, []);
          assert.equal(closed, true);
          assert.deepEqual(diagnostics.map(({ code }) => code), ["STREAM_ERROR"]);
        });
      }
    }
  }
}

for (const format of ["full", "ui"]) {
  test(`${format} SDK streams complete tools without argument text as empty objects`, async () => {
    for (const streamed of [false, true]) {
      const result = sdkToolCall(streamed, z.object({}), { input: "" });
      const source = format === "full" ? result.fullStream : result.toUIMessageStream();
      const completed = [];
      for await (const update of readStructured(source, { integration: vercelAI })) {
        if (update.type === "complete") completed.push([update.id, update.value]);
      }
      assert.deepEqual(completed, [["weather-1", {}]]);
    }
  });
}

for (const format of ["full", "ui"]) {
  for (const finishReason of ["length", "content-filter"]) {
    test(`${format} SDK streams reject an empty tool input cut off by ${finishReason}`, async () => {
      const chunks = [
        { type: "stream-start", warnings: [] },
        { type: "tool-input-start", id: "now-1", toolName: "now" },
        {
          type: "finish",
          finishReason: { unified: finishReason, raw: finishReason },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 },
          },
        },
      ];
      const result = streamText({
        model: new MockLanguageModelV4({ doStream: {
          stream: simulateReadableStream({ chunks, initialDelayInMs: null, chunkDelayInMs: null }),
        } }),
        prompt: "What time is it?",
        tools: { now: tool({ description: "Current time", inputSchema: z.object({}) }) },
        onError() {},
      });
      const source = format === "full" ? result.fullStream : result.toUIMessageStream();
      let ending;
      const events = (async function* () {
        for await (const event of source) {
          if (event.type === "finish-step" || event.type === "finish") ending ??= event.finishReason === undefined ? undefined : event;
          yield event;
        }
      })();
      const completed = [];
      await assert.rejects(async () => {
        for await (const update of readStructured(events, { integration: vercelAI })) {
          if (update.type === "complete") completed.push(update);
        }
      }, (error) => {
        // fullStream reports the reason on finish-step; UI streams only on finish.
        assert.equal(ending?.type, format === "full" ? "finish-step" : "finish");
        assert.equal(ending.finishReason, finishReason);
        assert.equal(error.code, "INTEGRATION_ERROR");
        assert.equal(error.id, "now-1");
        assert.equal(error.adapter, "vercel-ai");
        assert.equal(error.cause, ending);
        return true;
      });
      assert.deepEqual(completed, []);
    });
  }
}

// OpenAI custom (free-form) tools stream raw text deltas marked
// `inputEncoding: "text"`; the provider's final input is a JSON string.
const patch = "*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch";
const textEncodedToolCalls = ({ final = patch, cutOff = false } = {}) => {
  const usage = {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  };
  const call = (id, toolName, text, input = text, closed = true) => [
    { type: "tool-input-start", id, toolName, ...(toolName === "apply_patch" ? { inputEncoding: "text" } : {}) },
    { type: "tool-input-delta", id, delta: text.slice(0, 9) },
    { type: "tool-input-delta", id, delta: text.slice(9) },
    ...(closed ? [
      { type: "tool-input-end", id },
      { type: "tool-call", toolCallId: id, toolName, input },
    ] : []),
  ];
  const weather = [
    call("w1", "weather", '{"city":"Paris"}'),
    call("w2", "weather", '{"city":"Rome"}'),
  ];
  const text = call("p1", "apply_patch", patch, JSON.stringify(final), !cutOff);
  const chunks = [
    { type: "stream-start", warnings: [] },
    ...(cutOff ? [...weather[0], ...weather[1], ...text] : [...weather[0], ...text, ...weather[1]]),
    {
      type: "finish",
      finishReason: cutOff ? { unified: "length", raw: "max_output_tokens" } : { unified: "tool-calls", raw: "tool_calls" },
      usage,
    },
  ];
  return streamText({
    model: new MockLanguageModelV4({ doStream: {
      stream: simulateReadableStream({ chunks, initialDelayInMs: null, chunkDelayInMs: null }),
    } }),
    prompt: "Add a.txt, then check the weather in Paris and Rome.",
    tools: {
      weather: tool({ inputSchema: z.object({ city: z.string() }) }),
      apply_patch: tool({ inputSchema: z.string().startsWith("*** Begin Patch") }),
    },
    onError() {},
  });
};

const textEncodedSources = {
  full: (result) => result.fullStream,
  ui: (result) => result.toUIMessageStream(),
  // useChat's transport: SSE response, parsed and validated into UI message chunks.
  transport: (result) => new DefaultChatTransport({
    fetch: async () => result.toUIMessageStreamResponse(),
  }).sendMessages({
    trigger: "submit-message",
    chatId: "chat-1",
    messageId: undefined,
    messages: [],
    abortSignal: undefined,
  }),
};

for (const [format, toSource] of Object.entries(textEncodedSources)) {
  for (const [kind, options] of [
    ["valid", {}],
    ["invalid", { final: "not a patch" }],
    ["cut-off", { cutOff: true }],
  ]) {
    test(`${format} SDK streams skip ${kind} text-encoded tool input and keep reading JSON calls`, async () => {
      const seen = [];
      const events = (async function* () {
        for await (const event of await toSource(textEncodedToolCalls(options))) {
          if (event.type === "tool-input-start" && event.inputEncoding === "text") seen.push(event.type);
          if (event.toolCallId === "p1" && (event.type === "tool-input-error" || event.invalid === true)) seen.push("invalid");
          yield event;
        }
      })();
      const diagnostics = [];
      const updates = [];
      for await (const update of readStructured(events, {
        integration: vercelAI,
        onDiagnostic: (value) => diagnostics.push(value),
      })) {
        updates.push([update.type, update.id, update.type === "complete" ? update.value : undefined]);
      }
      // The SDK really sent the encoding (and, for invalid input, rejected the call).
      assert.deepEqual(seen, kind === "invalid" ? ["tool-input-start", "invalid"] : ["tool-input-start"]);
      assert.deepEqual(updates.filter(([, id]) => id === "p1"), []);
      assert.ok(updates.some(([type, id]) => type === "update" && id === "w2"));
      assert.deepEqual(updates.filter(([type]) => type === "complete"), [
        ["complete", "w1", { city: "Paris" }],
        ["complete", "w2", { city: "Rome" }],
      ]);
      assert.deepEqual(diagnostics.map(({ code, id, adapter, eventType }) => ({ code, id, adapter, eventType })), [
        { code: "SKIPPED_TOOL_CALL", id: "p1", adapter: "vercel-ai", eventType: "tool-input-start" },
      ]);
    });
  }
}
