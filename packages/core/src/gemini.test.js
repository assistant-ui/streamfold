import assert from "node:assert/strict";
import test from "node:test";
import { createStructuredStreamPool } from "./index.js";
import { gemini } from "./gemini.js";

const start = (index, id, args = {}) => ({
  event_type: "step.start", index,
  step: { type: "function_call", id, name: "weather", arguments: args },
});
const delta = (index, args) => ({
  event_type: "step.delta", index,
  delta: { type: "arguments_delta", arguments: args },
});

test("Gemini streams interleaved arguments without parsing the empty placeholder", () => {
  for (const snapshots of ["live", "immutable"]) {
    const stream = gemini(createStructuredStreamPool({ snapshots }));
    assert.equal(stream.pushAll(start(0, "paris"))[0].partialValue, undefined);
    stream.pushAll(start(1, "tokyo"));
    const partial = stream.pushAll(delta(0, '{"city":"Pa'))[0];
    assert.deepEqual(partial.partialValue, { city: "Pa" });
    stream.pushAll(delta(1, '{"city":"Tokyo"}'));
    stream.pushAll(delta(0, 'ris"}'));
    if (snapshots === "immutable") assert.deepEqual(partial.partialValue, { city: "Pa" });
    const completed = stream.pushAll({ event_type: "interaction.completed" });
    assert.deepEqual(completed.map(({ id, type, value }) => ({ id, type, value })), [
      { id: "paris", type: "complete", value: { city: "Paris" } },
      { id: "tokyo", type: "complete", value: { city: "Tokyo" } },
    ]);
    assert.deepEqual(stream.pushAll({ event_type: "interaction.completed" }), []);
    assert.equal(stream.finish().length, 2);
  }
});

test("Gemini preserves complete initial arguments and legacy deltas at EOF", () => {
  const stream = gemini();
  stream.pushAll(start(0, "empty"));
  stream.pushAll(delta(0, ""));
  stream.pushAll({ event_type: "step.stop", index: 0 });
  stream.pushAll(start(1, "object", { city: "Paris" }));
  stream.pushAll(start(2, "legacy", '{"city":'));
  stream.pushAll({
    event_type: "step.delta", index: 2,
    delta: { type: "arguments", partial_arguments: '"Tokyo"}' },
  });
  assert.deepEqual(stream.finish().map(({ id, value }) => ({ id, value })), [
    { id: "empty", value: {} },
    { id: "object", value: { city: "Paris" } },
    { id: "legacy", value: { city: "Tokyo" } },
  ]);
});

test("Gemini fails closed when the stream ends before step.stop without argument text", () => {
  for (const method of ["push", "pushAll"]) {
    for (const deltas of [[], [""]]) {
      const diagnostics = [];
      const pool = createStructuredStreamPool();
      const stream = gemini(pool, { onDiagnostic: (event) => diagnostics.push(event) });
      stream[method](start(0, "other"));
      stream[method](delta(0, '{"city":"Paris"}'));
      stream[method](start(1, "weather"));
      for (const text of deltas) stream[method](delta(1, text));
      stream[method]({ event_type: "step.stop", index: 0 });
      let failure;
      assert.throws(() => stream.finish(), (error) => {
        failure = error;
        assert.equal(error.code, "INTEGRATION_ERROR");
        assert.equal(error.id, "weather");
        assert.equal(error.adapter, "gemini");
        assert.match(error.message, /ended before step\.stop for function call weather/);
        return true;
      });
      assert.equal(pool.size, 0);
      assert.throws(() => stream.finish(), (error) => error === failure);
      assert.deepEqual(
        diagnostics.map(({ code, id }) => ({ code, id })),
        [{ code: "STREAM_ERROR", id: "weather" }],
      );
    }
  }
});

test("Gemini completes empty arguments closed by step.stop or interaction completion", () => {
  for (const closing of [
    [{ event_type: "step.stop", index: 0 }],
    [{ event_type: "interaction.completed" }],
    [{ event_type: "step.stop", index: 0 }, { event_type: "interaction.completed" }],
  ]) {
    const pool = createStructuredStreamPool();
    const stream = gemini(pool);
    stream.pushAll(start(0, "weather"));
    for (const event of closing) stream.pushAll(event);
    assert.deepEqual(stream.finish().map(({ id, value }) => ({ id, value })), [
      { id: "weather", value: {} },
    ]);
    assert.equal(pool.size, 0);
  }
});

test("Gemini rejects whitespace-only argument text with EMPTY_INPUT", () => {
  for (const method of ["push", "pushAll"]) {
    for (const stepStop of [false, true]) {
      const pool = createStructuredStreamPool();
      const stream = gemini(pool);
      stream[method](start(0, "weather"));
      stream[method](delta(0, " "));
      if (stepStop) stream[method]({ event_type: "step.stop", index: 0 });
      assert.throws(() => stream.finish(), {
        code: "EMPTY_INPUT",
        id: "weather",
        adapter: "gemini",
      });
      assert.equal(pool.size, 0);
    }
  }
});

test("Gemini rejects a step.start without arguments that receives no argument text", () => {
  for (const step of [
    { type: "function_call", id: "weather", name: "weather" },
    { type: "function_call", id: "weather", name: "weather", arguments: null },
    { type: "function_call", id: "weather", name: "weather", arguments: "" },
  ]) {
    for (const closing of [
      [],
      [{ event_type: "step.stop", index: 0 }],
      [{ event_type: "step.stop", index: 0 }, { event_type: "interaction.completed" }],
    ]) {
      const pool = createStructuredStreamPool();
      const stream = gemini(pool);
      stream.pushAll({ event_type: "step.start", index: 0, step });
      assert.throws(() => {
        for (const event of closing) stream.pushAll(event);
        stream.finish();
      }, { code: "EMPTY_INPUT", id: "weather", adapter: "gemini" });
      assert.equal(pool.size, 0);
    }
  }
});

test("Gemini validates streamed arguments and releases all calls on failure", () => {
  for (const [limits, text, code] of [
    [{ maxBytes: 8 }, '{"city":"Paris"}', "MAX_BYTES_EXCEEDED"],
    [{ maxDepth: 1 }, '{"nested":{}}', "MAX_DEPTH_EXCEEDED"],
    [{}, '{"city":', "INCOMPLETE_JSON"],
  ]) {
    const pool = createStructuredStreamPool(limits);
    const stream = gemini(pool);
    stream.pushAll(start(0, "first"));
    stream.pushAll(start(1, "second"));
    assert.throws(() => {
      stream.pushAll(delta(0, text));
      stream.finish();
    }, { code, id: "first", adapter: "gemini" });
    assert.equal(pool.size, 0);
  }
});

for (const eventType of ["interaction.completed", "interaction.status_update"]) {
  test(`unsuccessful Gemini ${eventType} statuses abort pending arguments and remain terminal`, () => {
    for (const status of ["failed", "cancelled", "incomplete", "budget_exceeded"]) {
      for (const method of ["push", "pushAll"]) {
        const pool = createStructuredStreamPool();
        const diagnostics = [];
        const stream = gemini(pool, { onDiagnostic: (event) => diagnostics.push(event) });
        stream[method](start(0, "complete-json"));
        stream[method](delta(0, "{}"));
        stream[method](start(1, "partial-json"));
        stream[method](delta(1, '{"city":'));
        const details = { id: "interaction", status, continuation_token: "resume-token" };
        const event = eventType === "interaction.status_update"
          ? { event_type: eventType, interaction_id: "interaction", status, continuation_token: "resume-token" }
          : { event_type: eventType, interaction: details };
        let failure;
        assert.throws(() => stream[method](event), (error) => {
          failure = error;
          assert.equal(error.message, `Gemini interaction ${status}`);
          assert.equal(error.code, "INTEGRATION_ERROR");
          assert.equal(error.adapter, "gemini");
          assert.equal(error.eventType, eventType);
          assert.equal(error.cause, eventType === "interaction.status_update" ? event : details);
          return true;
        });
        assert.equal(pool.size, 0);
        assert.throws(() => stream.finish(), (error) => error === failure);
        assert.throws(() => stream[method](delta(1, "}")), (error) => error === failure);
        assert.deepEqual(diagnostics.map(({ code }) => code), ["STREAM_ERROR"]);
      }
    }
  });
}

test("Gemini non-failure status updates leave arguments active until completion", () => {
  const pool = createStructuredStreamPool();
  const stream = gemini(pool);
  stream.pushAll(start(0, "weather"));
  stream.pushAll(delta(0, '{"city":"Pa'));
  for (const status of ["queued", "in_progress", "requires_action", "completed"]) {
    assert.deepEqual(stream.pushAll({
      event_type: "interaction.status_update", interaction_id: "interaction", status,
    }), []);
    assert.equal(pool.size, 1);
  }
  stream.pushAll(delta(0, 'ris"}'));
  assert.deepEqual(stream.finish().map(({ value }) => value), [{ city: "Paris" }]);
});

test("Gemini successful completions, tool handoffs, and legacy completion events still finalize", () => {
  for (const event of [
    { event_type: "interaction.completed", interaction: { id: "done", status: "completed" } },
    { event_type: "interaction.completed", interaction: { id: "handoff", status: "requires_action" } },
    { event_type: "interaction.completed" },
    { event_type: "interaction.complete" },
  ]) {
    const stream = gemini();
    stream.pushAll(start(0, "weather"));
    stream.pushAll(delta(0, '{"city":"Paris"}'));
    const updates = stream.pushAll(event);
    assert.deepEqual(updates.map(({ type, value }) => ({ type, value })), [
      { type: "complete", value: { city: "Paris" } },
    ]);
    assert.deepEqual(stream.pushAll(event), []);
    assert.deepEqual(stream.finish().map(({ value }) => value), [{ city: "Paris" }]);
  }
});

test("Gemini error events release pending calls and preserve failure details", () => {
  for (const method of ["push", "pushAll"]) {
    for (const details of [
      { code: "gateway_timeout", message: "Deadline expired" },
      { code: "gateway_timeout" },
      undefined,
    ]) {
      const pool = createStructuredStreamPool();
      const diagnostics = [];
      const stream = gemini(pool, { onDiagnostic: (event) => diagnostics.push(event) });
      stream[method](start(0, "complete-json"));
      stream[method](delta(0, "{}"));
      stream[method](start(1, "partial-json"));
      stream[method](delta(1, '{"city":'));
      let failure;
      assert.throws(() => stream[method]({ event_type: "error", error: details }), (error) => {
        failure = error;
        assert.equal(error.message, details?.message ?? "Gemini stream failed");
        assert.equal(error.code, "INTEGRATION_ERROR");
        assert.equal(error.adapter, "gemini");
        assert.equal(error.eventType, "error");
        assert.equal(error.cause, details);
        return true;
      });
      assert.equal(pool.size, 0);
      assert.throws(() => stream.finish(), (error) => error === failure);
      assert.throws(() => stream[method]({ event_type: "interaction.completed" }), (error) => error === failure);
      assert.deepEqual(diagnostics.map(({ code }) => code), ["STREAM_ERROR"]);
      assert.equal(diagnostics[0].error, failure);
    }
  }
});

test("Gemini rejects a step.start at an index whose function call has not completed", () => {
  for (const events of [
    [delta(0, '{"city":')],
    [delta(0, '{"city":"Paris"}'), { event_type: "step.stop", index: 0 }],
  ]) {
    const pool = createStructuredStreamPool();
    const diagnostics = [];
    const stream = gemini(pool, { onDiagnostic: (event) => diagnostics.push(event) });
    stream.push(start(0, "first"));
    for (const event of events) stream.push(event);
    let failure;
    assert.throws(() => stream.pushAll(start(0, "second")), (error) => {
      failure = error;
      assert.equal(error.code, "INTEGRATION_ERROR");
      assert.equal(error.adapter, "gemini");
      assert.equal(error.eventType, "step.start");
      assert.match(error.message, /index 0 of function call first/);
      return true;
    });
    assert.equal(pool.size, 0);
    assert.throws(() => stream.push({ event_type: "interaction.completed" }), (error) => error === failure);
    assert.throws(() => stream.finish(), (error) => error === failure);
    assert.deepEqual(diagnostics.map(({ code }) => code), ["STREAM_ERROR"]);
  }
});
