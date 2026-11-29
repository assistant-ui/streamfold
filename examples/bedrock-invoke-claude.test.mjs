import assert from "node:assert/strict";
import test from "node:test";
import {
  BedrockRuntimeClient,
  InvokeModelWithResponseStreamCommand,
  ModelStreamErrorException,
  ThrottlingException,
} from "@aws-sdk/client-bedrock-runtime";
import { createStructuredStreamPool, isStructuredStreamError, readStructured } from "streamfold";
import { bedrock } from "streamfold/bedrock";
import { bedrockInvokeClaude, readToolInputs } from "./bedrock-invoke-claude.mjs";

const encoder = new TextEncoder();
const header = (value) => ({ type: "string", value });

// Bedrock wraps each Claude stream event in a `chunk` event. Its JSON body
// carries the Anthropic event as base64 `bytes`, which the SDK decodes.
const chunkBody = (body) => ({
  headers: {
    ":message-type": header("event"),
    ":event-type": header("chunk"),
    ":content-type": header("application/json"),
  },
  body: encoder.encode(JSON.stringify(body)),
});
const chunk = (event) => chunkBody({ bytes: Buffer.from(JSON.stringify(event)).toString("base64") });
const exception = (type, payload) => ({
  headers: {
    ":message-type": header("exception"),
    ":exception-type": header(type),
    ":content-type": header("application/json"),
  },
  body: encoder.encode(JSON.stringify(payload)),
});
// Holds the response body open until the request's abort signal fires.
const STALL = Symbol("stall");

const messageStart = {
  type: "message_start",
  message: {
    id: "msg_fixture",
    type: "message",
    role: "assistant",
    model: "claude-fixture",
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 12, output_tokens: 1 },
  },
};
const toolStart = (index, id) => ({
  type: "content_block_start",
  index,
  content_block: { type: "tool_use", id, name: "weather", input: {} },
});
const inputJson = (index, partial_json) => ({
  type: "content_block_delta",
  index,
  delta: { type: "input_json_delta", partial_json },
});
const blockStop = (index) => ({ type: "content_block_stop", index });
const messageDelta = {
  type: "message_delta",
  delta: { stop_reason: "tool_use", stop_sequence: null },
  usage: { output_tokens: 24 },
};
const invocationMetrics = {
  inputTokenCount: 12,
  outputTokenCount: 24,
  invocationLatency: 812,
  firstByteLatency: 301,
};
const messageStop = { type: "message_stop", "amazon-bedrock-invocationMetrics": invocationMetrics };

const oneToolCall = [
  messageStart,
  toolStart(0, "toolu_weather"),
  inputJson(0, ""),
  inputJson(0, '{"city": "San Fran'),
  inputJson(0, 'cisco", "unit": "cel'),
  inputJson(0, 'sius"}'),
  blockStop(0),
  messageDelta,
  messageStop,
];

/**
 * Sends one request through the real SDK. The offline handler returns an
 * event-stream body, so the SDK's own deserializer produces `response.body`.
 */
async function invoke(t, messages, { abortSignal } = {}) {
  const body = {
    signal: undefined,
    open: true,
    stalled: Promise.withResolvers(),
    closed: Promise.withResolvers(),
  };
  const client = new BedrockRuntimeClient({
    region: "us-east-1",
    credentials: { accessKeyId: "test-key", secretAccessKey: "test-secret" },
    maxAttempts: 1,
    requestHandler: {
      async handle(_request, options = {}) {
        body.signal = options.abortSignal;
        async function* source() {
          try {
            for (const message of messages) {
              if (message !== STALL) {
                yield message.headers ? message : chunk(message);
                continue;
              }
              body.stalled.resolve();
              // Like the SDK's HTTP handlers, end the body when the request aborts.
              await new Promise((_resolve, reject) => {
                const signal = options.abortSignal;
                signal.addEventListener("abort", () => reject(signal.reason), { once: true });
              });
            }
          } finally {
            body.open = false;
            body.closed.resolve();
          }
        }
        return {
          response: {
            statusCode: 200,
            headers: {
              "content-type": "application/vnd.amazon.eventstream",
              "x-amzn-bedrock-content-type": "application/json",
            },
            body: client.config.eventStreamMarshaller.serialize(source(), (message) => message),
          },
        };
      },
    },
  });
  t.after(() => client.destroy());
  const response = await client.send(
    new InvokeModelWithResponseStreamCommand({
      modelId: "anthropic.claude-fixture",
      contentType: "application/json",
      body: JSON.stringify({
        anthropic_version: "bedrock-2023-05-31",
        max_tokens: 256,
        messages: [{ role: "user", content: "Weather in San Francisco?" }],
      }),
    }),
    { abortSignal },
  );
  return { response, body };
}

// Same reader as `readToolInputs`, with the pool exposed for cleanup checks.
function readWithPool(source, options = {}) {
  const reader = { pool: undefined, updates: undefined };
  reader.updates = readStructured(source, {
    integration(pool, integrationOptions) {
      reader.pool = pool;
      return bedrockInvokeClaude(pool, integrationOptions);
    },
    limits: { snapshots: "immutable" },
    ...options,
  });
  return reader;
}

const summary = (updates) => updates.map(({ type, id }) => [type, id]);
const completed = (updates) =>
  updates.filter(({ type }) => type === "complete").map(({ id, value }) => [id, value]);

test("streamfold/bedrock reads Converse events, so an InvokeModel body yields no tool inputs", async (t) => {
  const { response } = await invoke(t, oneToolCall);
  const diagnostics = [];
  const updates = await Array.fromAsync(
    readStructured(response.body, {
      integration: bedrock,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic.code),
    }),
  );
  assert.deepEqual(updates, []);
  assert.deepEqual(diagnostics, ["NO_TOOL_EVENTS"]);
});

test("one Claude tool call shows partial input before its JSON closes", async (t) => {
  const { response } = await invoke(t, oneToolCall);
  const reader = readWithPool(response.body);
  const updates = await Array.fromAsync(reader.updates);
  assert.deepEqual(summary(updates), [
    ["start", "toolu_weather"],
    ["update", "toolu_weather"],
    ["update", "toolu_weather"],
    ["update", "toolu_weather"],
    ["update", "toolu_weather"],
    ["complete", "toolu_weather"],
  ]);
  assert.deepEqual(
    updates.slice(2, 5).map(({ partialValue }) => partialValue),
    [
      { city: "San Fran" },
      { city: "San Francisco", unit: "cel" },
      { city: "San Francisco", unit: "celsius" },
    ],
  );
  assert.ok(Object.isFrozen(updates[2].partialValue));
  assert.deepEqual(completed(updates), [["toolu_weather", { city: "San Francisco", unit: "celsius" }]]);
  assert.equal(reader.pool.size, 0);

  const viaHelper = await Array.fromAsync(readToolInputs((await invoke(t, oneToolCall)).response.body));
  assert.deepEqual(
    viaHelper.map(({ type, id, partialValue }) => [type, id, partialValue]),
    updates.map(({ type, id, partialValue }) => [type, id, partialValue]),
  );
});

test("text before a tool call is ignored", async (t) => {
  const { response } = await invoke(t, [
    messageStart,
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Let me check" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: " the weather." } },
    blockStop(0),
    toolStart(1, "toolu_weather"),
    inputJson(1, '{"city":"Pa'),
    inputJson(1, 'ris"}'),
    blockStop(1),
    messageDelta,
    messageStop,
  ]);
  const reader = readWithPool(response.body);
  const updates = await Array.fromAsync(reader.updates);
  assert.deepEqual(summary(updates), [
    ["start", "toolu_weather"],
    ["update", "toolu_weather"],
    ["update", "toolu_weather"],
    ["complete", "toolu_weather"],
  ]);
  assert.deepEqual(updates[1].partialValue, { city: "Pa" });
  assert.deepEqual(completed(updates), [["toolu_weather", { city: "Paris" }]]);
  assert.equal(reader.pool.size, 0);
});

test("two tool calls complete separately by content block", async (t) => {
  const { response } = await invoke(t, [
    messageStart,
    toolStart(0, "toolu_paris"),
    inputJson(0, '{"city":"Par'),
    inputJson(0, 'is"}'),
    blockStop(0),
    toolStart(1, "toolu_tokyo"),
    inputJson(1, '{"city":"To'),
    inputJson(1, 'kyo"}'),
    blockStop(1),
    messageDelta,
    messageStop,
  ]);
  const reader = readWithPool(response.body);
  const updates = await Array.fromAsync(reader.updates);
  assert.deepEqual(summary(updates), [
    ["start", "toolu_paris"],
    ["update", "toolu_paris"],
    ["update", "toolu_paris"],
    ["complete", "toolu_paris"],
    ["start", "toolu_tokyo"],
    ["update", "toolu_tokyo"],
    ["update", "toolu_tokyo"],
    ["complete", "toolu_tokyo"],
  ]);
  assert.deepEqual(updates[5].partialValue, { city: "To" });
  assert.deepEqual(completed(updates), [
    ["toolu_paris", { city: "Paris" }],
    ["toolu_tokyo", { city: "Tokyo" }],
  ]);
  assert.equal(reader.pool.size, 0);
});

for (const [type, ErrorClass, payload] of [
  ["throttlingException", ThrottlingException, { message: "Too many requests" }],
  [
    "modelStreamErrorException",
    ModelStreamErrorException,
    { message: "Model stream failed", originalStatusCode: 529, originalMessage: "Overloaded" },
  ],
]) {
  test(`a mid-stream ${type} rejects with the SDK error and discards the pending call`, async (t) => {
    const { response } = await invoke(t, [
      messageStart,
      toolStart(0, "toolu_weather"),
      inputJson(0, '{"city":"San Fran'),
      exception(type, payload),
    ]);
    const reader = readWithPool(response.body);
    const updates = [];
    await assert.rejects(
      async () => {
        for await (const update of reader.updates) updates.push(update);
      },
      (error) => {
        assert.ok(error instanceof ErrorClass);
        assert.equal(error.message, payload.message);
        if (payload.originalStatusCode) assert.equal(error.originalStatusCode, payload.originalStatusCode);
        return true;
      },
    );
    assert.deepEqual(summary(updates), [
      ["start", "toolu_weather"],
      ["update", "toolu_weather"],
    ]);
    assert.deepEqual(updates[1].partialValue, { city: "San Fran" });
    assert.equal(reader.pool.size, 0);
  });
}

test("the final chunk's invocation metrics reach the caller without affecting tool inputs", async (t) => {
  const { response } = await invoke(t, oneToolCall);
  let lastPart;
  const tapped = (async function* () {
    for await (const part of response.body) {
      lastPart = part;
      yield part;
    }
  })();
  const diagnostics = [];
  const reader = readWithPool(tapped, { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) });
  const updates = await Array.fromAsync(reader.updates);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(lastPart.chunk.bytes)), messageStop);
  assert.deepEqual(completed(updates), [["toolu_weather", { city: "San Francisco", unit: "celsius" }]]);
  assert.deepEqual(diagnostics, []);
  assert.equal(reader.pool.size, 0);
});

// Chunks the SDK delivers but the example can't decode into an Anthropic event.
const undecodable = [
  ["no bytes", chunkBody({}), TypeError, /InvokeModelWithResponseStreamCommand/],
  ["bytes that aren't JSON", chunkBody({ bytes: Buffer.from("{nope").toString("base64") }), SyntaxError, /JSON/],
  ["bytes that aren't UTF-8", chunkBody({ bytes: Buffer.from([0xff]).toString("base64") }), TypeError, /utf-8/],
];

test("a chunk without bytes fails the reader with a fix and a STREAM_ERROR diagnostic", async (t) => {
  const { response } = await invoke(t, [messageStart, toolStart(0, "toolu_weather"), chunkBody({})]);
  const diagnostics = [];
  const reader = readWithPool(response.body, { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) });
  const updates = [];
  let failure;
  await assert.rejects(
    async () => {
      for await (const update of reader.updates) updates.push(update.type);
    },
    (error) => {
      failure = error;
      assert.equal(error.code, "INTEGRATION_ERROR");
      assert.equal(error.adapter, "anthropic");
      assert.match(error.message, /Pass `response.body` from `InvokeModelWithResponseStreamCommand`/);
      assert.ok(error.cause instanceof TypeError);
      assert.deepEqual(error.cause.cause, { chunk: {} });
      return true;
    },
  );
  assert.deepEqual(updates, ["start"]);
  assert.deepEqual(diagnostics.map(({ code, error }) => [code, error]), [["STREAM_ERROR", failure]]);
  assert.equal(reader.pool.size, 0);
});

for (const [name, malformed, CauseClass, message] of undecodable) {
  test(`a chunk with ${name} fails the integration like any other stream error`, async (t) => {
    const { response } = await invoke(t, [
      messageStart,
      toolStart(0, "toolu_weather"),
      inputJson(0, '{"city":"Pa'),
      malformed,
      inputJson(0, 'ris"}'),
      blockStop(0),
    ]);
    const parts = await Array.fromAsync(response.body);
    const pool = createStructuredStreamPool();
    const diagnostics = [];
    const stream = bedrockInvokeClaude(pool, { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) });
    const types = parts.slice(0, 3).flatMap((part) => stream.pushAll(part).map(({ type }) => type));
    assert.deepEqual(types, ["start", "update"]);
    assert.deepEqual(pool.activeIds, ["toolu_weather"]);

    let failure;
    assert.throws(() => stream.pushAll(parts[3]), (error) => {
      failure = error;
      assert.ok(isStructuredStreamError(error));
      assert.equal(error.code, "INTEGRATION_ERROR");
      assert.equal(error.adapter, "anthropic");
      assert.equal(error.eventType, "error");
      assert.ok(error.cause instanceof CauseClass);
      assert.match(error.message, message);
      return true;
    });
    assert.deepEqual(diagnostics.map(({ code, error }) => [code, error]), [["STREAM_ERROR", failure]]);
    assert.deepEqual(pool.activeIds, []);
    // The integration is finished: later events and finish() rethrow the same failure.
    for (const part of parts.slice(4)) assert.throws(() => stream.pushAll(part), (error) => error === failure);
    assert.throws(() => stream.push(parts[4]), (error) => error === failure);
    assert.throws(() => stream.finish(), (error) => error === failure);
    assert.deepEqual(pool.activeIds, []);
  });
}

test("aborting a pending read rejects with the caller's reason and aborts the request", { timeout: 2000 }, async (t) => {
  const controller = new AbortController();
  const { response, body } = await invoke(
    t,
    [messageStart, toolStart(0, "toolu_weather"), inputJson(0, '{"city":"San Fran'), STALL],
    { abortSignal: controller.signal },
  );
  const reader = readWithPool(response.body, { signal: controller.signal });
  assert.equal((await reader.updates.next()).value.type, "start");
  assert.deepEqual((await reader.updates.next()).value.partialValue, { city: "San Fran" });
  const pending = reader.updates.next();
  // Every chunk has been delivered; the body now waits for more.
  await body.stalled.promise;
  const reason = new Error("stopped");
  controller.abort(reason);
  await assert.rejects(pending, (error) => error === reason);
  assert.equal(reader.pool.size, 0);
  assert.equal(body.signal, controller.signal);
  await body.closed.promise;
});

test("leaving the loop early empties the pool, but only aborting the request closes the body", { timeout: 2000 }, async (t) => {
  const controller = new AbortController();
  const { response, body } = await invoke(
    t,
    [messageStart, toolStart(0, "toolu_weather"), inputJson(0, '{"city":"San Fran'), STALL],
    { abortSignal: controller.signal },
  );
  const reader = readWithPool(response.body, { signal: controller.signal });
  assert.equal((await reader.updates.next()).value.type, "start");
  assert.equal((await reader.updates.next()).value.type, "update");
  await body.stalled.promise;
  await reader.updates.return();
  assert.equal(reader.pool.size, 0);
  // The SDK's event-stream iterator does not forward return() to the response body.
  assert.equal(body.open, true);
  controller.abort();
  await body.closed.promise;
  assert.equal(body.open, false);
});
