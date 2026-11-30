import assert from "node:assert/strict";
import test from "node:test";
import { createStructuredStreamPool, readStructured } from "./index.js";
import { mistralConversations } from "./mistral.js";

// Frames shaped like `@mistralai/mistralai` 3.4.0's decoded `ConversationEvents`.
const frame = (data) => ({ event: data.type, data });
const delta = (outputIndex, toolCallId, args) =>
  frame({
    type: "function.call.delta",
    outputIndex,
    id: `fc_${toolCallId}`,
    name: "weather",
    toolCallId,
    arguments: args,
  });
const started = frame({ type: "conversation.response.started", conversationId: "conv" });
const text = frame({ type: "message.output.delta", outputIndex: 2, id: "msg", content: "Checking", role: "assistant" });
const done = frame({
  type: "conversation.response.done",
  usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
});
const providerError = frame({ type: "conversation.response.error", message: "Rate limit exceeded", code: 429 });
// The SDK's fallback for an event that fails its schema keeps the SSE event name.
const undecoded = (raw) => ({ event: raw.type, data: { type: "UNKNOWN", raw, isUnknown: true } });

const lifecycle = (updates) => updates.map(({ type, id }) => [type, id]);
// CI also runs these tests on Node.js 20, which has no Array.fromAsync.
const drain = async (iterator) => {
  for await (const _ of iterator);
};

test("interleaved parallel calls stream by output index and complete at conversation.response.done", () => {
  const pool = createStructuredStreamPool({ snapshots: "immutable" });
  const stream = mistralConversations(pool);
  const updates = [
    started,
    delta(0, "call_a", '{"city":"Pa'),
    text,
    delta(1, "call_b", '{"city":"Ro'),
    delta(0, "call_a", 'ris"}'),
    delta(1, "call_b", 'me","days":2}'),
  ].flatMap((event) => stream.pushAll(event));
  assert.deepEqual(lifecycle(updates), [
    ["start", "call_a"], ["update", "call_a"],
    ["start", "call_b"], ["update", "call_b"],
    ["update", "call_a"], ["update", "call_b"],
  ]);
  assert.deepEqual(updates[1].partialValue, { city: "Pa" });
  assert.deepEqual(updates[3].partialValue, { city: "Ro" });
  // Both arguments are complete JSON, but no event has closed either call yet.
  assert.deepEqual(pool.activeIds, ["call_a", "call_b"]);

  const completed = stream.pushAll(done);
  assert.deepEqual(
    completed.map(({ type, id, value }) => [type, id, value]),
    [
      ["complete", "call_a", { city: "Paris" }],
      ["complete", "call_b", { city: "Rome", days: 2 }],
    ],
  );
  assert.deepEqual(pool.activeIds, []);
  assert.deepEqual(stream.finish().map(({ id }) => id), ["call_a", "call_b"]);
});

test("legacy push returns the last update and finish closes nothing twice", () => {
  const stream = mistralConversations();
  assert.equal(stream.push(delta(0, "call_a", "{}")).id, "call_a");
  assert.deepEqual(stream.push(done).value, {});
  assert.deepEqual(stream.finish().map(({ id }) => id), ["call_a"]);
  // A second finish() returns the same completion history, like other built-in adapters.
  assert.deepEqual(stream.finish().map(({ id }) => id), ["call_a"]);
});

test("invalid arguments throw INVALID_OPTIONS at creation and report every issue", () => {
  const invalid = (...patterns) => (error) => {
    assert.ok(error instanceof TypeError);
    assert.equal(error.code, "INVALID_OPTIONS");
    assert.equal(error.adapter, "mistral-conversations");
    for (const pattern of patterns) assert.match(error.message, pattern);
    return true;
  };
  // Limits passed where the pool goes, as a custom adapter factory takes them.
  assert.throws(
    () => mistralConversations({ snapshots: "immutable" }),
    invalid(/StructuredStreamPool .*received an object\); pass limits to `createStructuredStreamPool\(limits\)`/),
  );
  assert.throws(() => mistralConversations(undefined, 5), invalid(/options must be an object or undefined \(received 5\)/));
  assert.throws(
    () => mistralConversations(undefined, { onDiagnostic: "log" }),
    invalid(/`onDiagnostic` must be a function or undefined \(received "log"\)/),
  );
  assert.throws(
    () => mistralConversations({ maxBytes: 1 }, []),
    invalid(/first argument \(received an object\)/, /options must be .*received an array\)/),
  );
  mistralConversations(undefined, {});
  mistralConversations(createStructuredStreamPool(), { onDiagnostic: undefined });
});

test("invalid limits fail the managed reader with INVALID_OPTIONS", async () => {
  await assert.rejects(
    drain(readStructured([done], { integration: mistralConversations, limits: { maxBytes: 0 } })),
    { code: "INVALID_OPTIONS" },
  );
});

test("pushAll after finish() throws without starting a call", () => {
  const pool = createStructuredStreamPool();
  const stream = mistralConversations(pool);
  stream.pushAll(delta(0, "call_a", "{}"));
  stream.pushAll(done);
  stream.finish();
  for (const event of [delta(1, "call_b", "{}"), text]) {
    assert.throws(() => stream.pushAll(event), (error) => {
      assert.equal(error.code, "INTEGRATION_ERROR");
      assert.equal(error.adapter, "mistral-conversations");
      assert.match(error.message, /has been finished; create one integration for each response/);
      return true;
    });
  }
  assert.deepEqual(pool.activeIds, []);
});

test("pushAll and finish after the managed reader disposes the integration throw STREAM_DISPOSED", async () => {
  let stream;
  const integration = (pool, options) => (stream = mistralConversations(pool, options));
  // Early exit with a call open, then a normal EOF after conversation.response.done.
  for await (const update of readStructured([delta(0, "call_a", '{"city":')], { integration })) {
    assert.equal(update.type, "start");
    break;
  }
  assert.throws(() => stream.pushAll(delta(1, "call_b", "{}")), { code: "STREAM_DISPOSED", adapter: "mistral-conversations" });
  await drain(readStructured([delta(0, "call_a", "{}"), done], { integration }));
  assert.throws(() => stream.finish(), { code: "STREAM_DISPOSED", adapter: "mistral-conversations" });
});

const unmatched = [
  ["a missing toolCallId", [delta(0, undefined, "{}")], /missing its `toolCallId`/],
  ["an empty toolCallId", [delta(0, "", "{}")], /missing its `toolCallId`/],
  ["a negative outputIndex", [delta(-1, "call_b", "{}")], /nonnegative integer `outputIndex`/],
  ["a delta with non-string arguments", [delta(1, "call_b", { city: "Rome" })], /string `arguments`/],
  [
    "a delta the SDK could not decode",
    [undecoded({ type: "function.call.delta", output_index: 0, id: "fc_call_a", tool_call_id: "call_a", arguments: "}" })],
    /SDK could not decode a function.call.delta/,
  ],
  ["a changed call at an open output index", [delta(0, "call_b", "}")], /output index 0 changed from tool call call_a to call_b/, "call_a"],
  ["a call reused at another output index", [delta(1, "call_a", "}")], /tool call call_a appeared at output index 1 while open at output index 0/, "call_a"],
  ["a delta after conversation.response.done", [done, delta(1, "call_b", "{}")], /after conversation.response.done/],
];

for (const [label, events, message, id] of unmatched) {
  test(`${label} fails the stream instead of dropping argument text`, () => {
    const pool = createStructuredStreamPool();
    const diagnostics = [];
    const stream = mistralConversations(pool, { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) });
    const updates = stream.pushAll(delta(0, "call_a", '{"city":"Paris"}'));
    for (const event of events.slice(0, -1)) updates.push(...stream.pushAll(event));
    let failure;
    assert.throws(() => stream.pushAll(events.at(-1)), (error) => {
      failure = error;
      assert.equal(error.code, "INTEGRATION_ERROR");
      assert.equal(error.adapter, "mistral-conversations");
      assert.equal(error.eventType, "function.call.delta");
      assert.equal(error.id, id);
      assert.match(error.message, message);
      return true;
    });
    assert.deepEqual(pool.activeIds, []);
    assert.deepEqual(diagnostics.map(({ code, error }) => [code, error]), [["STREAM_ERROR", failure]]);
    assert.throws(() => stream.pushAll(done), (error) => error === failure);
    assert.throws(() => stream.finish(), (error) => error === failure);
    // The open call only completes when its own response.done came first.
    assert.equal(updates.some(({ type }) => type === "complete"), events[0] === done);
  });
}

test("conversation.response.error fails with the provider message and aborts pending calls", () => {
  for (const [event, cause] of [
    [providerError, providerError.data],
    // A code that is not an integer fails the SDK schema; the error still fails the read.
    [
      undecoded({ type: "conversation.response.error", message: "Rate limit exceeded", code: "rate_limited" }),
      { type: "UNKNOWN", raw: { type: "conversation.response.error", message: "Rate limit exceeded", code: "rate_limited" }, isUnknown: true },
    ],
  ]) {
    const pool = createStructuredStreamPool();
    const diagnostics = [];
    const stream = mistralConversations(pool, { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) });
    stream.pushAll(delta(0, "call_a", '{"city":"Paris"}'));
    stream.pushAll(delta(1, "call_b", '{"city":'));
    let failure;
    assert.throws(() => stream.pushAll(event), (error) => {
      failure = error;
      assert.equal(error.code, "INTEGRATION_ERROR");
      assert.equal(error.eventType, "conversation.response.error");
      assert.equal(error.message, "Rate limit exceeded");
      assert.deepEqual(error.cause, cause);
      return true;
    });
    assert.deepEqual(pool.activeIds, []);
    assert.deepEqual(diagnostics.map(({ code }) => code), ["STREAM_ERROR"]);
    assert.throws(() => stream.finish(), (error) => error === failure);
  }
  const stream = mistralConversations();
  assert.throws(
    () => stream.pushAll(frame({ type: "conversation.response.error", message: "", code: 500 })),
    /^Error: Mistral conversation response failed$/,
  );
});

test("EOF before conversation.response.done fails even when the arguments are complete JSON", async () => {
  const pool = createStructuredStreamPool();
  const stream = mistralConversations(pool);
  stream.pushAll(delta(0, "call_a", '{"city":"Paris"}'));
  stream.pushAll(delta(1, "call_b", '{"city":"Rome"}'));
  let failure;
  assert.throws(() => stream.finish(), (error) => {
    failure = error;
    assert.equal(error.code, "INTEGRATION_ERROR");
    assert.equal(error.id, "call_a");
    assert.equal(error.eventType, undefined);
    assert.match(error.message, /ended before conversation.response.done for tool call call_a/);
    return true;
  });
  assert.deepEqual(pool.activeIds, []);
  assert.throws(() => stream.finish(), (error) => error === failure);

  const updates = [];
  await assert.rejects(
    async () => {
      for await (const update of readStructured([started, delta(0, "call_a", "{}")], { integration: mistralConversations })) {
        updates.push(update.type);
      }
    },
    { code: "INTEGRATION_ERROR", id: "call_a" },
  );
  assert.deepEqual(updates, ["start", "update"]);
});

test("a response.done the SDK could not decode still completes its calls", () => {
  const stream = mistralConversations();
  stream.pushAll(delta(0, "call_a", '{"n":1}'));
  const [completed] = stream.pushAll(undecoded({ type: "conversation.response.done" }));
  assert.deepEqual([completed.type, completed.id, completed.value], ["complete", "call_a", { n: 1 }]);
});

test("text, tool executions, and handoffs produce no updates", () => {
  const diagnostics = [];
  const stream = mistralConversations(undefined, { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic.code) });
  for (const event of [
    started,
    text,
    frame({ type: "tool.execution.started", outputIndex: 0, id: "tool", name: "web_search", arguments: "{}" }),
    frame({ type: "tool.execution.done", outputIndex: 0, id: "tool", name: "web_search" }),
    frame({ type: "agent.handoff.started", outputIndex: 1, id: "handoff", previousAgentId: "a", previousAgentName: "A" }),
    undecoded({ type: "conversation.response.later" }),
    done,
  ]) {
    assert.deepEqual(stream.pushAll(event), []);
  }
  assert.deepEqual(stream.finish(), []);
  assert.deepEqual(diagnostics, ["NO_TOOL_EVENTS"]);
});
