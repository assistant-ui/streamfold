import assert from "node:assert/strict";
import test from "node:test";
import { createStructuredStreamPool } from "./index.js";
import { langchain, langchainStreamEvents } from "./langchain.js";

test("LangChain keeps empty arguments separate from interleaved JSON and preserves completion order", () => {
  for (const method of ["push", "pushAll"]) {
    const pool = createStructuredStreamPool();
    const stream = langchain(pool);
    stream[method]({ tool_call_chunks: [
      { id: "paris", index: 0, args: "" },
      { id: "tokyo", args: '{"city":' },
      { id: "unindexed-empty" },
      { id: "indexed-empty", index: 1, args: " \n" },
    ] });
    const partial = stream[method]({ tool_call_chunks: [{ index: 0, args: '{"city":"Pa' }] });
    assert.deepEqual((method === "push" ? partial : partial[0]).partialValue, { city: "Pa" });
    stream[method]({ tool_call_chunks: [
      { index: 0, args: 'ris"}' },
      { id: "tokyo", args: '"Tokyo"}' },
      { index: 0, args: " \t" },
    ] });
    assert.deepEqual(stream.finish().map(({ id, value }) => ({ id, value })), [
      { id: "paris", value: { city: "Paris" } },
      { id: "indexed-empty", value: {} },
      { id: "tokyo", value: { city: "Tokyo" } },
      { id: "unindexed-empty", value: {} },
    ]);
    assert.equal(pool.size, 0);
    assert.equal(stream.finish().length, 4);
  }
});

test("LangChain finishes a client call when a server_tool_use block takes its index", () => {
  const stream = langchain(createStructuredStreamPool());
  stream.pushAll({ tool_call_chunks: [{ index: 0, id: "paris", args: '{"city":"Paris"}' }] });
  const updates = stream.pushAll({
    content: [{ type: "server_tool_use", index: 0, id: "srvtoolu_1", name: "web_search" }],
    tool_call_chunks: [],
  });
  assert.deepEqual(updates.map(({ type, id, value }) => [type, id, value]), [
    ["complete", "paris", { city: "Paris" }],
  ]);
  assert.deepEqual(stream.finish().map(({ id }) => id), ["paris"]);
});

test("LangChain ignores server tool input chunks without reporting them unmatched", () => {
  const diagnostics = [];
  const stream = langchain(createStructuredStreamPool(), {
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic.code),
  });
  stream.pushAll({
    content: [{ type: "server_tool_use", index: 1, id: "srvtoolu_1", name: "web_search" }],
    tool_call_chunks: [],
  });
  assert.deepEqual(stream.pushAll({ content: [], tool_call_chunks: [{ index: 1, args: '{"query":"weather"}' }] }), []);
  assert.deepEqual(diagnostics, []);
});

test("LangChain empty arguments complete with immutable value patches", () => {
  const stream = langchain(createStructuredStreamPool({ snapshots: "immutable" }));
  const initial = stream.pushAll({ tool_call_chunks: [{ id: "weather", args: " " }] })[0];
  assert.equal(initial.partialValue, undefined);
  const [completed] = stream.finish();
  assert.deepEqual(completed.value, {});
  assert.ok(Object.isFrozen(completed.value));
  assert.deepEqual(completed.changes, [
    { op: "set", path: [], value: {} },
    { op: "complete", path: [] },
  ]);
  assert.equal(initial.partialValue, undefined);
});

test("LangChain empty argument fallback preserves validation and byte limits", () => {
  for (const [limits, text, code] of [
    [{}, '{"city":', "INCOMPLETE_JSON"],
    [{}, '{"city":invalid}', "INVALID_JSON"],
    [{ maxBytes: 1 }, "", "MAX_BYTES_EXCEEDED"],
    [{ maxBytes: 2 }, "   ", "MAX_BYTES_EXCEEDED"],
  ]) {
    const pool = createStructuredStreamPool(limits);
    const stream = langchain(pool);
    stream.pushAll({ tool_call_chunks: [{ id: "weather", index: 0 }] });
    assert.throws(() => {
      stream.pushAll({ tool_call_chunks: [{ index: 0, args: text }] });
      stream.finish();
    }, { code, id: "weather", adapter: "langchain" });
    assert.equal(pool.size, 0);
    assert.throws(() => stream.finish(), { code });
  }
});

// `ChatModelStreamEvent`s as @langchain/core 1.4.1 and LangGraph 1.7.5 emit them.
const blockStart = (index, id, args = "") => ({
  event: "content-block-start",
  index,
  content: { type: "tool_call_chunk", id, name: "weather", args, index },
});
const slice = (index, args) => ({
  event: "content-block-delta",
  index,
  delta: { type: "tool-call-delta", args },
});
const snapshot = (index, args, fields = {}) => ({
  event: "content-block-delta",
  index,
  delta: { type: "block-delta", fields: { type: "tool_call_chunk", args, ...fields } },
});
const blockFinish = (index, id, args) => ({
  event: "content-block-finish",
  index,
  content: { type: "tool_call", id, name: "weather", args },
});
const invalid = (index, id, args) => ({
  event: "content-block-finish",
  index,
  content: {
    type: "invalid_tool_call",
    id,
    name: "weather",
    args,
    error: "Failed to parse tool call arguments as JSON",
  },
});
const messageStart = { event: "message-start", id: "run-1" };
const messageFinish = { event: "message-finish", reason: "stop" };
const lifecycle = (updates) =>
  updates.map(({ type, id, partialValue, value }) => [type, id, type === "complete" ? value : partialValue]);

test("LangChain stream events complete interleaved calls at their block finish", () => {
  for (const method of ["push", "pushAll"]) {
    const pool = createStructuredStreamPool({ snapshots: "immutable" });
    const stream = langchainStreamEvents(pool);
    const updates = [];
    for (const event of [
      messageStart,
      { event: "content-block-start", index: 0, content: { type: "text", text: "" } },
      { event: "content-block-delta", index: 0, delta: { type: "text-delta", text: "Checking." } },
      blockStart(1, "paris"),
      blockStart(2, "tokyo"),
      slice(1, '{"city":"Pa'),
      slice(2, '{"city":"To'),
      slice(1, ""),
      slice(1, 'ris"}'),
      blockFinish(1, "paris", { city: "Paris" }),
      slice(2, 'kyo"}'),
      { event: "content-block-finish", index: 0, content: { type: "text", text: "Checking." } },
      blockFinish(2, "tokyo", { city: "Tokyo" }),
      { event: "usage", usage: { output_tokens: 9 } },
      messageFinish,
    ]) {
      const result = stream[method](event);
      if (method === "pushAll") updates.push(...result);
      else if (result !== undefined) updates.push(result);
    }
    if (method === "pushAll") {
      assert.deepEqual(lifecycle(updates), [
        ["start", "paris", undefined],
        ["start", "tokyo", undefined],
        ["update", "paris", { city: "Pa" }],
        ["update", "tokyo", { city: "To" }],
        ["update", "paris", { city: "Paris" }],
        ["complete", "paris", { city: "Paris" }],
        ["update", "tokyo", { city: "Tokyo" }],
        ["complete", "tokyo", { city: "Tokyo" }],
      ]);
    } else {
      assert.equal(updates.length, 8);
    }
    assert.equal(pool.size, 0);
    assert.deepEqual(stream.finish().map(({ id, text }) => [id, text]), [
      ["paris", '{"city":"Paris"}'],
      ["tokyo", '{"city":"Tokyo"}'],
    ]);
  }
});

test("LangChain stream events append snapshots that extend the text already parsed", () => {
  const pool = createStructuredStreamPool({ snapshots: "immutable" });
  const stream = langchainStreamEvents(pool);
  const updates = [
    blockStart(0, "paris", '{"ci'),
    snapshot(0, '{"city":"Pa'),
    snapshot(0, '{"city":"Pa', { id: "paris", name: "weather" }),
    snapshot(0, undefined, { name: "weather" }),
    snapshot(0, '{"city":"Paris"}'),
    blockFinish(0, "paris", { city: "Paris" }),
  ].flatMap((event) => stream.pushAll(event));
  assert.deepEqual(lifecycle(updates), [
    ["start", "paris", {}],
    ["update", "paris", { city: "Pa" }],
    ["update", "paris", { city: "Paris" }],
    ["complete", "paris", { city: "Paris" }],
  ]);
  assert.equal(updates.at(-1).text, '{"city":"Paris"}');
  assert.equal(pool.size, 0);
});

test("LangChain stream events fail closed when a snapshot rewrites earlier arguments", () => {
  const pool = createStructuredStreamPool();
  const diagnostics = [];
  const stream = langchainStreamEvents(pool, { onDiagnostic: (d) => diagnostics.push(d) });
  stream.pushAll(blockStart(0, "paris"));
  stream.pushAll(blockStart(1, "tokyo"));
  stream.pushAll(snapshot(0, '{"city":"Pa'));
  const rewrite = snapshot(0, '{"city":"Lyon"}');
  const expected = {
    code: "INTEGRATION_ERROR",
    id: "paris",
    adapter: "langchain-stream-events",
    eventType: "content-block-delta",
    message: /rewrote earlier arguments of tool call paris/,
  };
  assert.throws(() => stream.pushAll(rewrite), (error) => {
    assert.equal(error.cause, rewrite.delta);
    return true;
  });
  assert.throws(() => stream.pushAll(rewrite), expected);
  assert.equal(pool.size, 0);
  assert.throws(() => stream.finish(), expected);
  assert.deepEqual(diagnostics.map(({ code, id }) => [code, id]), [["STREAM_ERROR", "paris"]]);
});

test("LangChain stream events reject a block that mixes appended slices with snapshots", () => {
  for (const events of [
    [slice(0, '{"city":'), snapshot(0, '{"city":"Paris"}')],
    [snapshot(0, '{"city":'), slice(0, '"Paris"}')],
  ]) {
    const pool = createStructuredStreamPool();
    const stream = langchainStreamEvents(pool);
    stream.pushAll(blockStart(0, "paris"));
    stream.pushAll(events[0]);
    assert.throws(() => stream.pushAll(events[1]), {
      code: "INTEGRATION_ERROR",
      id: "paris",
      message: /mixed `tool-call-delta` slices with `block-delta` snapshots/,
    });
    assert.equal(pool.size, 0);
  }
});

test("LangChain stream events fail on invalid_tool_call and discard sibling calls", () => {
  const pool = createStructuredStreamPool();
  const stream = langchainStreamEvents(pool);
  stream.pushAll(blockStart(0, "paris"));
  stream.pushAll(blockStart(1, "tokyo"));
  stream.pushAll(slice(0, '{"city":'));
  stream.pushAll(slice(1, '{"city":"Tokyo"}'));
  const finish = invalid(0, "paris", '{"city":');
  assert.throws(() => stream.pushAll(finish), (error) => {
    assert.equal(error.code, "INTEGRATION_ERROR");
    assert.equal(error.id, "paris");
    assert.equal(error.eventType, "content-block-finish");
    assert.match(error.message, /paris as invalid_tool_call: Failed to parse tool call arguments as JSON/);
    assert.equal(error.cause, finish.content);
    return true;
  });
  assert.equal(pool.size, 0);
  assert.throws(() => stream.pushAll(blockFinish(1, "tokyo", { city: "Tokyo" })), { id: "paris" });

  // Core 1.4.1 through 1.5.1 finish a call with no argument text this way too.
  const empty = langchainStreamEvents(createStructuredStreamPool());
  empty.pushAll(blockStart(0, "now"));
  assert.throws(() => empty.pushAll(invalid(0, "now", "")), { code: "INTEGRATION_ERROR", id: "now" });
});

test("LangChain stream events fail on an error event and keep its code as the cause", () => {
  const pool = createStructuredStreamPool();
  const stream = langchainStreamEvents(pool);
  const completed = stream.pushAll(blockStart(0, "paris", '{"city":"Paris"}'));
  stream.pushAll(blockFinish(0, "paris", { city: "Paris" }));
  stream.pushAll(blockStart(1, "tokyo"));
  stream.pushAll(slice(1, '{"city":"To'));
  const error = { event: "error", message: "Overloaded", code: "overloaded_error" };
  assert.throws(() => stream.pushAll(error), (failure) => {
    assert.equal(failure.message, "Overloaded");
    assert.equal(failure.code, "INTEGRATION_ERROR");
    assert.equal(failure.eventType, "error");
    assert.equal(failure.cause, error);
    return true;
  });
  assert.equal(completed[0].type, "start");
  assert.equal(pool.size, 0);
  assert.throws(() => langchainStreamEvents().pushAll({ event: "error" }), {
    message: "LangChain chat model stream failed.",
  });
});

test("LangChain stream events require content-block-finish before message-finish or EOF", () => {
  for (const end of ["message-finish", "eof"]) {
    for (const text of ['{"city":"Paris"}', '{"city":"Pa', ""]) {
      const pool = createStructuredStreamPool();
      const stream = langchainStreamEvents(pool);
      stream.pushAll(blockStart(0, "paris", text));
      assert.throws(
        () => (end === "eof" ? stream.finish() : stream.pushAll(messageFinish)),
        {
          code: "INTEGRATION_ERROR",
          id: "paris",
          message: end === "eof"
            ? /ended before content-block-finish for tool call paris; consume the complete stream or abort it/
            : /message finished before content-block-finish for tool call paris/,
        },
      );
      assert.equal(pool.size, 0);
    }
  }
});

test("LangChain stream events complete a call with no argument text from its finished args", () => {
  const stream = langchainStreamEvents(createStructuredStreamPool({ snapshots: "immutable" }));
  // LangGraph emits a whole tool_call block this way when a message was not streamed.
  const whole = [
    blockStart(0, "paris"),
    blockFinish(0, "paris", { city: "Paris" }),
    blockStart(1, "now"),
    slice(1, " "),
    blockFinish(1, "now", {}),
    { event: "content-block-start", index: 2, content: { type: "tool_call", id: "tokyo", name: "weather", args: { city: "Tokyo" } } },
    blockFinish(2, "tokyo", { city: "Tokyo" }),
  ].flatMap((event) => stream.pushAll(event));
  assert.deepEqual(
    whole.filter((u) => u.type === "complete").map(({ id, text, value }) => [id, text, value]),
    [
      ["paris", '{"city":"Paris"}', { city: "Paris" }],
      ["now", "{}", {}],
      ["tokyo", '{"city":"Tokyo"}', { city: "Tokyo" }],
    ],
  );

  const missing = langchainStreamEvents(createStructuredStreamPool());
  missing.pushAll(blockStart(0, "paris"));
  assert.throws(() => missing.pushAll(blockFinish(0, "paris", undefined)), {
    code: "INTEGRATION_ERROR",
    id: "paris",
    message: /without argument text or an `args` object/,
  });
});

test("LangChain stream events complete a streamed call from its text, not its finished args", () => {
  const stream = langchainStreamEvents(createStructuredStreamPool());
  const text = '{"city": "Paris", "days": 2}';
  stream.pushAll(blockStart(0, "paris"));
  stream.pushAll(slice(0, text));
  const [completion] = stream.pushAll(blockFinish(0, "paris", { days: 2, city: "Paris" }));
  assert.equal(completion.type, "complete");
  assert.equal(completion.text, text);
  assert.deepEqual(Object.keys(completion.value), ["city", "days"]);
  assert.deepEqual(completion.changes, []);
});

test("LangChain stream events reject ambiguous tool blocks", () => {
  const cases = [
    [[{ ...blockStart(0, ""), content: { type: "tool_call_chunk", args: "" } }], /started without an `id`/],
    [[blockStart(0, "paris"), blockFinish(0, "paris", {}), blockStart(1, "paris")], /id paris is reused/],
    [[blockStart(0, "paris"), blockStart(0, "tokyo")], /started content block 0 while it was still open/],
    [[{ event: "content-block-start", index: 0, content: { type: "text", text: "" } }, blockStart(0, "paris")], /still open/],
    [[blockStart(-1, "paris")], /`index` must be a nonnegative integer/],
    [[blockStart(0, "paris"), snapshot(0, "{", { id: "tokyo" })], /changed tool call paris to id tokyo/],
    [[blockStart(0, "paris"), snapshot(0, "{", { type: "text" })], /changed tool call paris from tool_call_chunk to text/],
    [[blockStart(0, "paris"), slice(0, 1)], /non-string `args`/],
    [[blockStart(0, "paris"), blockFinish(0, "tokyo", {})], /finished tool call paris with id tokyo/],
    [[blockStart(0, "paris"), { event: "content-block-finish", index: 0, content: { type: "text", text: "" } }], /finished tool call paris as text/],
  ];
  for (const [events, message] of cases) {
    const pool = createStructuredStreamPool();
    const stream = langchainStreamEvents(pool);
    assert.throws(() => {
      for (const event of events) stream.pushAll(event);
    }, { code: "INTEGRATION_ERROR", message });
    assert.equal(pool.size, 0);
  }
});

test("LangChain stream events ignore server tool calls and report stray tool deltas", () => {
  const diagnostics = [];
  const stream = langchainStreamEvents(createStructuredStreamPool(), {
    onDiagnostic: (d) => diagnostics.push([d.code, d.eventType, d.id]),
  });
  for (const event of [
    { event: "content-block-start", index: 0, content: { type: "server_tool_call_chunk", id: "srv", name: "web_search", args: "" } },
    slice(0, '{"q":"weather"}'),
    { event: "content-block-finish", index: 0, content: { type: "server_tool_call", id: "srv", name: "web_search", args: { q: "weather" } } },
    slice(3, "{}"),
    snapshot(4, "{}"),
    blockFinish(5, "lost", {}),
    messageFinish,
  ]) {
    assert.deepEqual(stream.pushAll(event), []);
  }
  assert.deepEqual(stream.finish(), []);
  assert.deepEqual(diagnostics, [
    ["UNMATCHED_TOOL_EVENT", "content-block-delta", undefined],
    ["UNMATCHED_TOOL_EVENT", "content-block-delta", undefined],
    ["UNMATCHED_TOOL_EVENT", "content-block-finish", "lost"],
    ["NO_TOOL_EVENTS", undefined, undefined],
  ]);

  const text = [];
  const textOnly = langchainStreamEvents(createStructuredStreamPool(), { onDiagnostic: (d) => text.push(d.code) });
  textOnly.pushAll(messageStart);
  textOnly.pushAll({ event: "content-block-start", index: 0, content: { type: "text", text: "Hi" } });
  textOnly.pushAll({ event: "content-block-finish", index: 0, content: { type: "text", text: "Hi" } });
  textOnly.pushAll(messageFinish);
  assert.deepEqual(textOnly.finish(), []);
  assert.deepEqual(text, ["NO_TOOL_EVENTS"]);
});

// A web search cut off at `max_tokens`, as `convertAnthropicStream` in
// @langchain/anthropic 1.6.5 and 1.6.7 emits it (dist/utils/stream_events.js:
// `mapBlockToContentBlock` starts a `server_tool_use` block as
// `server_tool_call_chunk`, and `finalizeBlock` finishes input that doesn't
// parse as `invalid_tool_call`). Captured offline from `ChatAnthropic` with a
// stub client replaying Anthropic stream events.
const serverStart = (index, id) => ({
  event: "content-block-start",
  index,
  content: { type: "server_tool_call_chunk", id, name: "web_search", args: "", index },
});
const serverCutOff = (index, id, args) => ({
  event: "content-block-finish",
  index,
  content: {
    type: "invalid_tool_call",
    id,
    name: "web_search",
    args,
    error: "Failed to parse tool call arguments as JSON",
  },
});

test("LangChain stream events skip a server tool call cut off mid-input", () => {
  const server = (index) => [
    serverStart(index, "srvtoolu_1"),
    slice(index, '{"query":'),
    slice(index, '"weather in Pa'),
    serverCutOff(index, "srvtoolu_1", '{"query":"weather in Pa'),
  ];
  const client = (index) => [
    blockStart(index, "toolu_1"),
    slice(index, '{"city":'),
    slice(index, '"Paris"}'),
    blockFinish(index, "toolu_1", { city: "Paris" }),
  ];
  for (const events of [[...client(0), ...server(1)], [...server(0), ...client(1)]]) {
    const pool = createStructuredStreamPool();
    const diagnostics = [];
    const stream = langchainStreamEvents(pool, { onDiagnostic: (d) => diagnostics.push(d.code) });
    for (const event of [messageStart, ...events, { event: "message-finish", reason: "length" }]) {
      stream.pushAll(event);
    }
    assert.deepEqual(stream.finish().map(({ id, value }) => [id, value]), [["toolu_1", { city: "Paris" }]]);
    assert.deepEqual(diagnostics, []);
    assert.equal(pool.size, 0);
  }

  // A client call cut off the same way still fails, with or without a server
  // tool call beside it, and so does `invalid_tool_call` for any other block.
  for (const events of [
    [...server(0), blockStart(1, "toolu_1"), slice(1, '{"city":"Pa'), invalid(1, "toolu_1", '{"city":"Pa')],
    [{ event: "content-block-start", index: 0, content: { type: "text", text: "" } }, invalid(0, "toolu_1", "")],
  ]) {
    const pool = createStructuredStreamPool();
    const stream = langchainStreamEvents(pool);
    assert.throws(() => {
      for (const event of events) stream.pushAll(event);
    }, { code: "INTEGRATION_ERROR", id: "toolu_1", message: /toolu_1 as invalid_tool_call/ });
    assert.equal(pool.size, 0);
  }
});

test("LangChain stream events ignore a server tool call left open at message-finish or EOF", () => {
  for (const end of ["message-finish", "eof"]) {
    const diagnostics = [];
    const stream = langchainStreamEvents(createStructuredStreamPool(), {
      onDiagnostic: (d) => diagnostics.push(d.code),
    });
    stream.pushAll(serverStart(0, "srvtoolu_1"));
    stream.pushAll(slice(0, '{"query":"wea'));
    if (end === "message-finish") stream.pushAll(messageFinish);
    assert.deepEqual(stream.finish(), []);
    assert.deepEqual(diagnostics, ["NO_TOOL_EVENTS"]);
  }
});
