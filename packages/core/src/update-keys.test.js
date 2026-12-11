import assert from "node:assert/strict";
import test from "node:test";
import {
  createStructuredStream,
  createStructuredStreamPool,
  defineAdapter,
  readStructured,
  StructuredStreamPool,
} from "./index.js";
import { openAI } from "./openai.js";

// Every update's own keys, in order. Consumers can see both, for example in
// `Object.keys`, `JSON.stringify` and snapshot tests, so neither may change.
const state = ["bytesSeen", "depth", "complete", "inString", "changes", "partialValue"];
const active = ["id", ...state];
const completed = ["id", "text", "value", ...state];
const typed = { start: ["type", ...active], update: ["type", ...active], complete: ["type", ...completed] };
const modes = ["live", "immutable"];

const keysOf = (update) => Object.keys(update);

const openAIEvents = (calls, { done = true } = {}) => {
  const events = [{ type: "response.created", response: { id: "resp", status: "in_progress" } }];
  for (const [id, chunks] of calls) {
    events.push({
      type: "response.output_item.added",
      item: { type: "function_call", id, call_id: id, name: "tool", arguments: "" },
    });
    for (const delta of chunks)
      events.push({ type: "response.function_call_arguments.delta", item_id: id, delta });
    if (done) {
      events.push({
        type: "response.function_call_arguments.done",
        item_id: id,
        arguments: chunks.join(""),
      });
    }
  }
  return events;
};

// A trailing high surrogate is held back until the next push, and the empty
// chunk takes the parser's state-only path, so both are covered.
const chunks = ['{"city":"Par', "is", "", '","note":"\uD83D', "\uDE00", '","n":[1,2', "]}"];

for (const snapshots of modes) {
  test(`scanner updates keep their keys and key order (${snapshots})`, () => {
    const scanner = createStructuredStream({ snapshots });
    assert.deepEqual(keysOf(scanner.state), state);
    for (const chunk of chunks) assert.deepEqual(keysOf(scanner.push(chunk)), state);
    assert.deepEqual(keysOf(scanner.finish()), state);
    assert.deepEqual(keysOf(scanner.state), state);
    scanner.dispose();

    const unfinished = createStructuredStream({ snapshots });
    unfinished.push('{"a":"b"');
    assert.deepEqual(keysOf(unfinished.state), state);
    unfinished.dispose();
  });

  test(`pool updates keep their keys and key order (${snapshots})`, () => {
    const pool = createStructuredStreamPool({ snapshots });
    assert.deepEqual(keysOf(pool.start("a")), active);
    for (const chunk of chunks) assert.deepEqual(keysOf(pool.push("a", chunk)), active);
    assert.deepEqual(keysOf(pool.finish("a")), completed);

    // A start with input returns a push update.
    assert.deepEqual(keysOf(pool.start("b", '{"x":')), active);
    assert.deepEqual(keysOf(pool.push("b", "1}")), active);
    // Final text that differs from the deltas reparses before finishing.
    assert.deepEqual(keysOf(pool.finish("b", '{"x": 1}')), completed);
  });

  test(`integration updates keep their keys and key order (${snapshots})`, () => {
    const stream = openAI(createStructuredStreamPool({ snapshots }));
    const updates = openAIEvents([["call_a", chunks]]).flatMap((event) => stream.pushAll(event));
    assert.deepEqual(
      updates.map(({ type }) => type),
      ["start", ...chunks.map(() => "update"), "complete"],
    );
    for (const update of updates) assert.deepEqual(keysOf(update), typed[update.type]);

    // A completion with no earlier start starts the call from its final text.
    const late = stream.pushAll({
      type: "response.function_call_arguments.done",
      item_id: "call_b",
      arguments: '{"x":1}',
    });
    assert.deepEqual(late.map(({ type }) => type), ["start", "complete"]);
    for (const update of late) assert.deepEqual(keysOf(update), typed[update.type]);
  });

  test(`custom adapter updates keep their keys and key order (${snapshots})`, () => {
    const stream = defineAdapter((event) => event)({ snapshots });
    const updates = [
      [{ type: "start", id: "a" }],
      ...chunks.map((text) => [{ type: "delta", id: "a", text }]),
      [{ type: "end", id: "a" }],
      [{ type: "start", id: "b" }, { type: "delta", id: "b", text: '{"x":1}' }],
    ].flatMap((event) => stream.pushAll(event));
    // A call still open when the source ends completes from `finish()`.
    updates.push(...stream.finish());
    assert.deepEqual(
      updates.map(({ type }) => type),
      ["start", ...chunks.map(() => "update"), "complete", "start", "update", "complete"],
    );
    for (const update of updates) assert.deepEqual(keysOf(update), typed[update.type]);
  });

  test(`readStructured updates keep their keys and key order (${snapshots})`, async () => {
    const read = async (events) => {
      const updates = [];
      for await (const update of readStructured(events, { integration: openAI, limits: { snapshots } }))
        updates.push(update);
      return updates;
    };

    const updates = await read(openAIEvents([["call_a", chunks], ["call_b", ['{"x":', "1}"]]]));
    assert.equal(updates.filter(({ type }) => type === "complete").length, 2);
    for (const update of updates) assert.deepEqual(keysOf(update), typed[update.type]);

    // A call still open when the source ends completes from `finish()`.
    const pending = await read(openAIEvents([["call_c", ['{"y":', "2}"]]], { done: false }));
    assert.equal(pending.at(-1).type, "complete");
    for (const update of pending) assert.deepEqual(keysOf(update), typed[update.type]);
  });
}

const pushEvents = (stream) =>
  openAIEvents([["call", ['{"city":', '"Paris"}']]]).flatMap((event) => stream.pushAll(event));

test("a pool from another copy of the package keeps the same update keys", async () => {
  const copy = await import(new URL("./index.js?update-keys", import.meta.url).href);
  assert.notEqual(copy.StructuredStreamPool.prototype.push, StructuredStreamPool.prototype.push);

  const native = pushEvents(openAI(createStructuredStreamPool()));
  const foreign = pushEvents(openAI(copy.createStructuredStreamPool()));
  assert.deepEqual(foreign.map(keysOf), native.map(keysOf));
  assert.deepEqual(foreign, native);
});

test("a pool with its own push keeps every key it returns, in its order", () => {
  const inner = createStructuredStreamPool();
  const pool = {
    start: (id, chunk) => inner.start(id, chunk),
    push: (id, delta) => ({ trace: "caller", ...inner.push(id, delta) }),
    finish: (id, text) => inner.finish(id, text),
    abort: (id) => inner.abort(id),
    has: (id) => inner.has(id),
    get activeIds() {
      return inner.activeIds;
    },
  };
  const updates = pushEvents(openAI(pool)).filter(({ type }) => type === "update");
  assert.equal(updates.length, 2);
  for (const update of updates) assert.deepEqual(keysOf(update), ["type", "trace", ...active]);
});

test("a subclass that overrides push keeps the keys it returns, and no others", () => {
  class SummaryPool extends StructuredStreamPool {
    push(id, delta) {
      const { partialValue, ...update } = super.push(id, delta);
      return update;
    }
  }
  const updates = pushEvents(openAI(new SummaryPool())).filter(({ type }) => type === "update");
  assert.equal(updates.length, 2);
  for (const update of updates) {
    assert.deepEqual(keysOf(update), typed.update.filter((key) => key !== "partialValue"));
    assert.equal("partialValue" in update, false);
  }
});

test("a pool whose push is replaced on the instance keeps the keys it returns", () => {
  const pool = createStructuredStreamPool();
  const push = pool.push.bind(pool);
  pool.push = (id, delta) => {
    const { id: _, ...update } = push(id, delta);
    return { ...update, id };
  };
  const updates = pushEvents(openAI(pool)).filter(({ type }) => type === "update");
  assert.equal(updates.length, 2);
  for (const update of updates)
    assert.deepEqual(keysOf(update), ["type", ...state, "id"]);
});

// Tracing and instrumentation libraries wrap the method on the prototype
// itself, so `pool.push` still equals `StructuredStreamPool.prototype.push`.
test("a push wrapped on the prototype keeps the keys it returns", async (t) => {
  const push = StructuredStreamPool.prototype.push;
  t.after(() => {
    StructuredStreamPool.prototype.push = push;
  });
  StructuredStreamPool.prototype.push = function (id, delta) {
    return { ...push.call(this, id, delta), traceId: "trace" };
  };
  const traced = [...typed.update, "traceId"];

  const custom = defineAdapter((event) => event)();
  const [, delta] = custom.pushAll([
    { type: "start", id: "custom" },
    { type: "delta", id: "custom", text: "{}" },
    { type: "end", id: "custom" },
  ]);
  assert.deepEqual(keysOf(delta), traced);
  assert.equal(delta.traceId, "trace");

  const pushed = pushEvents(openAI(createStructuredStreamPool())).filter(({ type }) => type === "update");
  assert.equal(pushed.length, 2);
  for (const update of pushed) {
    assert.deepEqual(keysOf(update), traced);
    assert.equal(update.traceId, "trace");
  }

  const read = [];
  for await (const update of readStructured(openAIEvents([["call", ['{"city":', '"Paris"}']]]), {
    integration: openAI,
  }))
    if (update.type === "update") read.push(update);
  assert.equal(read.length, 2);
  for (const update of read) assert.deepEqual(keysOf(update), traced);
});

test("a subclass that inherits push produces the native update", () => {
  class NamedPool extends StructuredStreamPool {}
  assert.deepEqual(
    pushEvents(openAI(new NamedPool())),
    pushEvents(openAI(createStructuredStreamPool())),
  );
});
