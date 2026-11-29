import assert from "node:assert/strict";
import test from "node:test";
import { createStructuredStreamPool, readStructured } from "./index.js";
import { cohere } from "./cohere.js";

const start = (index, id, args = "") => ({ type: "tool-call-start", index, delta: { message: { tool_calls: { id, function: { arguments: args } } } } });
const delta = (index, args) => ({ type: "tool-call-delta", index, delta: { message: { tool_calls: { function: { arguments: args } } } } });
const end = (index) => ({ type: "tool-call-end", index });

test("Cohere handles decoded wire arguments and finalizes each call once", () => {
  const stream = cohere();
  stream.push(start(0, "first", '{"city":'));
  stream.push(delta(0, '"Paris"}'));
  assert.deepEqual(stream.pushAll(end(0)).map(({ id, value }) => ({ id, value })), [{ id: "first", value: { city: "Paris" } }]);
  assert.deepEqual(stream.pushAll(end(0)), []);
  stream.push(start(0, "second", "{}"));
  assert.deepEqual(stream.finish().map(({ id, value }) => ({ id, value })), [{ id: "first", value: { city: "Paris" } }, { id: "second", value: {} }]);
});

test("Cohere releases active calls on truncated arguments, limits, or provider errors", () => {
  for (const [options, input, ending, expected] of [
    [{}, '{"city":', end(0), /complete|incomplete/i],
    [{ maxBytes: 4 }, '{"city":"Paris"}', end(0), /maxBytes/],
    [{}, '{}', { type: "message-end", delta: { error: "generation failed" } }, /generation failed/],
  ]) {
    const pool = createStructuredStreamPool(options);
    const stream = cohere(pool);
    stream.push(start(0, "first"));
    stream.push(start(1, "second"));
    assert.throws(() => { stream.push(delta(0, input)); stream.push(ending); }, expected);
    assert.equal(pool.size, 0);
    assert.throws(() => stream.finish(), expected);
  }
});

test("Cohere ignores text and diagnoses uncorrelated argument events", () => {
  const diagnostics = [];
  const stream = cohere(undefined, { onDiagnostic: (value) => diagnostics.push(value) });
  assert.deepEqual(stream.pushAll({ type: "content-delta", delta: { message: { content: { text: "Hello" } } } }), []);
  stream.push(delta(9, "{}"));
  stream.push({ type: "tool-call-start", delta: { message: { tool_calls: { id: "missing-index" } } } });
  assert.deepEqual(stream.finish(), []);
  assert.equal(diagnostics.filter(({ code }) => code === "UNMATCHED_TOOL_EVENT").length, 2);
});

test("Cohere failure endings release pending calls even without an error message", () => {
  for (const method of ["push", "pushAll"]) {
    for (const details of [
      { finishReason: "ERROR" },
      { finish_reason: "TIMEOUT" },
      { finishReason: "TIMEOUT", error: "provider deadline expired" },
      { finish_reason: "ERROR", error: "" },
    ]) {
      const pool = createStructuredStreamPool();
      const diagnostics = [];
      const stream = cohere(pool, { onDiagnostic: (event) => diagnostics.push(event) });
      stream[method](start(0, "complete-json", "{}"));
      stream[method](start(1, "partial-json", '{"city":'));
      const reason = details.finishReason ?? details.finish_reason;
      let failure;
      assert.throws(() => stream[method]({ type: "message-end", delta: details }), (error) => {
        failure = error;
        assert.equal(error.message, details.error || `Cohere generation failed: ${reason}`);
        assert.equal(error.code, "INTEGRATION_ERROR");
        assert.equal(error.adapter, "cohere");
        assert.equal(error.eventType, "message-end");
        assert.equal(error.cause, details);
        return true;
      });
      assert.equal(pool.size, 0);
      assert.throws(() => stream.finish(), (error) => error === failure);
      assert.throws(() => stream[method](end(0)), (error) => error === failure);
      assert.deepEqual(diagnostics.map(({ code }) => code), ["STREAM_ERROR"]);
      assert.equal(diagnostics[0].error, failure);
    }
  }
});

const noArgsStart = (initial) => initial === undefined
  ? { type: "tool-call-start", index: 0, delta: { message: { toolCalls: { id: "no-args", type: "function", function: { name: "now" } } } } }
  : start(0, "no-args", initial);

test("Cohere tool calls without argument text complete as empty objects at tool-call-end", () => {
  for (const [initial, deltas] of [["", []], [undefined, []], ["", [""]], [" ", ["\n"]]]) {
    const pool = createStructuredStreamPool();
    const stream = cohere(pool);
    stream.pushAll(noArgsStart(initial));
    for (const text of deltas) stream.pushAll(delta(0, text));
    const completed = stream.pushAll(end(0));
    assert.deepEqual(completed.map(({ id, text, value }) => ({ id, text, value })), [{ id: "no-args", text: "{}", value: {} }]);
    assert.deepEqual(stream.finish().map(({ id, value }) => ({ id, value })), [{ id: "no-args", value: {} }]);
    assert.equal(pool.size, 0);
  }
  const stream = cohere();
  stream.push(start(0, "partial", " "));
  stream.push(delta(0, '{"city":'));
  assert.throws(() => stream.push(end(0)), { code: "INCOMPLETE_JSON" });
});

test("Cohere fails closed when the stream ends before an empty tool call ends", async () => {
  for (const method of ["push", "pushAll"]) {
    for (const [initial, deltas] of [["", []], [undefined, []], ["", [""]], [" ", ["\n"]]]) {
      const diagnostics = [];
      const pool = createStructuredStreamPool();
      const stream = cohere(pool, { onDiagnostic: (event) => diagnostics.push(event) });
      stream[method](noArgsStart(initial));
      for (const text of deltas) stream[method](delta(0, text));
      stream[method](start(1, "weather", '{"city":"Paris"}'));
      let failure;
      assert.throws(() => stream.finish(), (error) => {
        failure = error;
        assert.equal(error.code, "INTEGRATION_ERROR");
        assert.equal(error.id, "no-args");
        assert.equal(error.adapter, "cohere");
        assert.match(error.message, /ended before tool-call-end for tool call no-args/);
        return true;
      });
      assert.equal(pool.size, 0);
      assert.throws(() => stream.finish(), (error) => error === failure);
      assert.deepEqual(diagnostics.map(({ code, id }) => ({ code, id })), [{ code: "STREAM_ERROR", id: "no-args" }]);
    }
  }
  for (const snapshots of ["live", "immutable"]) {
    const completed = [];
    await assert.rejects(async () => {
      for await (const update of readStructured([start(0, "no-args")], { integration: cohere, limits: { snapshots } })) {
        if (update.type === "complete") completed.push(update);
      }
    }, { code: "INTEGRATION_ERROR", id: "no-args", adapter: "cohere" });
    assert.deepEqual(completed, []);
  }
});

test("Cohere rejects a tool-call-start at an index whose call is still open", () => {
  const pool = createStructuredStreamPool();
  const diagnostics = [];
  const stream = cohere(pool, { onDiagnostic: (event) => diagnostics.push(event) });
  stream.push(start(0, "first"));
  stream.push(delta(0, '{"city":'));
  let failure;
  assert.throws(() => stream.pushAll(start(0, "second")), (error) => {
    failure = error;
    assert.equal(error.code, "INTEGRATION_ERROR");
    assert.equal(error.adapter, "cohere");
    assert.equal(error.eventType, "tool-call-start");
    assert.match(error.message, /index 0 while tool call first is open/);
    return true;
  });
  assert.equal(pool.size, 0);
  assert.throws(() => stream.push(delta(0, '"Paris"}')), (error) => error === failure);
  assert.throws(() => stream.finish(), (error) => error === failure);
  assert.deepEqual(diagnostics.map(({ code }) => code), ["STREAM_ERROR"]);
});

test("Cohere diagnoses a tool-call-end with no started call at its index", () => {
  const diagnostics = [];
  const stream = cohere(undefined, { onDiagnostic: (event) => diagnostics.push(event) });
  assert.deepEqual(stream.pushAll(end(0)), []);
  assert.deepEqual(stream.finish(), []);
  assert.deepEqual(
    diagnostics
      .filter(({ code }) => code === "UNMATCHED_TOOL_EVENT")
      .map(({ adapter, eventType }) => ({ adapter, eventType })),
    [{ adapter: "cohere", eventType: "tool-call-end" }],
  );
});
