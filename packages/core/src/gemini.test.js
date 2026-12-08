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
  // A string "{}" is complete argument text, unlike the empty-object placeholder.
  stream.pushAll(start(3, "legacy-empty", "{}"));
  assert.deepEqual(stream.finish().map(({ id, value }) => ({ id, value })), [
    { id: "empty", value: {} },
    { id: "object", value: { city: "Paris" } },
    { id: "legacy", value: { city: "Tokyo" } },
    { id: "legacy-empty", value: {} },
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
    { event_type: "interaction.completed", interaction: { id: "idle", status: "idle" } },
    { event_type: "interaction.completed", interaction: { id: "legacy", status: null } },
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

const created = (id) => ({ event_type: "interaction.created", interaction: { id, status: "in_progress" } });
const completed = (id, status, extra = {}) => ({
  event_type: "interaction.completed", interaction: { id, status, ...extra },
});

test("Gemini keeps a function call open across a continuation hop and resumes it by id", () => {
  for (const status of ["requires_continuation", "in_progress"]) {
    for (const createdEvents of [true, false]) {
      for (const snapshots of ["live", "immutable"]) {
        const pool = createStructuredStreamPool({ snapshots });
        const diagnostics = [];
        const stream = gemini(pool, { onDiagnostic: (event) => diagnostics.push(event) });
        if (createdEvents) stream.pushAll(created("hop-1"));
        stream.pushAll(start(0, "write"));
        stream.pushAll(delta(0, '{"path":"a.txt","body":"first half '));
        assert.deepEqual(stream.pushAll(completed("hop-1", status, { continuation_token: "token-1" })), []);
        assert.equal(pool.size, 1);
        if (createdEvents) assert.deepEqual(stream.pushAll(created("hop-2")), []);
        assert.deepEqual(stream.pushAll(start(0, "write")), []);
        assert.deepEqual(stream.pushAll(delta(0, 'second half"}')).map(({ type, partialValue }) => ({ type, partialValue })), [
          { type: "update", partialValue: { path: "a.txt", body: "first half second half" } },
        ]);
        stream.pushAll({ event_type: "step.stop", index: 0 });
        assert.deepEqual(stream.pushAll(completed("hop-2", "requires_action")).map(({ type, id, value }) => ({ type, id, value })), [
          { type: "complete", id: "write", value: { path: "a.txt", body: "first half second half" } },
        ]);
        assert.equal(pool.size, 0);
        assert.equal(stream.finish().length, 1);
        assert.deepEqual(diagnostics, []);
      }
    }
  }
});

test("Gemini routes step indices within one hop, so restarted indices can't mix calls", () => {
  const pool = createStructuredStreamPool();
  const stream = gemini(pool);
  stream.pushAll(created("hop-1"));
  stream.pushAll(start(0, "read"));
  stream.pushAll(delta(0, '{"path":"a.txt"}'));
  stream.pushAll({ event_type: "step.stop", index: 0 });
  stream.pushAll(start(1, "write"));
  stream.pushAll(delta(1, '{"path":"b.txt","body":"x'));
  stream.pushAll(completed("hop-1", "requires_continuation", { continuation_token: "token-1" }));
  stream.pushAll(created("hop-2"));
  // Index 0 now belongs to a new call, and the cut-off call resumes at index 1.
  assert.deepEqual(stream.pushAll(start(0, "list")).map(({ type, id }) => ({ type, id })), [
    { type: "start", id: "list" },
  ]);
  stream.pushAll(delta(0, '{"dir":"."}'));
  stream.pushAll({ event_type: "step.stop", index: 0 });
  stream.pushAll(start(1, "write"));
  stream.pushAll(delta(1, 'y"}'));
  stream.pushAll({ event_type: "step.stop", index: 1 });
  assert.deepEqual(stream.pushAll(completed("hop-2", "requires_action")).map(({ id, value }) => ({ id, value })), [
    { id: "read", value: { path: "a.txt" } },
    { id: "write", value: { path: "b.txt", body: "xy" } },
    { id: "list", value: { dir: "." } },
  ]);
  assert.equal(pool.size, 0);
});

test("Gemini doesn't route a later hop's deltas by an index from an earlier hop", () => {
  const pool = createStructuredStreamPool();
  const diagnostics = [];
  const stream = gemini(pool, { onDiagnostic: (event) => diagnostics.push(event) });
  stream.pushAll(created("hop-1"));
  stream.pushAll(start(0, "write"));
  stream.pushAll(delta(0, '{"body":"'));
  stream.pushAll(completed("hop-1", "requires_continuation", { continuation_token: "token-1" }));
  stream.pushAll(created("hop-2"));
  assert.deepEqual(stream.pushAll(delta(0, 'tail"}')), []);
  assert.deepEqual(stream.pushAll({ event_type: "step.stop", index: 0 }), []);
  assert.deepEqual(diagnostics.map(({ code }) => code), ["UNMATCHED_TOOL_EVENT"]);
  assert.throws(() => stream.pushAll(completed("hop-2", "requires_action")), (error) => {
    assert.equal(error.code, "INTEGRATION_ERROR");
    assert.equal(error.id, "write");
    assert.equal(error.adapter, "gemini");
    assert.match(error.message, /function call write was cut off when its hop ended/);
    return true;
  });
  assert.equal(pool.size, 0);
});

test("Gemini doesn't treat a call cancelled during its hop as cut off", () => {
  const pool = createStructuredStreamPool();
  const stream = gemini(pool);
  stream.pushAll(created("hop-1"));
  stream.pushAll(start(0, "write"));
  stream.pushAll(delta(0, '{"body":"'));
  assert.equal(pool.abort("write"), true);
  assert.deepEqual(stream.pushAll(completed("hop-1", "requires_continuation", { continuation_token: "token-1" })), []);
  assert.deepEqual(stream.pushAll(created("hop-2")), []);
  assert.deepEqual(stream.pushAll(completed("hop-2", "completed")), []);
  assert.deepEqual(stream.finish(), []);
  assert.equal(pool.size, 0);
});

test("Gemini fails closed on cut-off calls that no later hop resumes", () => {
  for (const [name, events, eventType] of [
    ["a new id at the same index", [start(0, "rewrite"), delta(0, '{"body":"all"}'), { event_type: "step.stop", index: 0 }, completed("hop-2", "completed")], "interaction.completed"],
    ["no step.start before completion", [completed("hop-2", "requires_action")], "interaction.completed"],
    ["EOF without a completion", [], undefined],
  ]) {
    for (const initial of [{}, undefined]) {
      const pool = createStructuredStreamPool();
      const stream = gemini(pool);
      stream.pushAll(created("hop-1"));
      stream.pushAll(start(0, "write", initial));
      stream.pushAll(delta(0, '{"body":"part'));
      // A reconnect starts a new hop without an intermediate completion.
      stream.pushAll(created("hop-2"));
      assert.throws(() => {
        for (const event of events) stream.pushAll(event);
        stream.finish();
      }, (error) => {
        assert.equal(error.code, "INTEGRATION_ERROR", name);
        assert.equal(error.id, "write");
        assert.equal(error.eventType, eventType);
        assert.match(error.message, /no later hop resumed it with a step\.start for the same id/);
        return true;
      });
      assert.equal(pool.size, 0);
    }
  }
});

test("Gemini rejects a resumed step.start that carries argument text", () => {
  for (const args of ['{"body":"part', { body: "part" }, "{}"]) {
    const pool = createStructuredStreamPool();
    const stream = gemini(pool);
    stream.pushAll(start(0, "write"));
    stream.pushAll(delta(0, '{"body":"part'));
    stream.pushAll(completed("hop-1", "requires_continuation", { continuation_token: "token-1" }));
    assert.throws(() => stream.pushAll(start(0, "write", args)), (error) => {
      assert.equal(error.code, "INTEGRATION_ERROR");
      assert.equal(error.id, "write");
      assert.equal(error.eventType, "step.start");
      assert.match(error.message, /resumed function call write with initial arguments/);
      return true;
    });
    assert.equal(pool.size, 0);
  }
  for (const args of [{}, undefined, null, ""]) {
    const stream = gemini();
    stream.pushAll(start(0, "write"));
    stream.pushAll(delta(0, '{"body":"part'));
    stream.pushAll(completed("hop-1", "requires_continuation", { continuation_token: "token-1" }));
    stream.pushAll({ event_type: "step.start", index: 0, step: { type: "function_call", id: "write", name: "write", arguments: args } });
    stream.pushAll(delta(0, '"}'));
    assert.deepEqual(stream.pushAll(completed("hop-2", "requires_action")).map(({ value }) => value), [{ body: "part" }]);
  }
});

test("Gemini rejects a second step.start for a call that stopped before its hop ended", () => {
  const pool = createStructuredStreamPool();
  const stream = gemini(pool);
  stream.pushAll(start(0, "write"));
  stream.pushAll(delta(0, '{"body":"done"}'));
  stream.pushAll({ event_type: "step.stop", index: 0 });
  stream.pushAll(completed("hop-1", "requires_continuation", { continuation_token: "token-1" }));
  assert.throws(() => stream.pushAll(start(0, "write")), { code: "DUPLICATE_STREAM", id: "write" });
  assert.equal(pool.size, 0);
});

test("Gemini fails at EOF when the last hop ended with a continuation status", () => {
  for (const status of ["requires_continuation", "in_progress"]) {
    for (const pending of [false, true]) {
      const pool = createStructuredStreamPool();
      const stream = gemini(pool);
      if (pending) {
        stream.pushAll(start(0, "write"));
        stream.pushAll(delta(0, '{"body":"done"}'));
        stream.pushAll({ event_type: "step.stop", index: 0 });
      }
      const interaction = { id: "hop-1", status, continuation_token: "token-1" };
      stream.pushAll({ event_type: "interaction.completed", interaction });
      assert.throws(() => stream.finish(), (error) => {
        assert.equal(error.code, "INTEGRATION_ERROR");
        assert.equal(error.adapter, "gemini");
        assert.equal(error.cause, interaction);
        assert.equal(error.cause.continuation_token, "token-1");
        assert.equal(
          error.message,
          `Gemini stream ended after a hop with status ${status}, before the interaction finished; keep the SDK's \`automatic_continuation\` enabled, or pass every hop's events to the same integration.`,
        );
        return true;
      });
      assert.equal(pool.size, 0);
    }
  }
});

test("Gemini fails closed on interaction.completed statuses it can't classify", () => {
  for (const status of ["queued", "paused", 3]) {
    for (const eventType of ["interaction.completed", "interaction.complete"]) {
      const pool = createStructuredStreamPool();
      const stream = gemini(pool);
      stream.pushAll(start(0, "weather"));
      stream.pushAll(delta(0, '{"city":"Paris"}'));
      const interaction = { id: "interaction", status };
      assert.throws(() => stream.pushAll({ event_type: eventType, interaction }), (error) => {
        assert.equal(error.code, "INTEGRATION_ERROR");
        assert.equal(error.eventType, eventType);
        assert.equal(error.cause, interaction);
        assert.match(error.message, new RegExp(`^Gemini interaction completed with status ${status}, which is neither finished`));
        return true;
      });
      assert.equal(pool.size, 0);
    }
  }
  const stream = gemini();
  stream.pushAll(start(0, "weather"));
  stream.pushAll(delta(0, '{"city":"Paris"}'));
  assert.deepEqual(stream.pushAll({
    event_type: "interaction.status_update", interaction_id: "interaction", status: "paused",
  }), []);
  assert.deepEqual(stream.finish().map(({ value }) => value), [{ city: "Paris" }]);
});
