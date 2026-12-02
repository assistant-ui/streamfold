import assert from "node:assert/strict";
import test from "node:test";
import { createStructuredStreamPool, readStructured } from "./index.js";
import { anthropic } from "./anthropic.js";

// Event order for server-side `fallbacks`, from Anthropic's refusals and
// fallback guide: a declined attempt's partial output stays on the stream, an
// ordinary `content_block_start` of type `fallback` marks the boundary, and the
// fallback model's blocks follow at the next indices. A decline before any
// output opens the stream with the fallback block.
const messageStart = (model) => ({
  type: "message_start",
  message: { id: "msg", type: "message", role: "assistant", content: [], model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } },
});
const start = (index, id, type = "tool_use") => ({
  type: "content_block_start", index,
  content_block: { type, id, name: "shell", input: {}, ...(type === "mcp_tool_use" ? { server_name: "tools" } : {}) },
});
const json = (index, partial_json) => ({
  type: "content_block_delta", index,
  delta: { type: "input_json_delta", partial_json },
});
const stop = (index) => ({ type: "content_block_stop", index });
const text = (index) => ({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
const fallback = (index, from = "primary", to = "fallback-model") => ({
  type: "content_block_start", index,
  content_block: { type: "fallback", from: { model: from }, to: { model: to }, trigger: { type: "refusal", category: "cyber" } },
});
const end = (stop_reason, stop_details = null) => [
  { type: "message_delta", delta: { stop_reason, stop_sequence: null, stop_details }, usage: { output_tokens: 3 } },
  { type: "message_stop" },
];
const refusal = { type: "refusal", category: "cyber", explanation: null, fallback_credit_token: null, fallback_has_prefill_claim: false };

async function read(events) {
  const updates = [];
  const diagnostics = [];
  let error;
  let pool;
  try {
    for await (const update of readStructured(events, {
      integration(ownedPool, options) {
        pool = ownedPool;
        return anthropic(ownedPool, options);
      },
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    })) updates.push(update);
  } catch (caught) {
    error = caught;
  }
  return {
    error,
    diagnostics: diagnostics.map(({ code }) => code),
    started: updates.filter(({ type }) => type === "start").map(({ id }) => id),
    completed: updates.filter(({ type }) => type === "complete").map(({ id, value }) => [id, value]),
    poolSize: pool.size,
  };
}

test("Anthropic completes a stopped call once the next block starts or the message ends", () => {
  for (const [next, expected] of [
    [text(1), [["complete", "first"]]],
    [start(1, "next"), [["complete", "first"], ["start", "next"]]],
    [end("tool_use")[0], [["complete", "first"]]],
  ]) {
    const stream = anthropic();
    stream.pushAll(start(0, "first"));
    stream.pushAll(json(0, '{"cmd":"ls"}'));
    assert.deepEqual(stream.pushAll(stop(0)), []);
    const updates = stream.pushAll(next);
    assert.deepEqual(updates.map(({ type, id }) => [type, id]), expected);
    assert.deepEqual(updates[0].value, { cmd: "ls" });

    // Legacy push returns the last update of the event.
    const legacy = anthropic();
    legacy.push(start(0, "first"));
    legacy.push(json(0, '{"cmd":"ls"}'));
    assert.equal(legacy.push(stop(0)), undefined);
    const last = legacy.push(next);
    assert.equal(last.id, expected.at(-1)[1]);
    legacy.push(stop(1));
    assert.deepEqual(legacy.finish().map(({ id, value }) => [id, value])[0], ["first", { cmd: "ls" }]);
  }
});

test("Anthropic keeps the outcome of a stopped call when the message ends without a refusal", async () => {
  for (const stopReason of ["tool_use", "end_turn", "max_tokens", "pause_turn"]) {
    const ok = await read([messageStart("primary"), start(0, "call"), json(0, '{"cmd":"ls"}'), stop(0), ...end(stopReason)]);
    assert.equal(ok.error, undefined);
    assert.deepEqual(ok.completed, [["call", { cmd: "ls" }]]);

    const cut = await read([messageStart("primary"), start(0, "call"), json(0, '{"cmd":"l'), stop(0), ...end(stopReason)]);
    assert.equal(cut.error.code, "INCOMPLETE_JSON");
    assert.equal(cut.error.eventType, "message_delta");
    assert.deepEqual(cut.completed, []);
    assert.equal(cut.poolSize, 0);
  }
});

test("Anthropic server-side fallbacks drop calls cut off before the fallback block", async () => {
  // The refused model's open call is either closed before the boundary, as the
  // SDK middleware does, or still open when the fallback block starts.
  for (const close of [[stop(1)], []]) {
    for (const cutOff of [[], [json(1, '{"cmd":"rm -')]]) {
      const result = await read([
        messageStart("primary"),
        start(0, "toolu_A"), json(0, '{"cmd":"ls"}'), stop(0),
        start(1, "toolu_B"), ...cutOff, ...close,
        fallback(2), stop(2),
        start(3, "toolu_F"), json(3, '{"cmd":"pwd"}'), stop(3),
        ...end("tool_use"),
      ]);
      assert.equal(result.error, undefined);
      assert.deepEqual(result.started, ["toolu_A", "toolu_B", "toolu_F"]);
      // toolu_A completed when toolu_B started, before the refusal.
      assert.deepEqual(result.completed, [["toolu_A", { cmd: "ls" }], ["toolu_F", { cmd: "pwd" }]]);
      assert.deepEqual(result.diagnostics, []);
      assert.equal(result.poolSize, 0);
    }
  }
});

test("Anthropic drops a stopped call when the fallback block follows it", async () => {
  for (const type of ["tool_use", "server_tool_use", "mcp_tool_use"]) {
    const result = await read([
      messageStart("primary"),
      start(0, "cut", type), json(0, '{"query":"we'), stop(0),
      fallback(1), stop(1),
      text(2), stop(2),
      ...end("end_turn"),
    ]);
    assert.equal(result.error, undefined);
    assert.deepEqual(result.completed, []);
    assert.deepEqual(result.diagnostics, []);
    assert.equal(result.poolSize, 0);
  }
});

test("Anthropic keeps a server tool call whose result arrived before the fallback block", async () => {
  const result = await read([
    messageStart("primary"),
    start(0, "srvtoolu_1", "server_tool_use"), json(0, '{"query":"weather"}'), stop(0),
    { type: "content_block_start", index: 1, content_block: { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [] } },
    stop(1),
    fallback(2), stop(2),
    start(3, "toolu_F"), json(3, '{"cmd":"pwd"}'), stop(3),
    ...end("tool_use"),
  ]);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.completed, [["srvtoolu_1", { query: "weather" }], ["toolu_F", { cmd: "pwd" }]]);
});

test("Anthropic reads a server-side fallback before any output and a chain of fallbacks", async () => {
  const preOutput = await read([
    messageStart("fallback-model"),
    fallback(0), stop(0),
    start(1, "toolu_F"), json(1, '{"cmd":"pwd"}'), stop(1),
    ...end("tool_use"),
  ]);
  assert.equal(preOutput.error, undefined);
  assert.deepEqual(preOutput.completed, [["toolu_F", { cmd: "pwd" }]]);

  const chain = await read([
    messageStart("primary"),
    start(0, "toolu_A"), json(0, '{"cmd":"l'), stop(0),
    fallback(1), stop(1),
    start(2, "toolu_B"), json(2, '{"cmd":'), stop(2),
    fallback(3, "fallback-model", "last-model"), stop(3),
    start(4, "toolu_C"), json(4, '{"cmd":"pwd"}'), stop(4),
    ...end("tool_use"),
  ]);
  assert.equal(chain.error, undefined);
  assert.deepEqual(chain.completed, [["toolu_C", { cmd: "pwd" }]]);
  assert.equal(chain.poolSize, 0);
});

test("Anthropic fails closed on a refusal without a fallback", async () => {
  for (const events of [
    // A plain refusal after the call's block stopped.
    [messageStart("primary"), start(0, "toolu_A"), json(0, '{"cmd":"ls"}'), stop(0), ...end("refusal", refusal)],
    // The whole fallback chain refused.
    [messageStart("primary"), start(0, "toolu_A"), stop(0), fallback(1), stop(1), start(2, "toolu_B"), json(2, '{"cmd":"ls"}'), stop(2), ...end("refusal", refusal)],
    // A refusal before any output.
    [messageStart("primary"), ...end("refusal", { ...refusal, category: null })],
  ]) {
    const result = await read(events);
    assert.equal(result.error.code, "INTEGRATION_ERROR");
    assert.equal(result.error.adapter, "anthropic");
    assert.equal(result.error.eventType, "message_delta");
    assert.equal(result.error.cause, events.at(-2));
    assert.match(result.error.message, /stop_reason "refusal"/);
    assert.deepEqual(result.completed, []);
    assert.deepEqual(result.diagnostics, ["STREAM_ERROR"]);
    assert.equal(result.poolSize, 0);
  }
  const named = await read([messageStart("primary"), ...end("refusal", refusal)]);
  assert.equal(
    named.error.message,
    'Anthropic stopped the message with stop_reason "refusal" (cyber); its output is incomplete, so discard its tool calls. Configure refusal fallbacks to continue on another model.',
  );
});

test("Anthropic does not retract a call completed before a refusal", () => {
  const pool = createStructuredStreamPool();
  const stream = anthropic(pool);
  stream.pushAll(start(0, "toolu_A"));
  stream.pushAll(json(0, '{"cmd":"ls"}'));
  stream.pushAll(stop(0));
  assert.deepEqual(stream.pushAll(text(1)).map(({ type, id }) => [type, id]), [["complete", "toolu_A"]]);
  let failure;
  assert.throws(() => stream.pushAll(end("refusal", refusal)[0]), (error) => {
    failure = error;
    return error.code === "INTEGRATION_ERROR";
  });
  assert.equal(pool.size, 0);
  assert.throws(() => stream.finish(), (error) => error === failure);
});

test("Anthropic completes a stopped call at EOF and still rejects one whose block never stopped", () => {
  const stream = anthropic();
  stream.pushAll(start(0, "stopped"));
  stream.pushAll(json(0, '{"cmd":"ls"}'));
  stream.pushAll(stop(0));
  assert.deepEqual(stream.finish().map(({ id, value }) => [id, value]), [["stopped", { cmd: "ls" }]]);

  const pool = createStructuredStreamPool();
  const open = anthropic(pool);
  open.pushAll(start(0, "stopped"));
  open.pushAll(stop(0));
  open.pushAll(start(1, "open"));
  assert.throws(() => open.finish(), { code: "INTEGRATION_ERROR", id: "open" });
  assert.equal(pool.size, 0);
});
