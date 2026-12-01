import assert from "node:assert/strict";
import test from "node:test";
import {
  createAgentUIStreamResponse,
  DefaultChatTransport,
  dynamicTool,
  jsonSchema,
  readUIMessageStream,
  streamText,
  tool,
  ToolLoopAgent,
} from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { readStructured } from "streamfold";
import { vercelAI } from "streamfold/vercel-ai";
import { z } from "zod";
import { readToolInputs } from "./vercel-ai-chat-transport.mjs";

// LanguageModelV4 stream parts, as a provider integration would emit them.
const usage = {
  inputTokens: { total: 12, noCache: 12, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 24, text: 24, reasoning: 0 },
};
const streamStart = { type: "stream-start", warnings: [] };
const toolStart = (id, toolName = "weather") => ({ type: "tool-input-start", id, toolName });
const toolDelta = (id, delta) => ({ type: "tool-input-delta", id, delta });
const toolEnd = (id) => ({ type: "tool-input-end", id });
const toolCall = (id, input, toolName = "weather") => ({ type: "tool-call", toolCallId: id, toolName, input });
const finish = (unified, raw) => ({ type: "finish", finishReason: { unified, raw }, usage });
// One streamed call: its fragments, the close, and the provider's whole input.
const call = (id, fragments, toolName) => [
  toolStart(id, toolName),
  ...fragments.map((fragment) => toolDelta(id, fragment)),
  toolEnd(id),
  toolCall(id, fragments.join(""), toolName),
];
const answer = (value) => [
  streamStart,
  { type: "text-start", id: "text" },
  { type: "text-delta", id: "text", delta: value },
  { type: "text-end", id: "text" },
  finish("stop", "stop"),
];

// Holds the model stream open until the request is aborted.
const STALL = Symbol("stall");

/**
 * A model that answers each request with the next script of stream parts.
 * STALL keeps the stream open.
 */
function scriptedModel(scripts) {
  const requests = [];
  const model = new MockLanguageModelV4({
    doStream: async ({ abortSignal }) => {
      const script = scripts[requests.length];
      if (script === undefined) throw new Error(`No script for request ${requests.length + 1}.`);
      requests.push({ signal: abortSignal });
      let index = 0;
      return {
        stream: new ReadableStream(
          {
            pull(controller) {
              const part = script[index++];
              if (part === STALL) return new Promise(() => {});
              if (part === undefined) controller.close();
              else controller.enqueue(part);
            },
          },
          { highWaterMark: 0 },
        ),
      };
    },
  });
  return { model, requests };
}

/**
 * A fetch that answers each request with `handler(body, signal)`, the way a
 * route handler would. As over a real connection, aborting the request rejects
 * the fetch or errors the response body, and cancelling the body aborts the
 * handler's signal.
 */
function serve(handler) {
  const requests = [];
  const fetch = async (url, init) => {
    init.signal?.throwIfAborted();
    const server = new AbortController();
    const body = JSON.parse(init.body);
    requests.push({ url: String(url), body, signal: server.signal });
    const response = await new Promise((resolve, reject) => {
      init.signal?.addEventListener(
        "abort",
        () => {
          server.abort(init.signal.reason);
          reject(init.signal.reason);
        },
        { once: true },
      );
      Promise.resolve(handler(body, server.signal)).then(resolve, reject);
    });
    const reader = response.body.getReader();
    let client;
    const stream = new ReadableStream(
      {
        start(controller) {
          client = controller;
        },
        async pull(controller) {
          const { done, value } = await reader.read();
          if (done) controller.close();
          else controller.enqueue(value);
        },
        cancel(reason) {
          server.abort(reason);
          return reader.cancel(reason);
        },
      },
      { highWaterMark: 0 },
    );
    init.signal?.addEventListener(
      "abort",
      () => {
        server.abort(init.signal.reason);
        client.error(init.signal.reason);
        reader.cancel(init.signal.reason).catch(() => {});
      },
      { once: true },
    );
    return new Response(stream, { status: response.status, headers: response.headers });
  };
  return { fetch, requests };
}

const weather = (executed = []) =>
  tool({
    description: "Get the weather for a city.",
    inputSchema: z.object({ city: z.string(), units: z.string().optional() }),
    execute: async (input) => {
      executed.push(input);
      return { forecast: "sunny" };
    },
  });

// The server side of `useChat`: streamText with the request's abort signal.
// Errors go to `errors` instead of streamText's default console logging.
function chatServer(model, tools = { weather: weather() }, errors = []) {
  return serve(({ messages }, signal) =>
    streamText({
      model,
      tools,
      prompt: messages.map(({ parts }) => parts.map((part) => part.text).join("")).join("\n"),
      abortSignal: signal,
      onError: ({ error }) => errors.push(error),
    }).toUIMessageStreamResponse(),
  );
}

const request = {
  chatId: "chat_weather",
  messageId: undefined,
  trigger: "submit-message",
  messages: [{ id: "msg_user", role: "user", parts: [{ type: "text", text: "Weather in San Francisco?" }] }],
};
const transportFor = ({ fetch }) => new DefaultChatTransport({ api: "https://example.invalid/api/chat", fetch });
const summary = (updates) => updates.map(({ type, id, partialValue }) => [type, id, partialValue]);
const collect = async (updates, into = []) => {
  for await (const update of updates) into.push(update);
  return into;
};
const settles = async (signal) => {
  if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
  return signal.reason;
};

test("a DefaultChatTransport response previews tool input before its JSON closes", async () => {
  const fragments = ['{"city":"San', " Fran", 'cisco","units":"cel', 'sius"}'];
  const { model, requests: modelRequests } = scriptedModel([
    [streamStart, ...call("call_weather", fragments), finish("tool-calls", "tool_calls")],
  ]);
  const executed = [];
  const server = chatServer(model, { weather: weather(executed) });

  const updates = await collect(readToolInputs(transportFor(server), request));

  assert.deepEqual(summary(updates), [
    ["start", "call_weather", undefined],
    ["update", "call_weather", { city: "San" }],
    ["update", "call_weather", { city: "San Fran" }],
    ["update", "call_weather", { city: "San Francisco", units: "cel" }],
    ["update", "call_weather", { city: "San Francisco", units: "celsius" }],
    ["complete", "call_weather", { city: "San Francisco", units: "celsius" }],
  ]);
  assert.deepEqual(updates.at(-1).value, { city: "San Francisco", units: "celsius" });
  assert.ok(Object.isFrozen(updates[2].partialValue));
  // The transport posts the useChat request body; the server ran the tool once.
  assert.deepEqual(Object.keys(server.requests[0].body), ["id", "messages", "trigger"]);
  assert.equal(server.requests[0].body.id, "chat_weather");
  assert.deepEqual(executed, [{ city: "San Francisco", units: "celsius" }]);
  assert.equal(modelRequests.length, 1);
});

test("two interleaved calls in one step keep their own input", async () => {
  const { model } = scriptedModel([
    [
      streamStart,
      toolStart("call_paris"),
      toolStart("call_lima"),
      toolDelta("call_paris", '{"city":"Pa'),
      toolDelta("call_lima", '{"city":"Li'),
      toolDelta("call_paris", 'ris"}'),
      toolDelta("call_lima", 'ma"}'),
      toolEnd("call_paris"),
      toolEnd("call_lima"),
      toolCall("call_paris", '{"city":"Paris"}'),
      toolCall("call_lima", '{"city":"Lima"}'),
      finish("tool-calls", "tool_calls"),
    ],
  ]);

  const updates = await collect(readToolInputs(transportFor(chatServer(model)), request));

  assert.deepEqual(summary(updates), [
    ["start", "call_paris", undefined],
    ["start", "call_lima", undefined],
    ["update", "call_paris", { city: "Pa" }],
    ["update", "call_lima", { city: "Li" }],
    ["update", "call_paris", { city: "Paris" }],
    ["update", "call_lima", { city: "Lima" }],
    ["complete", "call_paris", { city: "Paris" }],
    ["complete", "call_lima", { city: "Lima" }],
  ]);
});

test("a ToolLoopAgent with a dynamic tool previews input across steps", async () => {
  const { model, requests: modelRequests } = scriptedModel([
    [
      streamStart,
      ...call("call_lookup", ['{"query":"wea', 'ther in Oslo"}'], "lookup"),
      finish("tool-calls", "tool_calls"),
    ],
    answer("Sunny in Oslo."),
  ]);
  const looked = [];
  const agent = new ToolLoopAgent({
    model,
    tools: {
      lookup: dynamicTool({
        description: "Look something up.",
        inputSchema: jsonSchema({ type: "object", properties: { query: { type: "string" } }, required: ["query"] }),
        execute: async (input) => {
          looked.push(input);
          return { answer: "sunny" };
        },
      }),
    },
  });
  const server = serve(({ messages }, signal) =>
    createAgentUIStreamResponse({ agent, uiMessages: messages, abortSignal: signal }),
  );
  // Record the chunks the reader sees to check the dynamic flag on the wire.
  const chunks = [];
  const transport = transportFor(server);
  const recording = {
    sendMessages: async (options) =>
      (await transport.sendMessages(options)).pipeThrough(
        new TransformStream({
          transform(chunk, controller) {
            chunks.push(chunk);
            controller.enqueue(chunk);
          },
        }),
      ),
    reconnectToStream: (options) => transport.reconnectToStream(options),
  };

  const updates = await collect(readToolInputs(recording, request));

  assert.deepEqual(summary(updates), [
    ["start", "call_lookup", undefined],
    ["update", "call_lookup", { query: "wea" }],
    ["update", "call_lookup", { query: "weather in Oslo" }],
    ["complete", "call_lookup", { query: "weather in Oslo" }],
  ]);
  assert.deepEqual(
    chunks.filter(({ type }) => type.startsWith("tool-")).map(({ type, dynamic }) => [type, dynamic]),
    [
      ["tool-input-start", true],
      ["tool-input-delta", undefined],
      ["tool-input-delta", undefined],
      ["tool-input-available", true],
      ["tool-output-available", true],
    ],
  );
  assert.deepEqual(
    chunks.map(({ type }) => type).filter((type) => type.endsWith("-step")),
    ["start-step", "finish-step", "start-step", "finish-step"],
  );
  assert.deepEqual(looked, [{ query: "weather in Oslo" }]);
  assert.equal(modelRequests.length, 2);
});

test("readUIMessageStream yields whole messages, so vercelAI reads nothing", async () => {
  const { model } = scriptedModel([
    [streamStart, ...call("call_weather", ['{"city":"Pa', 'ris"}']), finish("tool-calls", "tool_calls")],
  ]);
  const chunks = await transportFor(chatServer(model)).sendMessages({ ...request, abortSignal: undefined });
  const messages = [];
  async function* recorded() {
    for await (const message of readUIMessageStream({ stream: chunks })) {
      messages.push(message);
      yield message;
    }
  }
  const diagnostics = [];

  const updates = await collect(
    readStructured(recorded(), {
      integration: vercelAI,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic.code),
    }),
  );

  assert.deepEqual(updates, []);
  assert.deepEqual(diagnostics, ["NO_TOOL_EVENTS"]);
  // The input is there, but as message parts rather than chunks.
  const part = messages.at(-1).parts.find(({ type }) => type === "tool-weather");
  assert.equal(part.state, "output-available");
  assert.deepEqual(part.input, { city: "Paris" });
});

test("a provider error mid-call rejects the read with the server's error text", async () => {
  const { model } = scriptedModel([
    [
      streamStart,
      toolStart("call_weather"),
      toolDelta("call_weather", '{"city":"Pa'),
      { type: "error", error: new Error("upstream reset") },
    ],
  ]);
  const serverErrors = [];
  const transport = transportFor(chatServer(model, undefined, serverErrors));
  const updates = [];

  await assert.rejects(collect(readToolInputs(transport, request), updates), (error) => {
    // toUIMessageStreamResponse masks errors unless the server passes onError.
    assert.equal(error.message, "An error occurred.");
    assert.equal(error.code, "INTEGRATION_ERROR");
    return true;
  });
  assert.deepEqual(summary(updates), [
    ["start", "call_weather", undefined],
    ["update", "call_weather", { city: "Pa" }],
  ]);
  assert.deepEqual(serverErrors.map(({ message }) => message), ["upstream reset"]);
});

test("leaving the loop early cancels the response and aborts the model request", async () => {
  const { model, requests: modelRequests } = scriptedModel([
    [streamStart, toolStart("call_weather"), toolDelta("call_weather", '{"city":"Pa'), STALL],
  ]);
  const server = chatServer(model);

  for await (const update of readToolInputs(transportFor(server), request)) {
    if (update.type === "update") break;
  }

  assert.ok(server.requests[0].signal.aborted);
  await settles(modelRequests[0].signal);
  assert.ok(modelRequests[0].signal.aborted);
});

test("an abort during a pending read rejects with its reason and aborts the request", async () => {
  const { model, requests: modelRequests } = scriptedModel([
    [streamStart, toolStart("call_weather"), toolDelta("call_weather", '{"city":"Pa'), STALL],
  ]);
  const server = chatServer(model);
  const controller = new AbortController();
  const reason = new Error("user stopped the chat");
  const updates = [];

  await assert.rejects(
    (async () => {
      for await (const update of readToolInputs(transportFor(server), request, { signal: controller.signal })) {
        updates.push(update);
        if (update.type === "update") setTimeout(() => controller.abort(reason));
      }
    })(),
    (error) => error === reason,
  );

  assert.deepEqual(summary(updates), [
    ["start", "call_weather", undefined],
    ["update", "call_weather", { city: "Pa" }],
  ]);
  assert.equal(server.requests[0].signal.reason, reason);
  await settles(modelRequests[0].signal);
  assert.ok(modelRequests[0].signal.aborted);
});

test("an abort before the response arrives rejects with its reason", async () => {
  const received = Promise.withResolvers();
  // A route that never responds.
  const server = serve(() => {
    received.resolve();
    return new Promise(() => {});
  });
  const controller = new AbortController();
  const reason = new Error("user stopped the chat");

  const read = collect(readToolInputs(transportFor(server), request, { signal: controller.signal }));
  await received.promise;
  controller.abort(reason);

  await assert.rejects(read, (error) => error === reason);
  assert.equal(server.requests[0].signal.reason, reason);
});

test("an already aborted signal sends no request", async () => {
  const server = chatServer(scriptedModel([]).model);
  const reason = new Error("already stopped");

  await assert.rejects(
    collect(readToolInputs(transportFor(server), request, { signal: AbortSignal.abort(reason) })),
    (error) => error === reason,
  );
  assert.equal(server.requests.length, 0);
});
