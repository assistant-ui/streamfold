import assert from "node:assert/strict";
import test from "node:test";
import { toAISdkStream } from "@mastra/ai-sdk";
import { Agent } from "@mastra/core/agent";
import { noopLogger } from "@mastra/core/logger";
import { createTool } from "@mastra/core/tools";
import { MockLanguageModelV4 } from "ai/test";
import { readStructured } from "streamfold";
import { vercelAI } from "streamfold/vercel-ai";
import { z } from "zod";
import { mastraAgent, readToolInputs } from "./mastra.mjs";

// LanguageModelV4 stream parts, as a provider integration would emit them.
const usage = {
  inputTokens: { total: 12, noCache: 12, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 24, text: 24, reasoning: 0 },
};
const streamStart = { type: "stream-start", warnings: [] };
const toolStart = (id, toolName = "weather") => ({ type: "tool-input-start", id, toolName });
const toolDelta = (id, delta) => ({ type: "tool-input-delta", id, delta });
const toolEnd = (id) => ({ type: "tool-input-end", id });
const toolCall = (id, input, toolName = "weather") => ({
  type: "tool-call",
  toolCallId: id,
  toolName,
  input,
});
const finish = (unified, raw) => ({ type: "finish", finishReason: { unified, raw }, usage });
const text = (value) => [
  { type: "text-start", id: "text" },
  { type: "text-delta", id: "text", delta: value },
  { type: "text-end", id: "text" },
];
// One streamed call: its fragments, the close, and the provider's whole input.
const call = (id, fragments) => [
  toolStart(id),
  ...fragments.map((fragment) => toolDelta(id, fragment)),
  toolEnd(id),
  toolCall(id, fragments.join("")),
];
const answer = (value) => [streamStart, ...text(value), finish("stop", "stop")];

// Holds the model stream open until the run is aborted or cancelled.
const STALL = Symbol("stall");

/**
 * A model that answers each request with the next script. A script is a list
 * of stream parts. A promise in it holds the stream until it resolves, an
 * Error fails the stream, and STALL keeps it open.
 */
function scriptedModel(scripts, modelId = "scripted") {
  const requests = [];
  const model = new MockLanguageModelV4({
    modelId,
    doStream: async ({ abortSignal }) => {
      const script = scripts[requests.length];
      if (script === undefined) throw new Error(`No script for request ${requests.length + 1}.`);
      const request = { signal: abortSignal, cancelled: undefined };
      requests.push(request);
      let index = 0;
      return {
        stream: new ReadableStream(
          {
            async pull(controller) {
              let part = script[index++];
              while (part instanceof Promise) {
                await part;
                part = script[index++];
              }
              if (part === STALL) return new Promise(() => {});
              if (part instanceof Error) controller.error(part);
              else if (part === undefined) controller.close();
              else controller.enqueue(part);
            },
            cancel(reason) {
              request.cancelled = reason;
            },
          },
          { highWaterMark: 0 },
        ),
      };
    },
  });
  return { model, requests };
}

function weatherAgent(model) {
  const executed = [];
  const agent = new Agent({
    id: "weather-agent",
    name: "Weather agent",
    instructions: "Use the weather tool.",
    model,
    tools: {
      weather: createTool({
        id: "weather",
        description: "Get the weather for a city.",
        inputSchema: z.object({ city: z.string(), units: z.string().optional() }),
        execute: async (input) => {
          executed.push(input);
          return { forecast: "sunny" };
        },
      }),
    },
  });
  // Failing runs log through Mastra's console logger otherwise.
  agent.__registerPrimitives({ logger: noopLogger });
  return { agent, executed };
}

// The reader inside `readToolInputs`, without its error text or run abort, and
// with the pool exposed for cleanup checks.
function readWithPool(output, integration = mastraAgent) {
  const reader = { pool: undefined, updates: undefined };
  reader.updates = readStructured(toAISdkStream(output, { from: "agent", version: "v7" }), {
    integration(pool, options) {
      reader.pool = pool;
      return integration(pool, options);
    },
    limits: { snapshots: "immutable" },
  });
  return reader;
}

const summary = (updates) =>
  updates.map(({ type, id, partialValue }) => [type, id, partialValue]);
const collect = async (updates, into = []) => {
  for await (const update of updates) into.push(update);
  return into;
};
// Each fullStream replays the run's chunks and closes once the run has stopped.
const settled = async (output) => {
  for await (const _ of output.fullStream);
};

test("native fullStream chunks yield no tool input; toAISdkStream chunks do", async () => {
  const script = [
    streamStart,
    ...call("call_weather", ['{"city":"San', ' Francisco"}']),
    finish("tool-calls", "tool_calls"),
  ];
  const native = await weatherAgent(scriptedModel([script, answer("Sunny.")]).model).agent.stream(
    "Weather in San Francisco?",
  );
  const chunks = [];
  const diagnostics = [];
  async function* recorded() {
    for await (const chunk of native.fullStream) {
      chunks.push(chunk);
      yield chunk;
    }
  }
  const nativeUpdates = await collect(
    readStructured(recorded(), {
      integration: vercelAI,
      limits: { snapshots: "immutable" },
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic.code),
    }),
  );
  assert.deepEqual(nativeUpdates, []);
  assert.ok(diagnostics.includes("UNMATCHED_TOOL_EVENT"));
  // Mastra keeps the call ID and argument text under `payload`.
  assert.deepEqual(
    chunks
      .filter(({ type }) => type.startsWith("tool-call"))
      .map(({ type, payload }) => [type, payload.toolCallId, payload.argsTextDelta ?? payload.args]),
    [
      ["tool-call-input-streaming-start", "call_weather", undefined],
      ["tool-call-delta", "call_weather", '{"city":"San'],
      ["tool-call-delta", "call_weather", ' Francisco"}'],
      ["tool-call-input-streaming-end", "call_weather", undefined],
      ["tool-call", "call_weather", { city: "San Francisco" }],
    ],
  );

  const output = await weatherAgent(scriptedModel([script, answer("Sunny.")]).model).agent.stream(
    "Weather in San Francisco?",
  );
  const updates = await collect(
    readStructured(toAISdkStream(output, { from: "agent" }), {
      integration: vercelAI,
      limits: { snapshots: "immutable" },
    }),
  );
  assert.deepEqual(summary(updates), [
    ["start", "call_weather", undefined],
    ["update", "call_weather", { city: "San" }],
    ["update", "call_weather", { city: "San Francisco" }],
    ["complete", "call_weather", { city: "San Francisco" }],
  ]);
});

test("one call in fragments shows partial input before its JSON closes", async () => {
  const fragments = ['{"city":"San', " Fran", 'cisco","units":"cel', 'sius"}'];
  const script = () => [
    [streamStart, ...call("call_weather", fragments), finish("tool-calls", "tool_calls")],
    answer("Sunny in San Francisco."),
  ];
  const { agent, executed } = weatherAgent(scriptedModel(script()).model);
  let output;
  const updates = await collect(
    readToolInputs(async (signal) => (output = await agent.stream("Weather?", { abortSignal: signal }))),
  );
  assert.deepEqual(summary(updates), [
    ["start", "call_weather", undefined],
    ["update", "call_weather", { city: "San" }],
    ["update", "call_weather", { city: "San Fran" }],
    ["update", "call_weather", { city: "San Francisco", units: "cel" }],
    ["update", "call_weather", { city: "San Francisco", units: "celsius" }],
    ["complete", "call_weather", { city: "San Francisco", units: "celsius" }],
  ]);
  assert.ok(Object.isFrozen(updates[2].partialValue));
  assert.deepEqual(executed, [{ city: "San Francisco", units: "celsius" }]);
  assert.equal(output.status, "success");
  assert.equal(await output.text, "Sunny in San Francisco.");

  const reader = readWithPool(await weatherAgent(scriptedModel(script()).model).agent.stream("Weather?"));
  assert.deepEqual(summary(await collect(reader.updates)), summary(updates));
  assert.equal(reader.pool.size, 0);
});

test("two interleaved calls complete separately, and a call in the next step still reads", async () => {
  const scripts = () => [
    [
      streamStart,
      toolStart("call_paris"),
      toolStart("call_tokyo"),
      toolDelta("call_paris", '{"city":"Pa'),
      toolDelta("call_tokyo", '{"city":"To'),
      toolDelta("call_paris", 'ris"}'),
      toolDelta("call_tokyo", 'kyo"}'),
      toolEnd("call_paris"),
      toolEnd("call_tokyo"),
      toolCall("call_paris", '{"city":"Paris"}'),
      toolCall("call_tokyo", '{"city":"Tokyo"}'),
      finish("tool-calls", "tool_calls"),
    ],
    [streamStart, ...call("call_oslo", ['{"city":', '"Oslo"}']), finish("tool-calls", "tool_calls")],
    answer("Sunny everywhere."),
  ];
  const { agent, executed } = weatherAgent(scriptedModel(scripts()).model);
  const updates = await collect(
    readToolInputs((signal) => agent.stream("Weather?", { abortSignal: signal, maxSteps: 3 })),
  );
  assert.deepEqual(summary(updates), [
    ["start", "call_paris", undefined],
    ["start", "call_tokyo", undefined],
    ["update", "call_paris", { city: "Pa" }],
    ["update", "call_tokyo", { city: "To" }],
    ["update", "call_paris", { city: "Paris" }],
    ["update", "call_tokyo", { city: "Tokyo" }],
    ["complete", "call_paris", { city: "Paris" }],
    ["complete", "call_tokyo", { city: "Tokyo" }],
    ["start", "call_oslo", undefined],
    ["update", "call_oslo", {}],
    ["update", "call_oslo", { city: "Oslo" }],
    ["complete", "call_oslo", { city: "Oslo" }],
  ]);
  assert.deepEqual(executed, [{ city: "Paris" }, { city: "Tokyo" }, { city: "Oslo" }]);

  const reader = readWithPool(
    await weatherAgent(scriptedModel(scripts()).model).agent.stream("Weather?", { maxSteps: 3 }),
  );
  assert.deepEqual(summary(await collect(reader.updates)), summary(updates));
  assert.equal(reader.pool.size, 0);
});

test("a failed run rejects with Mastra's error message and discards the pending call", async () => {
  const failure = Object.assign(new Error("upstream reset"), { statusCode: 503 });
  const script = () => [
    [streamStart, toolStart("call_weather"), toolDelta("call_weather", '{"city":"Par'), { type: "error", error: failure }],
  ];
  const { agent, executed } = weatherAgent(scriptedModel(script()).model);
  let output;
  const errors = [];
  const updates = [];
  await assert.rejects(
    collect(
      readToolInputs(
        async (signal) =>
          (output = await agent.stream("Weather?", {
            abortSignal: signal,
            onError: ({ error }) => errors.push(error),
          })),
      ),
      updates,
    ),
    (error) => {
      // The UI message stream carries only error text; by default that is the
      // whole error as JSON with its stack.
      assert.equal(error.message, "upstream reset");
      assert.equal(error.code, "INTEGRATION_ERROR");
      return true;
    },
  );
  assert.deepEqual(summary(updates), [
    ["start", "call_weather", undefined],
    ["update", "call_weather", { city: "Par" }],
  ]);
  await settled(output);
  // Mastra keeps the original error object for its callbacks and its result.
  assert.deepEqual(errors, [failure]);
  assert.equal(output.error, failure);
  assert.equal(output.status, "failed");
  assert.deepEqual(executed, []);

  const pooled = await weatherAgent(scriptedModel(script()).model).agent.stream("Weather?");
  const reader = readWithPool(pooled);
  await assert.rejects(collect(reader.updates), { code: "INTEGRATION_ERROR" });
  await settled(pooled);
  assert.equal(reader.pool.size, 0);
});

for (const retriedId of ["call_retry", "call_first"]) {
  test(`a fallback after a mid-call failure discards the abandoned call (${retriedId === "call_first" ? "same" : "new"} call ID)`, async () => {
    const models = () => {
      // Mastra falls back at once on an error its retry processor doesn't
      // match; a connection reset is retried on the same model first.
      const primary = scriptedModel(
        [[streamStart, toolStart("call_first"), toolDelta("call_first", '{"city":"Par'), new Error("stream closed")]],
        "primary",
      );
      const backup = scriptedModel(
        [[streamStart, ...call(retriedId, ['{"city":"Pa', 'ris"}']), finish("tool-calls", "tool_calls")]],
        "backup",
      );
      return [{ model: primary.model }, { model: backup.model }];
    };

    // vercelAI alone keeps the abandoned call open, though the run succeeds.
    const plainOutput = await weatherAgent(models()).agent.stream("Weather?", { maxSteps: 1 });
    const plain = readWithPool(plainOutput, vercelAI);
    await assert.rejects(collect(plain.updates), {
      code: retriedId === "call_first" ? "DUPLICATE_STREAM" : "INCOMPLETE_JSON",
    });
    await settled(plainOutput);
    assert.equal(plainOutput.status, "success");

    const { agent, executed } = weatherAgent(models());
    let output;
    const updates = await collect(
      readToolInputs(
        async (signal) =>
          (output = await agent.stream("Weather?", { abortSignal: signal, maxSteps: 1 })),
      ),
    );
    assert.deepEqual(summary(updates), [
      ["start", "call_first", undefined],
      ["update", "call_first", { city: "Par" }],
      ["start", retriedId, undefined],
      ["update", retriedId, { city: "Pa" }],
      ["update", retriedId, { city: "Paris" }],
      ["complete", retriedId, { city: "Paris" }],
    ]);
    assert.deepEqual(executed, [{ city: "Paris" }]);
    assert.equal(output.status, "success");

    const reader = readWithPool(await weatherAgent(models()).agent.stream("Weather?", { maxSteps: 1 }));
    assert.deepEqual(summary(await collect(reader.updates)), summary(updates));
    assert.equal(reader.pool.size, 0);
  });
}

test("a retry after a connection reset discards the abandoned call", { timeout: 10000 }, async () => {
  // Mastra's default error processors retry a connection reset after a 1s backoff.
  const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
  const { model, requests } = scriptedModel([
    [streamStart, toolStart("call_first"), toolDelta("call_first", '{"city":"Par'), reset],
    [streamStart, ...call("call_retry", ['{"city":"Paris"}']), finish("tool-calls", "tool_calls")],
  ]);
  const { agent, executed } = weatherAgent(model);
  let output;
  const updates = await collect(
    readToolInputs(
      async (signal) => (output = await agent.stream("Weather?", { abortSignal: signal, maxSteps: 1 })),
    ),
  );
  assert.deepEqual(summary(updates), [
    ["start", "call_first", undefined],
    ["update", "call_first", { city: "Par" }],
    ["start", "call_retry", undefined],
    ["update", "call_retry", { city: "Paris" }],
    ["complete", "call_retry", { city: "Paris" }],
  ]);
  assert.equal(requests.length, 2);
  assert.deepEqual(executed, [{ city: "Paris" }]);
  assert.equal(output.status, "success");
});

test("a call cut off by the length limit fails the read at finish", async () => {
  const { agent, executed } = weatherAgent(
    scriptedModel([
      [streamStart, toolStart("call_weather"), toolDelta("call_weather", '{"city":"Par'), finish("length", "max_tokens")],
    ]).model,
  );
  let output;
  const updates = [];
  await assert.rejects(
    collect(
      readToolInputs(async (signal) => (output = await agent.stream("Weather?", { abortSignal: signal }))),
      updates,
    ),
    { code: "INCOMPLETE_JSON" },
  );
  assert.deepEqual(summary(updates), [
    ["start", "call_weather", undefined],
    ["update", "call_weather", { city: "Par" }],
  ]);
  await settled(output);
  assert.deepEqual(executed, []);
});

const stalledCall = [streamStart, toolStart("call_weather"), toolDelta("call_weather", '{"city":"Par'), STALL];

test("aborting a pending read rejects with the reason and cancels the run", { timeout: 5000 }, async () => {
  const { model, requests } = scriptedModel([stalledCall]);
  const { agent } = weatherAgent(model);
  const controller = new AbortController();
  const reason = new Error("stop preview");
  let output;
  const reader = readToolInputs(
    async (signal) => (output = await agent.stream("Weather?", { abortSignal: signal })),
    { signal: controller.signal },
  );
  const updates = [(await reader.next()).value, (await reader.next()).value];
  assert.deepEqual(summary(updates), [
    ["start", "call_weather", undefined],
    ["update", "call_weather", { city: "Par" }],
  ]);
  // The model is waiting for its next part.
  const pending = reader.next();
  controller.abort(reason);
  await assert.rejects(pending, (error) => error === reason);
  await settled(output);
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(requests[0].cancelled, reason);
  assert.equal(output.status, "canceled");
});

// Pauses the model mid-call until the test releases it.
function gatedCall() {
  const gate = Promise.withResolvers();
  const script = [
    streamStart,
    toolStart("call_weather"),
    toolDelta("call_weather", '{"city":"Par'),
    gate.promise,
    toolDelta("call_weather", 'is"}'),
    toolEnd("call_weather"),
    toolCall("call_weather", '{"city":"Paris"}'),
    finish("tool-calls", "tool_calls"),
  ];
  return { script, release: gate.resolve };
}

test("leaving the loop early aborts the run and cancels the model stream", { timeout: 5000 }, async () => {
  const { script, release } = gatedCall();
  const { model, requests } = scriptedModel([script]);
  const { agent, executed } = weatherAgent(model);
  let output;
  for await (const update of readToolInputs(
    async (signal) => (output = await agent.stream("Weather?", { abortSignal: signal, maxSteps: 1 })),
  )) {
    if (update.type === "update") break;
  }
  release();
  await settled(output);
  assert.equal(output.status, "canceled");
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(requests[0].cancelled?.name, "AbortError");
  assert.deepEqual(executed, []);
});

test("cancelling the UI message stream alone leaves the run going", { timeout: 5000 }, async () => {
  const { script, release } = gatedCall();
  const { model, requests } = scriptedModel([script]);
  const { agent, executed } = weatherAgent(model);
  const output = await agent.stream("Weather?", { maxSteps: 1 });
  const reader = readWithPool(output);
  for await (const update of reader.updates) if (update.type === "update") break;
  assert.equal(reader.pool.size, 0);
  release();
  await settled(output);
  // The run finished the call and ran the tool after the reader left.
  assert.equal(output.status, "success");
  assert.equal(requests[0].cancelled, undefined);
  assert.deepEqual(executed, [{ city: "Paris" }]);
});

test("a failed read aborts the run", { timeout: 5000 }, async () => {
  const { model, requests } = scriptedModel([
    [streamStart, toolStart("call_weather"), toolDelta("call_weather", '{"city":]'), STALL],
  ]);
  const { agent } = weatherAgent(model);
  let output;
  await assert.rejects(
    collect(readToolInputs(async (signal) => (output = await agent.stream("Weather?", { abortSignal: signal })))),
    { code: "MISMATCHED_CLOSING" },
  );
  await settled(output);
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(requests[0].cancelled?.name, "AbortError");
  assert.equal(output.status, "canceled");
});

test("an aborted signal rejects before the run starts", async () => {
  const controller = new AbortController();
  const reason = new Error("already stopped");
  controller.abort(reason);
  let started = false;
  await assert.rejects(
    collect(
      readToolInputs(
        async () => {
          started = true;
          throw new Error("unreachable");
        },
        { signal: controller.signal },
      ),
    ),
    (error) => error === reason,
  );
  assert.equal(started, false);
});
