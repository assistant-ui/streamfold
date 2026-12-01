import assert from "node:assert/strict";
import test from "node:test";
import { AIMessage, AIMessageChunk, convertToChunk } from "@langchain/core/messages";
import { createStructuredStreamPool, readStructured } from "../packages/core/src/index.js";
import { langchain } from "../packages/core/src/langchain.js";

test("keeps SDK tool calls without indexes separate", async () => {
  const chunk = convertToChunk(new AIMessage({
    content: "",
    tool_calls: [
      { id: "paris", name: "weather", args: { city: "Paris" } },
      { id: "tokyo", name: "weather", args: { city: "Tokyo" } },
    ],
  }));
  const completed = [];
  for await (const update of readStructured([chunk], { integration: langchain })) {
    if (update.type === "complete") completed.push({ id: update.id, value: update.value });
  }
  assert.deepEqual(completed, [
    { id: "paris", value: { city: "Paris" } },
    { id: "tokyo", value: { city: "Tokyo" } },
  ]);
});

test("routes unindexed fragments by ID without claiming unidentified fragments", () => {
  const diagnostics = [];
  const stream = langchain(undefined, { onDiagnostic: (event) => diagnostics.push(event) });
  const updates = stream.pushAll(new AIMessageChunk({
    content: "",
    tool_call_chunks: [
      { id: "paris", args: '{"city":"Pa' },
      { id: "tokyo", args: '{"city":"To' },
      { args: "unidentified" },
      { id: "paris", args: 'ris"}' },
      { id: "tokyo", args: 'kyo"}' },
    ],
  }));
  assert.deepEqual(updates.map(({ type, id }) => [type, id]), [
    ["start", "paris"], ["update", "paris"],
    ["start", "tokyo"], ["update", "tokyo"],
    ["update", "paris"], ["update", "tokyo"],
  ]);
  assert.deepEqual(diagnostics.map(({ code }) => code), ["UNMATCHED_TOOL_EVENT"]);
  assert.deepEqual(stream.finish().map(({ id, value }) => ({ id, value })), [
    { id: "paris", value: { city: "Paris" } },
    { id: "tokyo", value: { city: "Tokyo" } },
  ]);
});

for (const indexed of [false, true]) {
  test(`LangChain SDK ${indexed ? "indexed" : "unindexed"} empty arguments complete as objects`, async () => {
    for (const args of [undefined, "", " \n\t"]) {
      const chunk = new AIMessageChunk({
        content: "",
        tool_call_chunks: [{
          id: "weather", name: "weather",
          ...(indexed ? { index: 0 } : {}),
          ...(args !== undefined ? { args } : {}),
        }],
      });
      assert.deepEqual(chunk.tool_calls.map(({ id, args }) => ({ id, args })), [
        { id: "weather", args: {} },
      ]);
      assert.deepEqual(chunk.invalid_tool_calls, []);
      const completed = [];
      for await (const update of readStructured([chunk], { integration: langchain })) {
        if (update.type === "complete") completed.push({ id: update.id, value: update.value });
      }
      assert.deepEqual(completed, [{ id: "weather", value: {} }]);
    }
  });
}

const toolCalls = (message) => {
  assert.deepEqual(message.invalid_tool_calls, []);
  return message.tool_calls.map(({ id, args }) => ({ id, value: args }));
};

test("starts a new call when a new ID reuses an index, as LangChain concat does", () => {
  const chunks = [
    new AIMessageChunk({
      content: "",
      tool_call_chunks: [{ index: 0, id: "call_1", name: "first", args: '{"x":1}' }],
    }),
    new AIMessageChunk({
      content: "",
      tool_call_chunks: [{ index: 0, id: "call_2", name: "second", args: '{"y":2}' }],
    }),
  ];
  const expected = toolCalls(chunks[0].concat(chunks[1]));
  assert.deepEqual(expected, [
    { id: "call_1", value: { x: 1 } },
    { id: "call_2", value: { y: 2 } },
  ]);

  const stream = langchain();
  const updates = chunks.flatMap((chunk) => stream.pushAll(chunk));
  assert.deepEqual(updates.map(({ type, id }) => [type, id]), [
    ["start", "call_1"], ["update", "call_1"],
    ["complete", "call_1"], ["start", "call_2"], ["update", "call_2"],
  ]);
  assert.deepEqual(stream.finish().map(({ id, value }) => ({ id, value })), expected);
});

test("routes fragments without IDs to the latest call at their index across model turns", () => {
  const turns = [
    [
      { index: 0, id: "call_1", name: "first", args: "" },
      { index: 0, args: '{"x":' },
      { index: 0, args: "1}" },
    ],
    [
      { index: 0, id: "call_2", name: "second", args: "" },
      { index: 0, args: '{"y":' },
      { index: 0, args: "2}" },
    ],
  ].map((turn) => turn.map((part) => new AIMessageChunk({ content: "", tool_call_chunks: [part] })));
  const expected = turns.flatMap((turn) =>
    toolCalls(turn.reduce((message, chunk) => message.concat(chunk))),
  );
  assert.deepEqual(expected, [
    { id: "call_1", value: { x: 1 } },
    { id: "call_2", value: { y: 2 } },
  ]);

  const stream = langchain();
  for (const chunk of turns.flat()) stream.push(chunk);
  assert.deepEqual(stream.finish().map(({ id, value }) => ({ id, value })), expected);
});

test("reports an incomplete call against its own ID when a new ID takes its index", () => {
  const pool = createStructuredStreamPool();
  const stream = langchain(pool);
  stream.push(new AIMessageChunk({
    content: "",
    tool_call_chunks: [{ index: 0, id: "call_1", name: "first", args: '{"x":' }],
  }));
  assert.throws(
    () => stream.push(new AIMessageChunk({
      content: "",
      tool_call_chunks: [{ index: 0, id: "call_2", name: "second", args: '{"y":2}' }],
    })),
    { code: "INCOMPLETE_JSON", id: "call_1", adapter: "langchain" },
  );
  assert.equal(pool.size, 0);
});

// Chunks as `_makeMessageChunkFromAnthropicEvent` in @langchain/anthropic 1.6.5
// and 1.6.7 builds them (dist/utils/message_outputs.js). Only a `tool_use` start
// gets a tool call chunk with an ID; a `server_tool_use` start gets just a
// content block at its index, and every `input_json_delta` becomes a tool call
// chunk with that index and no ID. Checked offline against `ChatAnthropic`
// with a stub client replaying Anthropic stream events.
const anthropicChunk = (content, toolCallChunks = []) => new AIMessageChunk({
  content,
  additional_kwargs: {},
  response_metadata: { model_provider: "anthropic" },
  tool_call_chunks: toolCallChunks,
});
const toolUse = (index, id) => anthropicChunk(
  [{ index, type: "tool_use", id, name: "weather", input: "" }],
  [{ id, index, name: "weather", args: "" }],
);
const serverToolUse = (index) => anthropicChunk(
  [{ index, type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: "" }],
);
const inputJson = (index, partialJson) => anthropicChunk(
  [{ index, input: partialJson, type: "input_json_delta" }],
  [{ index, args: partialJson }],
);
const serverCall = (index, parts) => [serverToolUse(index), ...parts.map((part) => inputJson(index, part))];
const serverInputs = [['{"query":"weather"}'], ['{"query":', '"weather in Pa']];

test("skips Anthropic server tool input, complete or cut off, in one model call", () => {
  for (const parts of serverInputs) {
    for (const [client, server] of [[0, 1], [1, 0]]) {
      const clientCall = [toolUse(client, "toolu_1"), inputJson(client, '{"city":"Paris"}')];
      const chunks = client < server
        ? [...clientCall, ...serverCall(server, parts)]
        : [...serverCall(server, parts), ...clientCall];
      // LangChain doesn't run the server tool input either: it has no call ID.
      const message = chunks.reduce((merged, chunk) => merged.concat(chunk));
      assert.deepEqual(message.tool_calls.map(({ id, args }) => ({ id, value: args })), [
        { id: "toolu_1", value: { city: "Paris" } },
      ]);
      assert.deepEqual(message.invalid_tool_calls.map(({ id }) => id), [undefined]);

      const diagnostics = [];
      const stream = langchain(undefined, { onDiagnostic: (event) => diagnostics.push(event.code) });
      for (const chunk of chunks) stream.pushAll(chunk);
      assert.deepEqual(stream.finish().map(({ id, value }) => ({ id, value })), [
        { id: "toolu_1", value: { city: "Paris" } },
      ]);
      assert.deepEqual(diagnostics, []);
    }
  }
});

test("keeps Anthropic server tool input out of an earlier turn's call at its index", () => {
  // The earlier call has arguments, or none, which completes as `{}`.
  for (const [args, value] of [['{"city":"Paris"}', { city: "Paris" }], [undefined, {}]]) {
    for (const parts of serverInputs) {
      const turns = [
        [toolUse(1, "toolu_1"), ...(args === undefined ? [] : [inputJson(1, args)])],
        serverCall(1, parts),
        [toolUse(1, "toolu_2"), inputJson(1, '{"city":"Tokyo"}')],
      ];
      const stream = langchain();
      const updates = turns.flat().flatMap((chunk) => stream.pushAll(chunk));
      // The server tool call takes the index, so the earlier call completes there.
      assert.deepEqual(
        updates.filter(({ type }) => type === "complete").map(({ id, value }) => ({ id, value })),
        [{ id: "toolu_1", value }],
      );
      assert.deepEqual(stream.finish().map(({ id, value }) => ({ id, value })), [
        { id: "toolu_1", value },
        { id: "toolu_2", value: { city: "Tokyo" } },
      ]);
    }
  }
});

test("still fails an Anthropic client call cut off beside a server tool call", () => {
  const pool = createStructuredStreamPool();
  const stream = langchain(pool);
  for (const chunk of [
    ...serverCall(0, ['{"query":"wea']),
    toolUse(1, "toolu_1"),
    inputJson(1, '{"city":"Pa'),
  ]) stream.pushAll(chunk);
  assert.throws(() => stream.finish(), { code: "INCOMPLETE_JSON", id: "toolu_1", adapter: "langchain" });
  assert.equal(pool.size, 0);

  // A server tool call that takes the index of an earlier turn's cut-off call
  // closes that call, as a new ID at the index does.
  const turns = langchain();
  turns.pushAll(toolUse(1, "toolu_1"));
  turns.pushAll(inputJson(1, '{"city":"Pa'));
  assert.throws(() => turns.pushAll(serverToolUse(1)), { code: "INCOMPLETE_JSON", id: "toolu_1" });
});
