import assert from "node:assert/strict";
import test from "node:test";
import { createStructuredStreamPool, readStructured } from "./index.js";
import { agUI } from "./ag-ui.js";
import { assistantUI } from "./assistant-ui.js";
import { bedrock } from "./bedrock.js";
import { cohere } from "./cohere.js";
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
