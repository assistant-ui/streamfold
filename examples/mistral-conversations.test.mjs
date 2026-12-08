import assert from "node:assert/strict";
import test from "node:test";
import { Mistral } from "@mistralai/mistralai";
import { HTTPClient } from "@mistralai/mistralai/lib/http.js";
import { readStructured } from "streamfold";
import * as mistral from "streamfold/mistral";
import { readToolInputs } from "./mistral-conversations.mjs";

// Wire events before the SDK's decoder camelCases them.
const delta = (output_index, tool_call_id, args) => ({
  type: "function.call.delta",
  created_at: "2026-11-30T12:00:00Z",
  output_index,
  id: `fc_${tool_call_id}`,
  model: "fixture",
  agent_id: null,
  name: "weather",
  tool_call_id,
  arguments: args,
});
const started = { type: "conversation.response.started", conversation_id: "conv_1" };
const text = { type: "message.output.delta", output_index: 2, id: "msg_1", content: "Checking both.", role: "assistant" };
const done = {
  type: "conversation.response.done",
  usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
};
const encode = (events) =>
  events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");

const createClient = (body) =>
  new Mistral({
    apiKey: "offline",
    httpClient: new HTTPClient({
      fetcher: async () => new Response(body, { headers: { "Content-Type": "text/event-stream" } }),
    }),
  });
const streams = {
  startStream: (client) =>
    client.beta.conversations.startStream({ inputs: "Weather in Paris and Rome?", model: "fixture" }),
  appendStream: (client) =>
    client.beta.conversations.appendStream({
      conversationId: "conv_1",
      conversationAppendStreamRequest: { inputs: "And tomorrow?" },
    }),
  restartStream: (client) =>
    client.beta.conversations.restartStream({
      conversationId: "conv_1",
      conversationRestartStreamRequest: { inputs: "Try again.", fromEntryId: "msg_0" },
    }),
};
const decode = (body, method = "startStream") => streams[method](createClient(body));

// A body that stays open, so the test can observe cancellation. The SDK reads
// one frame ahead of its consumer, so the body answers that read with
// conversation.response.done. A reader that skips the failure takes that frame,
// and its next read ends the body instead of waiting for bytes that never come.
const openBody = (events) => {
  const state = { cancelled: false, reason: undefined, reads: 0 };
  const body = new ReadableStream(
    {
      start(controller) {
        controller.enqueue(new TextEncoder().encode(encode(events)));
      },
      pull(controller) {
        if (state.reads++ === 0) controller.enqueue(new TextEncoder().encode(encode([done])));
        else controller.close();
      },
      cancel(reason) {
        state.cancelled = true;
        state.reason = reason;
      },
    },
    { highWaterMark: 0 },
  );
  return { body, state };
};

const parallel = [
  started,
  delta(0, "call_a", '{"city":"Pa'),
  delta(1, "call_b", '{"city":"Ro'),
  text,
  delta(0, "call_a", 'ris"}'),
  delta(1, "call_b", 'me","days":2}'),
  done,
];

for (const method of Object.keys(streams)) {
  test(`${method} frames from the SDK decoder stream interleaved calls and complete at conversation.response.done`, async () => {
    const updates = await Array.fromAsync(readToolInputs(await decode(encode(parallel), method)));
    assert.deepEqual(
      updates.map(({ type, id }) => [type, id]),
      [
        ["start", "call_a"], ["update", "call_a"],
        ["start", "call_b"], ["update", "call_b"],
        ["update", "call_a"], ["update", "call_b"],
        ["complete", "call_a"], ["complete", "call_b"],
      ],
    );
    assert.deepEqual(updates[1].partialValue, { city: "Pa" });
    assert.ok(Object.isFrozen(updates[1].partialValue));
    assert.deepEqual(updates.slice(-2).map(({ value }) => value), [
      { city: "Paris" },
      { city: "Rome", days: 2 },
    ]);
  });
}

test("mistralChat reads none of these frames, which is why the Conversations export exists", async () => {
  const diagnostics = [];
  const updates = await Array.fromAsync(
    readStructured(await decode(encode(parallel)), {
      integration: mistral.mistralChat,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic.code),
    }),
  );
  assert.deepEqual(updates, []);
  assert.deepEqual(diagnostics, ["NO_TOOL_EVENTS"]);
});

test("streamfold/mistral exports both readers through the package boundary", () => {
  assert.deepEqual(Object.keys(mistral).sort(), ["createStructuredStream", "mistralChat", "mistralConversations"]);
  assert.equal(mistral.createStructuredStream, mistral.mistralChat);
});

test("the SDK defaults an omitted output_index to 0, so parallel calls without it fail", async () => {
  const { output_index: _a, ...first } = delta(0, "call_a", '{"city":"Paris"}');
  const { output_index: _b, ...second } = delta(1, "call_b", '{"city":"Rome"}');
  const frames = await Array.fromAsync(await decode(encode([first, second, done])));
  assert.deepEqual(frames.slice(0, 2).map(({ data }) => data.outputIndex), [0, 0]);
  await assert.rejects(Array.fromAsync(readToolInputs(frames)), {
    code: "INTEGRATION_ERROR",
    id: "call_a",
    message: /output index 0 changed from tool call call_a to call_b/,
  });
});

const failures = [
  {
    name: "a function.call.delta the SDK could not decode",
    // Without `name`, the SDK yields `{ type: "UNKNOWN", raw, isUnknown: true }`.
    event: (({ name: _name, ...rest }) => rest)(delta(0, "call_a", 'ris"}')),
    check(error) {
      assert.equal(error.eventType, "function.call.delta");
      assert.match(error.message, /SDK could not decode a function.call.delta/);
    },
  },
  {
    name: "conversation.response.error",
    event: { type: "conversation.response.error", message: "Rate limit exceeded", code: 429 },
    check(error) {
      assert.equal(error.eventType, "conversation.response.error");
      assert.equal(error.message, "Rate limit exceeded");
      assert.equal(error.cause.code, 429);
    },
  },
];

for (const failure of failures) {
  test(`${failure.name} fails the read, discards the pending call, and cancels the body`, async () => {
    const { body, state } = openBody([started, delta(0, "call_a", '{"city":"Pa'), failure.event]);
    const updates = [];
    await assert.rejects(
      async () => {
        for await (const update of readToolInputs(await decode(body))) updates.push(update.type);
      },
      (error) => {
        assert.equal(error.code, "INTEGRATION_ERROR");
        assert.equal(error.adapter, "mistral-conversations");
        failure.check(error);
        return true;
      },
      "the read went past the failure instead of rejecting",
    );
    assert.deepEqual(updates, ["start", "update"]);
    assert.equal(state.cancelled, true);
  });
}

test("EOF before conversation.response.done fails even when the arguments are complete JSON", async () => {
  const updates = [];
  await assert.rejects(
    async () => {
      const source = await decode(encode([started, delta(0, "call_a", '{"city":"Paris"}')]));
      for await (const update of readToolInputs(source)) updates.push(update.type);
    },
    {
      code: "INTEGRATION_ERROR",
      id: "call_a",
      message: /ended before conversation.response.done for tool call call_a/,
    },
  );
  assert.deepEqual(updates, ["start", "update"]);
});

test("aborting a stalled read cancels the body and releases the SDK stream lock", async () => {
  const stalled = Promise.withResolvers();
  const encoder = new TextEncoder();
  let bodyController;
  let readingRemainder = false;
  let cancellation;
  const body = new ReadableStream(
    {
      start(controller) {
        bodyController = controller;
        controller.enqueue(encoder.encode(encode([delta(0, "call_a", '{"city":"Pa')])));
      },
      pull() {
        if (readingRemainder) stalled.resolve();
      },
      cancel(reason) {
        cancellation = reason;
      },
    },
    { highWaterMark: 0 },
  );
  const source = await decode(body);
  const controller = new AbortController();
  const updates = readToolInputs(source, { signal: controller.signal });
  assert.equal((await updates.next()).value.type, "start");
  assert.equal((await updates.next()).value.type, "update");
  const pending = updates.next();
  readingRemainder = true;
  bodyController.enqueue(encoder.encode("event: "));
  // The decoder has consumed the partial frame and requested its remaining bytes.
  await stalled.promise;
  assert.equal(source.locked, true);
  const reason = new Error("reader stopped");
  controller.abort(reason);
  await assert.rejects(pending, (error) => error === reason);
  assert.equal(cancellation, reason);
  assert.equal(source.locked, false);
});
