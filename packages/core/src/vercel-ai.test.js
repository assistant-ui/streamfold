import assert from "node:assert/strict";
import test from "node:test";
import { createStructuredStreamPool, readStructured } from "./index.js";
import { vercelAI } from "./vercel-ai.js";

test("Vercel failed generation endings release pending calls and remain terminal", () => {
  for (const method of ["push", "pushAll"]) {
    for (const type of ["finish-step", "finish"]) {
      const pool = createStructuredStreamPool();
      const diagnostics = [];
      const stream = vercelAI(pool, { onDiagnostic: (value) => diagnostics.push(value) });
      stream[method]({ type: "start-step" });
      for (const [id, delta] of [["complete-json", "{}"], ["partial-json", '{"city":']]) {
        stream[method]({ type: "tool-input-start", id });
        stream[method]({ type: "tool-input-delta", id, delta });
      }
      const event = { type, finishReason: "error", rawFinishReason: "provider_error" };
      let failure;
      assert.throws(() => stream[method](event), (error) => {
        failure = error;
        assert.equal(error.message, "Vercel AI generation failed");
        assert.equal(error.code, "INTEGRATION_ERROR");
        assert.equal(error.adapter, "vercel-ai");
        assert.equal(error.eventType, type);
        assert.equal(error.cause, event);
        return true;
      });
      assert.equal(pool.size, 0);
      assert.throws(() => stream.finish(), (error) => error === failure);
      assert.throws(() => stream[method]({ type: "finish", finishReason: "stop" }), (error) => error === failure);
      assert.deepEqual(diagnostics.map(({ code }) => code), ["STREAM_ERROR"]);
      assert.equal(diagnostics[0].error, failure);
    }
  }
});

test("Vercel reasonless step boundaries defer pending calls without delaying final inputs", () => {
  for (const ending of [{ type: "finish", finishReason: "stop" }, { type: "finish" }, undefined]) {
    const pool = createStructuredStreamPool();
    const stream = vercelAI(pool);
    stream.pushAll({ type: "start-step" });
    stream.pushAll({ type: "tool-input-start", toolCallId: "pending" });
    stream.pushAll({ type: "tool-input-delta", toolCallId: "pending", inputTextDelta: '{"city":"Paris"}' });
    assert.deepEqual(stream.pushAll({ type: "finish-step" }), []);
    assert.equal(pool.size, 1);
    stream.pushAll({ type: "start-step" });
    const available = stream.pushAll({ type: "tool-input-available", toolCallId: "final", input: { location: "Tokyo" } });
    assert.deepEqual(available.map(({ type, id }) => [type, id]), [["start", "final"], ["complete", "final"]]);
    assert.deepEqual(available.at(-1).value, { location: "Tokyo" });
    assert.deepEqual(stream.pushAll({ type: "finish-step" }), []);
    if (ending !== undefined) {
      assert.deepEqual(stream.pushAll(ending).map(({ type, id, value }) => ({ type, id, value })), [
        { type: "complete", id: "pending", value: { city: "Paris" } },
      ]);
    }
    assert.deepEqual(stream.finish().map(({ id, value }) => ({ id, value })), [
      { id: "final", value: { location: "Tokyo" } },
      { id: "pending", value: { city: "Paris" } },
    ]);
    assert.equal(pool.size, 0);
    if (ending !== undefined) assert.deepEqual(stream.pushAll(ending), []);
  }
});

test("Vercel provider and input errors terminate the session and release all calls", () => {
  for (const snapshots of ["live", "immutable"]) {
    for (const method of ["push", "pushAll"]) {
      for (const event of [
        { type: "error", error: new Error("provider failed") },
        { type: "error", error: "provider failed" },
        { type: "error", error: { message: "provider failed" } },
        { type: "error", errorText: "provider failed" },
        { type: "error" },
        { type: "tool-input-error", toolCallId: "a", errorText: "invalid input" },
        { type: "tool-input-error", toolCallId: "a" },
        { type: "tool-call", toolCallId: "a", invalid: true, error: new Error("invalid input"), input: {} },
        { type: "tool-call", toolCallId: "a", invalid: true, input: {} },
      ]) {
        const pool = createStructuredStreamPool({ snapshots });
        const diagnostics = [];
        const stream = vercelAI(pool, { onDiagnostic: (value) => diagnostics.push(value) });
        stream[method]({ type: "start-step" });
        for (const id of ["a", "b"]) {
          stream[method]({ type: "tool-input-start", id });
          stream[method]({ type: "tool-input-delta", id, delta: "{}" });
        }
        let failure;
        assert.throws(() => stream[method](event), (error) => {
          failure = error;
          if (event.error instanceof Error) assert.equal(error, event.error);
          assert.equal(error.code, "INTEGRATION_ERROR");
          assert.equal(error.adapter, "vercel-ai");
          assert.equal(error.eventType, event.type);
          assert.equal(error.id, event.toolCallId);
          assert.equal(error.message, event.errorText ?? event.error?.message ?? event.error ?? "Vercel AI stream failed");
          return true;
        });
        assert.equal(pool.size, 0);
        assert.throws(() => stream[method]({ type: "finish-step" }), (error) => error === failure);
        assert.throws(() => stream.finish(), (error) => error === failure);
        assert.equal(diagnostics.length, 1);
        assert.equal(diagnostics[0].code, "STREAM_ERROR");
        assert.equal(diagnostics[0].error, failure);
        assert.equal(diagnostics[0].id, event.toolCallId);
      }
    }
  }
});

test("Vercel preserves frozen upstream errors while closing managed sources", async () => {
  for (const snapshots of ["live", "immutable"]) {
    const failure = Object.freeze(new Error("provider failed"));
    let closed = false;
    const events = (async function* () {
      try {
        yield { type: "start-step" };
        yield { type: "tool-input-start", id: "a" };
        yield { type: "tool-input-delta", id: "a", delta: "{}" };
        yield { type: "error", error: failure };
        assert.fail("the source must close after a provider error");
      } finally {
        closed = true;
      }
    })();
    const completed = [];
    await assert.rejects(async () => {
      for await (const update of readStructured(events, { integration: vercelAI, limits: { snapshots } })) {
        if (update.type === "complete") completed.push(update);
      }
    }, (error) => error === failure);
    assert.deepEqual(completed, []);
    assert.equal(closed, true);
  }
});

test("Vercel input parsing leaves tool execution outcomes to the application", () => {
  const stream = vercelAI();
  const [start, complete] = stream.pushAll({ type: "tool-call", toolCallId: "a", input: {}, invalid: false });
  assert.equal(start.type, "start");
  assert.equal(complete.type, "complete");
  for (const type of ["tool-error", "tool-output-error", "tool-output-denied"]) {
    assert.deepEqual(stream.pushAll({ type, toolCallId: "a", error: new Error("execution failed"), errorText: "execution failed" }), []);
  }
  assert.deepEqual(stream.finish().map(({ value }) => value), [{}]);
});

test("Vercel abort events release pending calls and remain terminal", () => {
  for (const method of ["push", "pushAll"]) {
    for (const event of [{ type: "abort", reason: "cancelled by user" }, { type: "abort" }]) {
      const pool = createStructuredStreamPool();
      const diagnostics = [];
      const stream = vercelAI(pool, { onDiagnostic: (value) => diagnostics.push(value) });
      stream[method]({ type: "start-step" });
      for (const [id, delta] of [["complete-json", "{}"], ["partial-json", '{"city":']]) {
        stream[method]({ type: "tool-input-start", id });
        stream[method]({ type: "tool-input-delta", id, delta });
      }
      let failure;
      assert.throws(() => stream[method](event), (error) => {
        failure = error;
        assert.equal(error.message, event.reason ?? "Vercel AI stream aborted");
        assert.equal(error.code, "INTEGRATION_ERROR");
        assert.equal(error.adapter, "vercel-ai");
        assert.equal(error.eventType, "abort");
        assert.equal(error.cause, event);
        return true;
      });
      assert.equal(pool.size, 0);
      assert.throws(() => stream.finish(), (error) => error === failure);
      assert.throws(() => stream[method]({ type: "finish-step" }), (error) => error === failure);
      assert.deepEqual(diagnostics.map(({ code }) => code), ["STREAM_ERROR"]);
      assert.equal(diagnostics[0].error, failure);
    }
  }
});

test("Vercel tool inputs without argument text complete as empty objects", () => {
  const summary = (updates) => updates.map(({ type, id, value }) => ({ type, id, value }));
  for (const deltas of [[], [""], [" ", "\n"]]) {
    // Outside SDK steps, tool-input-end completes; the later tool-call is a repeat.
    const pool = createStructuredStreamPool();
    const stream = vercelAI(pool);
    stream.pushAll({ type: "tool-input-start", id: "no-args", toolName: "now" });
    for (const delta of deltas) stream.pushAll({ type: "tool-input-delta", id: "no-args", delta });
    assert.deepEqual(summary(stream.pushAll({ type: "tool-input-end", id: "no-args" })), [
      { type: "complete", id: "no-args", value: {} },
    ]);
    assert.deepEqual(stream.pushAll({ type: "tool-call", toolCallId: "no-args", toolName: "now", input: {} }), []);
    assert.equal(pool.size, 0);

    // Inside SDK steps, a call closed by tool-input-end completes at a finish
    // reason or EOF without a tool-call event, even when the step was truncated.
    for (const ending of [
      { type: "finish-step", finishReason: "tool-calls" },
      { type: "finish-step", finishReason: "length" },
      { type: "finish-step", finishReason: "content-filter" },
      { type: "finish", finishReason: "tool-calls" },
      undefined,
    ]) {
      const pool = createStructuredStreamPool();
      const stream = vercelAI(pool);
      stream.pushAll({ type: "start-step" });
      stream.pushAll({ type: "tool-input-start", id: "no-args", toolName: "now" });
      for (const delta of deltas) stream.pushAll({ type: "tool-input-delta", id: "no-args", delta });
      assert.deepEqual(stream.pushAll({ type: "tool-input-end", id: "no-args" }), []);
      const completed = ending === undefined ? stream.finish() : stream.pushAll(ending);
      assert.deepEqual(completed.map(({ id, text, value }) => ({ id, text, value })), [{ id: "no-args", text: "{}", value: {} }]);
      assert.equal(pool.size, 0);
    }
  }
});

test("Vercel fails closed when a step or stream ends before an empty tool input closes", async () => {
  const endings = [
    ...["stop", "tool-calls", "length", "content-filter", "interrupted", "other"].flatMap((finishReason) => [
      [{ type: "finish-step", finishReason }],
      [{ type: "finish", finishReason }],
    ]),
    // UI streams omit the step reason and have no tool-input-end; finish or EOF decides.
    [{ type: "finish-step" }, { type: "finish" }],
    [{ type: "finish-step" }],
    [],
  ];
  for (const method of ["push", "pushAll"]) {
    for (const deltas of [[], [""], [" ", "\n"]]) {
      for (const ending of endings) {
        const diagnostics = [];
        const pool = createStructuredStreamPool();
        const stream = vercelAI(pool, { onDiagnostic: (event) => diagnostics.push(event) });
        stream[method]({ type: "start-step" });
        stream[method]({ type: "tool-input-start", id: "other", toolName: "weather" });
        stream[method]({ type: "tool-input-delta", id: "other", delta: '{"city":"Paris"}' });
        stream[method]({ type: "tool-input-start", id: "no-args", toolName: "now" });
        for (const delta of deltas) stream[method]({ type: "tool-input-delta", id: "no-args", delta });
        const closing = ending.find((event) => event.type === "finish" || event.finishReason !== undefined);
        for (const event of ending.filter((event) => event !== closing)) assert.deepEqual(stream.pushAll(event), []);
        let failure;
        assert.throws(() => (closing === undefined ? stream.finish() : stream[method](closing)), (error) => {
          failure = error;
          assert.equal(error.code, "INTEGRATION_ERROR");
          assert.equal(error.id, "no-args");
          assert.equal(error.adapter, "vercel-ai");
          if (closing !== undefined) {
            assert.equal(error.cause, closing);
            const reason = closing.finishReason === undefined ? "" : ` \\(${closing.finishReason}\\)`;
            assert.match(error.message, new RegExp(`${closing.type}${reason} arrived before tool call no-args`));
          } else {
            assert.match(error.message, /stream ended before tool call no-args/);
          }
          return true;
        });
        assert.equal(pool.size, 0);
        assert.throws(() => stream.finish(), (error) => error === failure);
        assert.deepEqual(diagnostics.map(({ code, id }) => ({ code, id })), [{ code: "STREAM_ERROR", id: "no-args" }]);
      }
    }
  }
  for (const snapshots of ["live", "immutable"]) {
    for (const ending of [[], [{ type: "finish-step", finishReason: "length" }]]) {
      const completed = [];
      await assert.rejects(async () => {
        for await (const update of readStructured(
          [{ type: "start-step" }, { type: "tool-input-start", id: "no-args", toolName: "now" }, ...ending],
          { integration: vercelAI, limits: { snapshots } },
        )) {
          if (update.type === "complete") completed.push(update);
        }
      }, { code: "INTEGRATION_ERROR", id: "no-args", adapter: "vercel-ai" });
      assert.deepEqual(completed, []);
    }
  }
});

test("Vercel truncated steps still complete argument text that is already complete JSON", () => {
  for (const finishReason of ["length", "content-filter"]) {
    for (const [text, expected] of [
      ['{"city":"Paris"}', { value: { city: "Paris" } }],
      ['{"city":"Pa', { code: "INCOMPLETE_JSON" }],
    ]) {
      const pool = createStructuredStreamPool();
      const stream = vercelAI(pool);
      stream.pushAll({ type: "start-step" });
      stream.pushAll({ type: "tool-input-start", id: "weather", toolName: "weather" });
      stream.pushAll({ type: "tool-input-delta", id: "weather", delta: text });
      const ending = { type: "finish-step", finishReason };
      if (expected.code === undefined) {
        assert.deepEqual(
          stream.pushAll(ending).map(({ id, value }) => ({ id, value })),
          [{ id: "weather", value: expected.value }],
        );
      } else {
        assert.throws(() => stream.pushAll(ending), { code: expected.code, id: "weather", adapter: "vercel-ai" });
      }
      assert.equal(pool.size, 0);
    }
  }
});

// A provider that reuses call IDs across steps, or a retry of a completed call,
// sends only the final input in the next step.
const reusedIdEvents = (format, streamed) => {
  const ui = format === "ui";
  const key = ui ? "toolCallId" : "id";
  const final = (input) => ({ type: ui ? "tool-input-available" : "tool-call", toolCallId: "call_0", toolName: "weather", input });
  const finishStep = { type: "finish-step", ...(ui ? {} : { finishReason: "tool-calls" }) };
  return [
    { type: "start" },
    { type: "start-step" },
    ...(streamed ? [
      { type: "tool-input-start", [key]: "call_0", toolName: "weather" },
      { type: "tool-input-delta", [key]: "call_0", [ui ? "inputTextDelta" : "delta"]: '{"city":"Paris"}' },
      ...(ui ? [] : [{ type: "tool-input-end", id: "call_0" }]),
    ] : []),
    final({ city: "Paris" }),
    final({ city: "Paris" }),
    finishStep,
    { type: "start-step" },
    final({ city: "Rome" }),
    final({ city: "Rome" }),
    finishStep,
    { type: "finish", finishReason: "tool-calls" },
  ];
};

test("Vercel completes a later step's call that reuses a completed call's ID without a start", async () => {
  for (const format of ["full", "ui"]) {
    for (const streamed of [true, false]) {
      for (const snapshots of ["live", "immutable"]) {
        const label = `${format}, ${streamed ? "streamed" : "completion-only"} first call, ${snapshots}`;
        const diagnostics = [];
        const updates = [];
        for await (const update of readStructured(reusedIdEvents(format, streamed), {
          integration: vercelAI,
          limits: { snapshots },
          onDiagnostic: (value) => diagnostics.push(value.code),
        })) {
          updates.push([update.type, update.id, update.type === "complete" ? update.value : undefined]);
        }
        // Each step's repeated completion is still a duplicate.
        assert.deepEqual(updates.filter(([type]) => type !== "update"), [
          ["start", "call_0", undefined],
          ["complete", "call_0", { city: "Paris" }],
          ["start", "call_0", undefined],
          ["complete", "call_0", { city: "Rome" }],
        ], label);
        assert.deepEqual(diagnostics, [], label);
      }
    }
  }
});

test("Vercel keeps a reused ID's call closed when it is cancelled in its own step", () => {
  const pool = createStructuredStreamPool();
  const stream = vercelAI(pool);
  const push = (event) => stream.pushAll(event).map(({ type, id }) => `${type}:${id}`);
  const final = (city) => ({ type: "tool-call", toolCallId: "a", toolName: "weather", input: { city } });

  push({ type: "start-step" });
  assert.deepEqual(push(final("Paris")), ["start:a", "complete:a"]);
  push({ type: "finish-step", finishReason: "tool-calls" });
  push({ type: "start-step" });
  assert.deepEqual(push({ type: "tool-input-start", id: "a", toolName: "weather" }), ["start:a"]);
  push({ type: "tool-input-delta", id: "a", delta: '{"city":' });
  assert.equal(pool.abort("a"), true);
  push({ type: "tool-input-end", id: "a" });
  assert.deepEqual(push(final("Rome")), []);
  push({ type: "finish-step", finishReason: "tool-calls" });
  // The next step forgets the cancelled call, so a completion-only retry runs.
  push({ type: "start-step" });
  assert.deepEqual(push(final("Oslo")), ["start:a", "complete:a"]);
  assert.deepEqual(stream.finish().map(({ value }) => value), [{ city: "Paris" }, { city: "Oslo" }]);
  assert.equal(pool.size, 0);
});

test("Vercel final inputs stay authoritative after empty argument text", () => {
  const stream = vercelAI();
  stream.pushAll({ type: "start-step" });
  stream.pushAll({ type: "tool-input-start", id: "weather", toolName: "weather" });
  stream.pushAll({ type: "tool-input-end", id: "weather" });
  const [completed] = stream.pushAll({ type: "tool-call", toolCallId: "weather", toolName: "weather", input: { units: "celsius" } });
  assert.deepEqual(completed.value, { units: "celsius" });
  stream.pushAll({ type: "finish-step", finishReason: "tool-calls" });
  assert.deepEqual(stream.finish().map(({ value }) => value), [{ units: "celsius" }]);

  const partial = vercelAI();
  partial.pushAll({ type: "tool-input-start", id: "partial" });
  partial.pushAll({ type: "tool-input-delta", id: "partial", delta: " " });
  partial.pushAll({ type: "tool-input-delta", id: "partial", delta: '{"city":' });
  assert.throws(() => partial.pushAll({ type: "tool-input-end", id: "partial" }), { code: "INCOMPLETE_JSON" });
});

// ai marks OpenAI custom (free-form) tool input with `inputEncoding: "text"`:
// raw text deltas and a final string input, so there is no JSON to read.
const patch = "*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch";
const textEncodedEvents = (format, { inStep, closed = true, final = "valid" }) => {
  const ui = format === "ui";
  const key = ui ? "toolCallId" : "id";
  const delta = (id, text) => ({ type: "tool-input-delta", [key]: id, [ui ? "inputTextDelta" : "delta"]: text });
  const call = (id, toolName, text, input) => [
    { type: "tool-input-start", [key]: id, toolName, ...(toolName === "apply_patch" ? { inputEncoding: "text" } : {}) },
    delta(id, text.slice(0, 9)),
    delta(id, text.slice(9)),
    ...(!closed && toolName === "apply_patch" ? [] : [
      ...(ui ? [] : [{ type: "tool-input-end", id }]),
      final === "invalid" && toolName === "apply_patch"
        ? ui
          ? { type: "tool-input-error", toolCallId: id, toolName, input, errorText: "Invalid input" }
          : { type: "tool-call", toolCallId: id, toolName, input, invalid: true, error: new Error("Invalid input") }
        : { type: ui ? "tool-input-available" : "tool-call", toolCallId: id, toolName, input },
    ]),
  ];
  return [
    ...(inStep ? [{ type: "start-step" }] : []),
    ...call("w1", "weather", '{"city":"Paris"}', { city: "Paris" }),
    ...call("p1", "apply_patch", patch, patch),
    ...call("w2", "weather", '{"city":"Rome"}', { city: "Rome" }),
    ...(inStep ? [{ type: "finish-step", ...(ui ? {} : { finishReason: closed ? "tool-calls" : "length" }) }] : []),
    ...(inStep ? [{ type: "finish", finishReason: closed ? "tool-calls" : "length" }] : []),
  ];
};

test("Vercel skips text-encoded tool inputs and keeps reading JSON calls", async () => {
  for (const format of ["full", "ui"]) {
    for (const inStep of [true, false]) {
      for (const closed of [true, false]) {
        for (const final of ["valid", "invalid"]) {
          for (const snapshots of ["live", "immutable"]) {
            const diagnostics = [];
            const updates = [];
            for await (const update of readStructured(textEncodedEvents(format, { inStep, closed, final }), {
              integration: vercelAI,
              limits: { snapshots },
              onDiagnostic: (value) => diagnostics.push(value),
            })) {
              updates.push([update.type, update.id, update.type === "complete" ? update.value : undefined]);
            }
            const label = `${format} ${inStep ? "in" : "outside"} step, ${closed ? "closed" : "cut off"}, ${final} final input`;
            assert.deepEqual(updates.filter(([, id]) => id === "p1"), [], label);
            assert.deepEqual(updates.filter(([type]) => type === "complete"), [
              ["complete", "w1", { city: "Paris" }],
              ["complete", "w2", { city: "Rome" }],
            ], label);
            assert.ok(updates.some(([type, id]) => type === "update" && id === "w2"), label);
            assert.deepEqual(diagnostics.map(({ code, id, adapter, eventType, message }) => ({ code, id, adapter, eventType, message })), [{
              code: "SKIPPED_TOOL_CALL",
              id: "p1",
              adapter: "vercel-ai",
              eventType: "tool-input-start",
              message: 'Tool input uses inputEncoding "text", not JSON; the call is skipped',
            }], label);
          }
        }
      }
    }
  }
});

test("Vercel skipped text inputs leave nothing for later events or finish to trip on", () => {
  const summary = (updates) => updates.map(({ type, id }) => [type, id]);
  const diagnostics = [];
  const pool = createStructuredStreamPool();
  const stream = vercelAI(pool, { onDiagnostic: (value) => diagnostics.push(value.code) });
  stream.pushAll({ type: "start-step" });
  // No argument text and no tool-input-end: an empty JSON call here would fail the step.
  assert.deepEqual(stream.pushAll({ type: "tool-input-start", id: "p1", toolName: "apply_patch", inputEncoding: "text" }), []);
  assert.equal(pool.size, 0);
  assert.deepEqual(stream.pushAll({ type: "finish-step", finishReason: "length" }), []);
  // Repeated and late events for the skipped call stay ignored, as do its errors.
  for (const event of [
    { type: "tool-input-delta", id: "p1", delta: "*** Begin" },
    { type: "tool-input-end", id: "p1" },
    { type: "tool-call", toolCallId: "p1", toolName: "apply_patch", input: patch },
    { type: "tool-call", toolCallId: "p1", toolName: "apply_patch", input: patch },
    { type: "tool-input-available", toolCallId: "p1", toolName: "apply_patch", input: patch },
    { type: "tool-input-error", toolCallId: "p1", toolName: "apply_patch", input: patch, errorText: "Invalid input" },
  ]) {
    assert.deepEqual(stream.pushAll(event), [], event.type);
  }
  assert.equal(pool.size, 0);
  assert.deepEqual(stream.pushAll({ type: "finish", finishReason: "length" }), []);
  assert.deepEqual(stream.finish(), []);
  // A recognized but skipped call is not "no tool events".
  assert.deepEqual(diagnostics, ["SKIPPED_TOOL_CALL"]);

  // An explicit JSON start reuses a skipped ID; JSON input errors stay terminal.
  const reused = vercelAI();
  reused.pushAll({ type: "tool-input-start", id: "p1", toolName: "apply_patch", inputEncoding: "text" });
  reused.pushAll({ type: "tool-input-start", id: "p1", toolName: "weather", inputEncoding: "json" });
  assert.deepEqual(summary(reused.pushAll({ type: "tool-input-delta", id: "p1", delta: '{"city":"Paris"}' })), [["update", "p1"]]);
  assert.throws(
    () => reused.pushAll({ type: "tool-call", toolCallId: "p1", toolName: "weather", input: {}, invalid: true, error: new Error("Invalid input") }),
    { message: "Invalid input", code: "INTEGRATION_ERROR", id: "p1" },
  );

  // A text-encoded start for an open JSON call is still a duplicate start.
  const duplicate = vercelAI();
  duplicate.pushAll({ type: "tool-input-start", id: "w1", toolName: "weather" });
  assert.throws(
    () => duplicate.pushAll({ type: "tool-input-start", id: "w1", toolName: "apply_patch", inputEncoding: "text" }),
    { code: "DUPLICATE_STREAM", id: "w1" },
  );
});
