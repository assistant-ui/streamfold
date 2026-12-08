import assert from "node:assert/strict";
import test from "node:test";
import { createStructuredStreamPool, readStructured } from "./index.js";
import { agUI } from "./ag-ui.js";
import { assistantUI } from "./assistant-ui.js";
import { bedrock } from "./bedrock.js";
import { cohere } from "./cohere.js";
import { langchain } from "./langchain.js";
import { openAI } from "./openai.js";
import { vercelAI } from "./vercel-ai.js";

const summarize = (updates) => updates.map(({ type, id }) => `${type}:${id}`);

test("pool.abort cancels one assistant-ui call and the others still complete", () => {
  const pool = createStructuredStreamPool();
  const diagnostics = [];
  const stream = assistantUI(pool, { onDiagnostic: (event) => diagnostics.push(event) });
  const push = (event) => summarize(stream.pushAll(event));

  push({ type: "part-start", path: [], part: { type: "tool-call", toolCallId: "a", toolName: "w" } });
  push({ type: "part-start", path: [], part: { type: "tool-call", toolCallId: "b", toolName: "w" } });
  push({ type: "text-delta", path: [0], textDelta: '{"x":' });
  push({ type: "text-delta", path: [1], textDelta: '{"y":' });
  assert.equal(pool.abort("a"), true);

  assert.deepEqual(push({ type: "text-delta", path: [0], textDelta: "1}" }), []);
  assert.deepEqual(push({ type: "text-delta", path: [1], textDelta: "2}" }), ["update:b"]);
  assert.deepEqual(push({ type: "tool-call-args-text-finish", path: [0] }), []);
  const [completion] = stream.pushAll({ type: "tool-call-args-text-finish", path: [1] });
  assert.equal(completion.type, "complete");
  assert.deepEqual(completion.value, { y: 2 });
  assert.deepEqual(stream.finish().map(({ id }) => id), ["b"]);
  assert.equal(pool.size, 0);
  assert.deepEqual(diagnostics, []);
});

test("a cancelled call's final input doesn't complete it again", () => {
  const pool = createStructuredStreamPool();
  const stream = vercelAI(pool);
  const push = (event) => summarize(stream.pushAll(event));

  push({ type: "tool-input-start", toolCallId: "a", toolName: "w" });
  push({ type: "tool-input-start", toolCallId: "b", toolName: "w" });
  push({ type: "tool-input-delta", toolCallId: "a", inputTextDelta: '{"x":' });
  pool.abort("a");

  assert.deepEqual(push({ type: "tool-input-delta", toolCallId: "a", inputTextDelta: "1}" }), []);
  assert.deepEqual(
    push({ type: "tool-input-available", toolCallId: "a", toolName: "w", input: { x: 1 } }),
    [],
  );
  assert.deepEqual(push({ type: "tool-input-delta", toolCallId: "b", inputTextDelta: '{"y":2}' }), [
    "update:b",
  ]);
  assert.deepEqual(
    push({ type: "tool-input-available", toolCallId: "b", toolName: "w", input: { y: 2 } }),
    ["complete:b"],
  );
  assert.deepEqual(stream.finish().map(({ id }) => id), ["b"]);
});

test("a cancelled call isn't restarted by its next delta", () => {
  // Responses deltas start a call they don't know yet, so a cancelled call's
  // remaining text would otherwise begin mid-document and fail the stream.
  const pool = createStructuredStreamPool();
  const stream = openAI(pool);
  const added = (id) => ({ type: "response.output_item.added", item: { type: "function_call", id } });
  const delta = (id, text) => ({ type: "response.function_call_arguments.delta", item_id: id, delta: text });
  const done = (id, text) => ({ type: "response.function_call_arguments.done", item_id: id, arguments: text });
  const push = (event) => summarize(stream.pushAll(event));

  push(added("a"));
  push(added("b"));
  push(delta("a", '{"x":'));
  pool.abort("a");

  assert.deepEqual(push(delta("a", "1}")), []);
  assert.equal(pool.has("a"), false);
  assert.deepEqual(push(done("a", '{"x":1}')), []);
  assert.deepEqual(push(delta("b", '{"y":2}')), ["update:b"]);
  assert.deepEqual(push(done("b", '{"y":2}')), ["complete:b"]);
  assert.deepEqual(stream.finish().map(({ id }) => id), ["b"]);
});

test("finish() accepts a cancelled call that never received argument text", () => {
  // These adapters fail finish() for an open call with no argument text, since
  // its end event never arrived. A cancelled call is no longer open.
  for (const [name, integration, start] of [
    ["vercelAI", vercelAI, { type: "tool-input-start", toolCallId: "a", toolName: "w" }],
    ["bedrock", bedrock, { contentBlockStart: { contentBlockIndex: 0, start: { toolUse: { toolUseId: "a", name: "w" } } } }],
    ["agUI", agUI, { type: "TOOL_CALL_START", toolCallId: "a", toolCallName: "w" }],
    [
      "cohere",
      cohere,
      { type: "tool-call-start", index: 0, delta: { message: { toolCalls: { id: "a", type: "function", function: { name: "w", arguments: "" } } } } },
    ],
  ]) {
    const pool = createStructuredStreamPool();
    const stream = integration(pool);
    assert.deepEqual(summarize(stream.pushAll(start)), ["start:a"], name);
    assert.equal(pool.abort("a"), true);
    assert.deepEqual(stream.finish(), [], name);
  }
});

test("a new start reuses a cancelled call's id", () => {
  // Mastra and Strands abandon a failed attempt's calls and retry in a new step.
  const pool = createStructuredStreamPool();
  const stream = vercelAI(pool);
  const push = (event) => summarize(stream.pushAll(event));

  push({ type: "tool-input-start", toolCallId: "a", toolName: "w" });
  push({ type: "tool-input-delta", toolCallId: "a", inputTextDelta: '{"x":' });
  pool.abort("a");

  assert.deepEqual(push({ type: "tool-input-start", toolCallId: "a", toolName: "w" }), ["start:a"]);
  assert.deepEqual(push({ type: "tool-input-delta", toolCallId: "a", inputTextDelta: '{"x":2}' }), [
    "update:a",
  ]);
  const [completion] = stream.pushAll({
    type: "tool-input-available",
    toolCallId: "a",
    toolName: "w",
    input: { x: 2 },
  });
  assert.equal(completion.type, "complete");
  assert.deepEqual(completion.value, { x: 2 });
});

test("readStructured keeps reading after one call is cancelled", async () => {
  let pool;
  const events = [
    { type: "tool-input-start", toolCallId: "a", toolName: "w" },
    { type: "tool-input-start", toolCallId: "b", toolName: "w" },
    { type: "tool-input-delta", toolCallId: "a", inputTextDelta: '{"x":' },
    { type: "tool-input-delta", toolCallId: "a", inputTextDelta: "1}" },
    { type: "tool-input-delta", toolCallId: "b", inputTextDelta: '{"y":2}' },
    { type: "tool-input-end", toolCallId: "a" },
    { type: "tool-input-end", toolCallId: "b" },
  ];
  const seen = [];
  for await (const update of readStructured(events, {
    integration: (shared, options) => {
      pool = shared;
      return vercelAI(shared, options);
    },
  })) {
    seen.push(`${update.type}:${update.id}`);
    if (update.type === "update" && update.id === "a") pool.abort("a");
  }
  assert.deepEqual(seen, ["start:a", "start:b", "update:a", "update:b", "complete:b"]);
  assert.equal(pool.size, 0);
});

const responses = {
  added: (id, type = "function_call") => ({ type: "response.output_item.added", item: { type, id } }),
  delta: (id, text) => ({ type: "response.function_call_arguments.delta", item_id: id, delta: text }),
  done: (id, text) => ({ type: "response.function_call_arguments.done", item_id: id, arguments: text }),
};

test("a cancelled call stays closed through a second completion event", () => {
  // A Vercel AI provider stream without start-step completes a call at
  // tool-input-end and again at tool-call.
  const pool = createStructuredStreamPool();
  const stream = vercelAI(pool);
  const push = (event) => summarize(stream.pushAll(event));

  push({ type: "tool-input-start", id: "a", toolName: "w" });
  push({ type: "tool-input-start", id: "b", toolName: "w" });
  push({ type: "tool-input-delta", id: "a", delta: '{"x":' });
  pool.abort("a");

  assert.deepEqual(push({ type: "tool-input-delta", id: "a", delta: "1}" }), []);
  assert.deepEqual(push({ type: "tool-input-end", id: "a" }), []);
  assert.deepEqual(push({ type: "tool-call", toolCallId: "a", toolName: "w", input: { x: 1 } }), []);
  assert.deepEqual(push({ type: "tool-input-delta", id: "b", delta: '{"y":2}' }), ["update:b"]);
  assert.deepEqual(push({ type: "tool-input-end", id: "b" }), ["complete:b"]);
  assert.deepEqual(push({ type: "tool-call", toolCallId: "b", toolName: "w", input: { y: 2 } }), []);
  assert.deepEqual(stream.finish().map(({ id }) => id), ["b"]);
  assert.equal(pool.size, 0);
});

test("a cancelled MCP call stays closed through output_item.done", () => {
  const pool = createStructuredStreamPool();
  const stream = openAI(pool);
  const push = (event) => summarize(stream.pushAll(event));

  push(responses.added("a", "mcp_call"));
  push(responses.added("b"));
  push({ type: "response.mcp_call_arguments.delta", item_id: "a", delta: '{"x":' });
  pool.abort("a");

  assert.deepEqual(push({ type: "response.mcp_call_arguments.delta", item_id: "a", delta: "1}" }), []);
  assert.deepEqual(push({ type: "response.mcp_call_arguments.done", item_id: "a", arguments: '{"x":1}' }), []);
  assert.deepEqual(
    push({ type: "response.output_item.done", item: { type: "mcp_call", id: "a", arguments: '{"x":1}' } }),
    [],
  );
  assert.deepEqual(push(responses.delta("b", '{"y":2}')), ["update:b"]);
  assert.deepEqual(push(responses.done("b", '{"y":2}')), ["complete:b"]);
  assert.deepEqual(stream.finish().map(({ id }) => id), ["b"]);
  assert.equal(pool.size, 0);
});

test("a Mastra retry that only completes a cancelled call's id begins a new call", async () => {
  // examples/mastra.mjs aborts the open calls when a step starts. A fallback
  // model that doesn't stream tool input sends only tool-input-available.
  const mastraAgent = (pool, options) => {
    const stream = vercelAI(pool, options);
    const { pushAll } = stream;
    return Object.assign(stream, {
      pushAll(event) {
        if (event.type === "start-step") for (const id of pool.activeIds) pool.abort(id);
        return pushAll(event);
      },
    });
  };
  const events = [
    { type: "start-step" },
    { type: "tool-input-start", toolCallId: "call_first", toolName: "weather" },
    { type: "tool-input-delta", toolCallId: "call_first", inputTextDelta: '{"city":"Par' },
    { type: "start-step" },
    { type: "tool-input-available", toolCallId: "call_first", toolName: "weather", input: { city: "Paris" } },
    { type: "finish-step" },
    { type: "finish" },
  ];
  const diagnostics = [];
  const seen = [];
  for await (const update of readStructured(events, {
    integration: mastraAgent,
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic.code),
  })) {
    seen.push([update.type, update.id, update.type === "complete" ? update.value : update.partialValue]);
  }
  assert.deepEqual(seen, [
    ["start", "call_first", undefined],
    ["update", "call_first", { city: "Par" }],
    ["start", "call_first", { city: "Paris" }],
    ["complete", "call_first", { city: "Paris" }],
  ]);
  assert.deepEqual(diagnostics, []);
});

test("a step boundary keeps a cancelled call closed while it is still open", () => {
  // Only calls that left the pool before the step started are forgotten.
  const pool = createStructuredStreamPool();
  const stream = vercelAI(pool);
  const push = (event) => summarize(stream.pushAll(event));

  push({ type: "start-step" });
  push({ type: "tool-input-start", toolCallId: "a", toolName: "w" });
  push({ type: "tool-input-delta", toolCallId: "a", inputTextDelta: '{"x":' });
  push({ type: "start-step" });
  pool.abort("a");
  assert.deepEqual(push({ type: "tool-input-delta", toolCallId: "a", inputTextDelta: "1}" }), []);
  assert.deepEqual(push({ type: "tool-call", toolCallId: "a", toolName: "w", input: { x: 1 } }), []);
  assert.deepEqual(stream.finish(), []);
});

test("a delta after its call completed fails closed", () => {
  // Vercel routes the delta to the pool, which has no such call.
  const vercel = vercelAI();
  vercel.pushAll({ type: "tool-input-start", toolCallId: "a", toolName: "w" });
  vercel.pushAll({ type: "tool-input-delta", toolCallId: "a", inputTextDelta: '{"x":1}' });
  vercel.pushAll({ type: "tool-input-available", toolCallId: "a", toolName: "w", input: { x: 1 } });
  assert.throws(() => vercel.pushAll({ type: "tool-input-delta", toolCallId: "a", inputTextDelta: "{}" }), {
    code: "UNKNOWN_STREAM",
    id: "a",
  });

  // Responses starts a call on its first delta, but not a call that completed:
  // a second completion for the same id could run the tool twice.
  const pool = createStructuredStreamPool();
  const stream = openAI(pool);
  stream.pushAll(responses.added("fc_1"));
  stream.pushAll(responses.added("fc_2"));
  stream.pushAll(responses.delta("fc_1", '{"amount":1}'));
  assert.deepEqual(summarize(stream.pushAll(responses.done("fc_1", '{"amount":1}'))), ["complete:fc_1"]);
  const late = responses.delta("fc_1", '{"amount":1000000}');
  assert.throws(() => stream.pushAll(late), {
    code: "UNKNOWN_STREAM",
    id: "fc_1",
    adapter: "openai",
    eventType: "response.function_call_arguments.delta",
  });
  assert.equal(pool.size, 0);
  assert.throws(() => stream.finish(), { code: "UNKNOWN_STREAM", id: "fc_1" });
});

test("a cancelled call's late delta after its completion is dropped", () => {
  const pool = createStructuredStreamPool();
  const stream = openAI(pool);
  const push = (event) => summarize(stream.pushAll(event));

  push(responses.added("fc_1"));
  push(responses.delta("fc_1", '{"amount":'));
  pool.abort("fc_1");
  assert.deepEqual(push(responses.done("fc_1", '{"amount":5}')), []);
  assert.deepEqual(push(responses.delta("fc_1", '{"amount":1000000}')), []);
  assert.equal(pool.has("fc_1"), false);
  assert.deepEqual(stream.finish(), []);
});

test("finish() forgets cancelled calls, so a reused stream can start the id again", () => {
  const pool = createStructuredStreamPool();
  const stream = openAI(pool);
  const push = (event) => summarize(stream.pushAll(event));

  push(responses.added("a"));
  pool.abort("a");
  assert.deepEqual(stream.finish(), []);
  assert.deepEqual(push(responses.delta("a", '{"x":1}')), ["start:a", "update:a"]);
  assert.deepEqual(push(responses.done("a", '{"x":1}')), ["complete:a"]);
});

test("a cancelled LangChain call without an index isn't restarted by its next chunk", () => {
  // Chunks without an index repeat the call's id, which would otherwise start
  // the cancelled call again mid-document.
  const pool = createStructuredStreamPool();
  const stream = langchain(pool);
  const push = (message) => summarize(stream.pushAll(message));

  push({ tool_call_chunks: [{ id: "paris", index: 0, args: '{"city":' }, { id: "tokyo", args: '{"city":' }] });
  pool.abort("tokyo");
  assert.deepEqual(push({ tool_call_chunks: [{ index: 0, args: '"Paris"}' }, { id: "tokyo", args: '"Tokyo"}' }] }), [
    "update:paris",
  ]);
  assert.deepEqual(stream.finish().map(({ id }) => id), ["paris"]);
  assert.equal(pool.size, 0);
});
