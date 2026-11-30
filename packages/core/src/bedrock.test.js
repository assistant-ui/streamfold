import assert from "node:assert/strict";
import test from "node:test";
import { createStructuredStreamPool, readStructured } from "./index.js";
import { bedrock } from "./bedrock.js";

const start = (index, id) => ({ contentBlockStart: { contentBlockIndex: index, start: { toolUse: { toolUseId: id, name: "weather" } } } });
const delta = (index, input) => ({ contentBlockDelta: { contentBlockIndex: index, delta: { toolUse: { input } } } });
const stop = (index) => ({ contentBlockStop: { contentBlockIndex: index } });

test("Bedrock correlates interleaved tool blocks and ignores other content", async () => {
  const events = [
    { messageStart: { role: "assistant" } },
    { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "Checking weather" } } },
    stop(0), start(1, "paris"), start(2, "tokyo"),
    delta(1, '{"city":"Pa'), delta(2, '{"city":"Tokyo"}'), delta(1, 'ris"}'),
    stop(2), stop(1), stop(1), { messageStop: { stopReason: "tool_use" } },
    { metadata: { usage: { inputTokens: 10, outputTokens: 20 } } },
  ];
  const updates = [];
  for await (const update of readStructured(events, { integration: bedrock, limits: { snapshots: "immutable" } })) updates.push(update);
  assert.deepEqual(updates.map(({ type, id }) => [type, id]), [
    ["start", "paris"], ["start", "tokyo"], ["update", "paris"], ["update", "tokyo"],
    ["update", "paris"], ["complete", "tokyo"], ["complete", "paris"],
  ]);
  assert.deepEqual(updates[2].partialValue, { city: "Pa" });
  assert.deepEqual(updates.slice(-2).map(({ value }) => value), [{ city: "Tokyo" }, { city: "Paris" }]);
});

test("Bedrock finalizes complete pending inputs at EOF and preserves manual history", () => {
  const stream = bedrock();
  stream.push(start(0, "empty"));
  stream.push(delta(0, "{}"));
  assert.deepEqual(stream.finish().map(({ id, value }) => ({ id, value })), [{ id: "empty", value: {} }]);
  assert.equal(stream.finish().length, 1);
});

test("Bedrock rejects truncation, parser limits, and service errors without retaining active calls", () => {
  for (const [options, input, ending, message] of [
    [{}, '{"city":', stop(0), /complete|incomplete/i],
    [{ maxBytes: 4 }, '{"city":"Paris"}', stop(0), /maxBytes/],
    [{}, '{"city":"Paris"}', { modelStreamErrorException: { message: "model failed" } }, /model failed/],
  ]) {
    const pool = createStructuredStreamPool(options);
    const stream = bedrock(pool);
    stream.push(start(0, "first"));
    stream.push(start(1, "second"));
    assert.throws(() => { stream.push(delta(0, input)); stream.push(ending); }, message);
    assert.equal(pool.size, 0);
    assert.throws(() => stream.finish(), message);
  }
});

test("Bedrock diagnoses uncorrelated deltas and missing block indexes", () => {
  const diagnostics = [];
  const stream = bedrock(undefined, { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) });
  stream.push({ contentBlockStart: { start: { toolUse: { toolUseId: "missing-index" } } } });
  stream.push(delta(8, "{}"));
  assert.deepEqual(stream.finish(), []);
  assert.equal(diagnostics.filter(({ code }) => code === "UNMATCHED_TOOL_EVENT").length, 2);
});

test("Bedrock malformed generation endings release pending calls and remain terminal", () => {
  for (const method of ["push", "pushAll"]) {
    for (const stopReason of ["malformed_model_output", "malformed_tool_use"]) {
      const pool = createStructuredStreamPool();
      const diagnostics = [];
      const stream = bedrock(pool, { onDiagnostic: (event) => diagnostics.push(event) });
      stream[method](start(0, "complete-json"));
      stream[method](delta(0, "{}"));
      stream[method](start(1, "partial-json"));
      stream[method](delta(1, '{"city":'));
      const messageStop = { stopReason, additionalModelResponseFields: { detail: "invalid generation" } };
      let failure;
      assert.throws(() => stream[method]({ messageStop }), (error) => {
        failure = error;
        assert.equal(error.message, `Bedrock generation failed: ${stopReason}`);
        assert.equal(error.code, "INTEGRATION_ERROR");
        assert.equal(error.adapter, "bedrock");
        assert.equal(error.cause, messageStop);
        return true;
      });
      assert.equal(pool.size, 0);
      assert.throws(() => stream.finish(), (error) => error === failure);
      assert.throws(() => stream[method](stop(0)), (error) => error === failure);
      assert.deepEqual(diagnostics.map(({ code }) => code), ["STREAM_ERROR"]);
      assert.equal(diagnostics[0].error, failure);
    }
  }
});

test("Bedrock tool blocks without argument text complete as empty objects at block stop", async () => {
  for (const [name, inputs] of [["no-delta", []], ["empty-delta", [""]], ["missing-input", [undefined]], ["whitespace", [" ", "\n"]]]) {
    const pool = createStructuredStreamPool();
    const stream = bedrock(pool);
    stream.pushAll(start(0, name));
    for (const input of inputs) stream.pushAll(delta(0, input));
    const completed = stream.pushAll(stop(0));
    assert.deepEqual(completed.map(({ id, text, value }) => ({ id, text, value })), [{ id: name, text: "{}", value: {} }]);
    assert.deepEqual(stream.finish().map(({ id, value }) => ({ id, value })), [{ id: name, value: {} }]);
    assert.equal(pool.size, 0);
  }
  const events = [start(0, "no-args"), stop(0), start(1, "weather"), delta(1, '{"city":"Paris"}'), stop(1)];
  const completed = [];
  for await (const update of readStructured(events, { integration: bedrock })) {
    if (update.type === "complete") completed.push([update.id, update.value]);
  }
  assert.deepEqual(completed, [["no-args", {}], ["weather", { city: "Paris" }]]);
});

test("Bedrock fails closed when the stream ends before an empty tool block stops", async () => {
  for (const method of ["push", "pushAll"]) {
    for (const inputs of [[], [""], [undefined], [" ", "\n"]]) {
      const diagnostics = [];
      const pool = createStructuredStreamPool();
      const stream = bedrock(pool, { onDiagnostic: (event) => diagnostics.push(event) });
      stream[method](start(0, "other"));
      stream[method](delta(0, '{"city":"Paris"}'));
      stream[method](start(1, "weather"));
      for (const input of inputs) stream[method](delta(1, input));
      let failure;
      assert.throws(() => stream.finish(), (error) => {
        failure = error;
        assert.equal(error.code, "INTEGRATION_ERROR");
        assert.equal(error.id, "weather");
        assert.equal(error.adapter, "bedrock");
        assert.match(error.message, /ended before contentBlockStop for tool use weather/);
        return true;
      });
      assert.equal(pool.size, 0);
      assert.throws(() => stream.finish(), (error) => error === failure);
      assert.deepEqual(diagnostics.map(({ code, id }) => ({ code, id })), [{ code: "STREAM_ERROR", id: "weather" }]);
    }
  }
  for (const snapshots of ["live", "immutable"]) {
    const completed = [];
    await assert.rejects(async () => {
      for await (const update of readStructured([start(0, "weather"), delta(0, "")], { integration: bedrock, limits: { snapshots } })) {
        if (update.type === "complete") completed.push(update);
      }
    }, { code: "INTEGRATION_ERROR", id: "weather", adapter: "bedrock" });
    assert.deepEqual(completed, []);
  }
});

test("Bedrock still rejects incomplete argument text after whitespace", () => {
  const stream = bedrock();
  stream.push(start(0, "partial"));
  stream.push(delta(0, " "));
  stream.push(delta(0, '{"city":'));
  assert.throws(() => stream.push(stop(0)), { code: "INCOMPLETE_JSON" });
});

test("Bedrock rejects a tool block start at an index whose block is still open", async () => {
  for (const [before, after] of [
    [[], [delta(0, '{"city":"Paris"}'), stop(0)]],
    [[delta(0, '{"city":"Paris"}')], [stop(0)]],
  ]) {
    const updates = [];
    const diagnostics = [];
    await assert.rejects(async () => {
      for await (const update of readStructured([start(0, "first"), ...before, start(0, "second"), ...after], {
        integration: bedrock,
        onDiagnostic: (event) => diagnostics.push(event.code),
      })) updates.push(update);
    }, (error) => {
      assert.equal(error.code, "INTEGRATION_ERROR");
      assert.equal(error.adapter, "bedrock");
      assert.match(error.message, /contentBlockStart reused contentBlockIndex 0 while tool use first is open; use one integration per response/);
      return true;
    });
    assert.deepEqual(updates.map(({ type, id }) => [type, id]), [
      ["start", "first"], ...before.map(() => ["update", "first"]),
    ]);
    assert.deepEqual(diagnostics, ["STREAM_ERROR"]);
  }

  const pool = createStructuredStreamPool();
  const stream = bedrock(pool);
  stream.push(start(0, "first"));
  let failure;
  assert.throws(() => stream.pushAll(start(0, "second")), (error) => {
    failure = error;
    return error.code === "INTEGRATION_ERROR";
  });
  assert.equal(pool.size, 0);
  assert.throws(() => stream.push(delta(0, '{"city":"Paris"}')), (error) => error === failure);
  assert.throws(() => stream.finish(), (error) => error === failure);
});

test("Bedrock starts a new tool block at an index whose block already stopped", async () => {
  const updates = [];
  for await (const update of readStructured([
    start(0, "first"), delta(0, '{"city":"Paris"}'), stop(0),
    start(0, "second"), stop(0),
  ], { integration: bedrock })) updates.push(update);
  assert.deepEqual(
    updates.filter(({ type }) => type === "complete").map(({ id, value }) => [id, value]),
    [["first", { city: "Paris" }], ["second", {}]],
  );
});
