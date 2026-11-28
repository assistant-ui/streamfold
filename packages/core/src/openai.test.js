import assert from "node:assert/strict";
import test from "node:test";
import { createStructuredStreamPool, IncrementalJsonScanner, readStructured } from "./index.js";
import { openAI } from "./openai.js";

const start = (id) => ({
  type: "response.output_item.added",
  item: { type: "function_call", id },
});
const delta = (id, text) => ({
  type: "response.function_call_arguments.delta", item_id: id, delta: text,
});
const done = (id, text) => ({
  type: "response.function_call_arguments.done", item_id: id, arguments: text,
});

test("OpenAI completion uses final arguments with missing, partial, or different deltas", () => {
  const text = '{"city":"Paris"}';
  for (const snapshots of ["live", "immutable"]) {
    for (const prefix of [undefined, "", '{"city":"Pa', '{"old":true}', text]) {
      const pool = createStructuredStreamPool({ snapshots });
      const stream = openAI(pool);
      let previous;
      if (prefix !== undefined) {
        stream.pushAll(start("a"));
        previous = stream.pushAll(delta("a", prefix))[0].partialValue;
      }
      const saved = structuredClone(previous);
      const updates = stream.pushAll(done("a", text));
      assert.deepEqual(updates.map(({ type }) => type),
        prefix === undefined ? ["start", "complete"] : ["complete"]);
      const result = updates.at(-1);
      assert.deepEqual(result.value, { city: "Paris" });
      assert.deepEqual(result.partialValue, result.value);
      assert.equal(result.text, text);
      assert.equal(result.bytesSeen, Buffer.byteLength(text));
      assert.equal(result.complete, true);
      assert.deepEqual(previous, saved);
      if (prefix === text) {
        assert.equal(result.partialValue, previous);
        assert.deepEqual(result.changes, []);
      } else if (prefix !== undefined) {
        assert.deepEqual(result.changes, [
          { op: "set", path: [], value: { city: "Paris" } },
          { op: "complete", path: [] },
        ]);
      }
      if (snapshots === "immutable") assert.ok(Object.isFrozen(result.value));
      assert.equal(pool.size, 0);
      assert.deepEqual(stream.finish().map(({ value }) => value), [{ city: "Paris" }]);
    }
  }
});

test("OpenAI ignores duplicate completions while preserving history and explicit ID reuse", () => {
  for (const snapshots of ["live", "immutable"]) {
    for (const method of ["push", "pushAll"]) {
      const stream = openAI(createStructuredStreamPool({ snapshots }));
      stream[method](done("a", "1"));
      assert.deepEqual(stream[method](done("a", "{]")), method === "push" ? undefined : []);
      assert.deepEqual(stream.finish().map(({ value }) => value), [1]);
      stream[method](start("a"));
      stream[method](delta("a", "2"));
      stream[method](done("a", "2"));
      assert.deepEqual(stream[method](done("a", "2")), method === "push" ? undefined : []);
      assert.deepEqual(stream.finish().map(({ value }) => value), [1, 2]);
      assert.deepEqual(stream.finish().map(({ value }) => value), [1, 2]);
    }
  }
});

test("invalid OpenAI final arguments remain terminal and release all active calls", () => {
  for (const snapshots of ["live", "immutable"]) {
    for (const [limits, text, code] of [
      [{}, "{]", "MISMATCHED_CLOSING"],
      [{ maxBytes: 4 }, '"long"', "MAX_BYTES_EXCEEDED"],
      [{ maxDepth: 1 }, "[[]]", "MAX_DEPTH_EXCEEDED"],
    ]) {
      const pool = createStructuredStreamPool({ snapshots, ...limits });
      const stream = openAI(pool);
      stream.pushAll(start("a"));
      stream.pushAll(delta("a", "{}"));
      stream.pushAll(start("b"));
      let failure;
      assert.throws(() => stream.pushAll(done("a", text)), (error) => {
        failure = error;
        assert.equal(error.code, code);
        assert.equal(error.id, "a");
        assert.equal(error.operation, "finish");
        assert.equal(error.adapter, "openai");
        assert.equal(error.eventType, "response.function_call_arguments.done");
        return true;
      });
      assert.equal(pool.size, 0);
      assert.throws(() => stream.finish(), (error) => error === failure);
    }
  }
});

test("managed OpenAI completion emits final arguments once and finalizes reused IDs at EOF", async () => {
  for (const snapshots of ["live", "immutable"]) {
    for (const prefix of [undefined, "", '{"city":"Pa', '{"city":"Paris"}']) {
      const events = [
        ...(prefix === undefined ? [] : [start("a"), delta("a", prefix)]),
        done("a", '{"city":"Paris"}'),
        done("a", '{"city":"Paris"}'),
        start("a"), delta("a", "42"),
      ];
      const values = [];
      for await (const update of readStructured(events, { integration: openAI, limits: { snapshots } }))
        if (update.type === "complete") values.push(update.value);
      assert.deepEqual(values, [{ city: "Paris" }, 42]);
    }
  }
});

test("OpenAI failure events terminate the session and release every pending call", () => {
  for (const snapshots of ["live", "immutable"]) {
    for (const method of ["push", "pushAll"]) {
      for (const [event, message, cause] of [
        [{ type: "error", message: "service failed", code: "server_error" }, "service failed"],
        [{ type: "response.failed", response: { error: { message: "service failed", code: "server_error" } } }, "service failed"],
        [{ type: "response.failed", response: { error: null } }, "OpenAI response failed"],
        ...["max_output_tokens", "max_messages", "content_filter", "unknown_reason", undefined].map((reason) => [
          { type: "response.incomplete", response: { incomplete_details: { reason } } },
          `OpenAI response incomplete${reason ? `: ${reason}` : ""}`,
          { reason },
        ]),
      ]) {
        const pool = createStructuredStreamPool({ snapshots });
        const diagnostics = [];
        const stream = openAI(pool, { onDiagnostic: (value) => diagnostics.push(value) });
        for (const id of ["a", "b"]) {
          stream[method](start(id));
          stream[method](delta(id, "{}"));
        }
        let failure;
        assert.throws(() => stream[method](event), (error) => {
          failure = error;
          assert.equal(error.code, "INTEGRATION_ERROR");
          assert.equal(error.adapter, "openai");
          assert.equal(error.eventType, event.type);
          assert.equal(error.message, message);
          assert.deepEqual(error.cause, cause ?? (event.type === "error" ? event : event.response.error));
          return true;
        });
        assert.equal(pool.size, 0);
        assert.throws(() => stream[method](done("a", "{}")), (error) => error === failure);
        assert.throws(() => stream.finish(), (error) => error === failure);
        assert.deepEqual(diagnostics.map(({ code }) => code), ["STREAM_ERROR"]);
        assert.equal(diagnostics[0].error, failure);
      }
    }
  }
});

test("OpenAI preserves upstream Error identity, including frozen errors", () => {
  for (const failure of [new Error("service failed"), Object.freeze(new Error("service failed"))]) {
    for (const event of [
      { type: "error", error: failure },
      { type: "response.failed", response: { error: failure } },
    ]) {
      const pool = createStructuredStreamPool();
      const stream = openAI(pool);
      stream.push(start("a"));
      assert.throws(() => stream.pushAll(event), (error) => error === failure);
      assert.equal(pool.size, 0);
      assert.throws(() => stream.finish(), (error) => error === failure);
    }
  }
});

test("OpenAI steering lifecycle notifications remain non-fatal", () => {
  const stream = openAI();
  stream.pushAll(done("a", "{}"));
  assert.deepEqual(stream.pushAll({
    type: "response.incomplete", response: { incomplete_details: { reason: "steered" } },
  }), []);
  assert.deepEqual(stream.pushAll({ type: "response.created" }), []);
  assert.deepEqual(stream.pushAll(done("b", "42")).map(({ type }) => type), ["start", "complete"]);
  assert.deepEqual(stream.finish().map(({ value }) => value), [{}, 42]);
});

const mcpItem = (id, fields) => ({
  type: "mcp_call",
  id,
  name: "search_docs",
  server_label: "docs",
  arguments: "",
  status: "in_progress",
  ...fields,
});
const mcpStart = (id) => ({ type: "response.output_item.added", item: mcpItem(id) });
const mcpDelta = (id, text) => ({
  type: "response.mcp_call_arguments.delta", item_id: id, delta: text,
});
const mcpDone = (id, text) => ({
  type: "response.mcp_call_arguments.done", item_id: id, arguments: text,
});
const mcpStatus = (id, status) => ({ type: `response.mcp_call.${status}`, item_id: id });
const mcpItemDone = (id, text, fields) => ({
  type: "response.output_item.done",
  item: mcpItem(id, { arguments: text, status: "completed", ...fields }),
});
const toolFailure = {
  type: "mcp_tool_execution_error",
  content: [{ type: "text", text: "index unavailable" }],
};
const pushEach = (stream, events) => {
  const updates = [];
  for (const event of events) {
    for (const update of stream.pushAll(event)) {
      updates.push({ ...update, preview: structuredClone(update.partialValue) });
    }
  }
  return updates;
};

test("OpenAI MCP calls preview fragmented arguments and complete on arguments.done", () => {
  const text = '{"query":"streamfold","limit":3}';
  for (const snapshots of ["live", "immutable"]) {
    const pool = createStructuredStreamPool({ snapshots });
    const diagnostics = [];
    const stream = openAI(pool, { onDiagnostic: (value) => diagnostics.push(value) });
    const updates = pushEach(stream, [
      mcpStart("m"),
      ...['{"query":"str', "eam", 'fold","limit":', "3}"].map((part) => mcpDelta("m", part)),
      mcpDone("m", text),
    ]);
    assert.deepEqual(updates.map(({ type, id }) => [type, id]), [
      ["start", "m"],
      ["update", "m"], ["update", "m"], ["update", "m"], ["update", "m"],
      ["complete", "m"],
    ]);
    assert.deepEqual(updates.slice(1, 4).map(({ preview }) => preview), [
      { query: "str" }, { query: "stream" }, { query: "streamfold" },
    ]);
    const result = updates.at(-1);
    assert.deepEqual(result.value, { query: "streamfold", limit: 3 });
    assert.equal(result.text, text);
    if (snapshots === "immutable") assert.ok(Object.isFrozen(result.value));
    assert.equal(pool.size, 0);
    for (const event of [
      mcpStatus("m", "in_progress"),
      mcpStatus("m", "completed"),
      mcpItemDone("m", text, { output: "3 results" }),
    ]) assert.deepEqual(stream.pushAll(event), []);
    assert.deepEqual(stream.finish().map(({ id, value }) => [id, value]), [
      ["m", { query: "streamfold", limit: 3 }],
    ]);
    assert.deepEqual(diagnostics, []);
  }
});

test("OpenAI routes interleaved MCP argument deltas by item ID", () => {
  for (const snapshots of ["live", "immutable"]) {
    const pool = createStructuredStreamPool({ snapshots });
    const stream = openAI(pool);
    const updates = pushEach(stream, [
      mcpStart("a"),
      mcpStart("b"),
      mcpDelta("a", '{"query":"Par'),
      mcpDelta("b", '{"query":"Ro'),
      mcpDelta("a", 'is"}'),
      mcpDelta("b", 'me"}'),
      mcpDone("b", '{"query":"Rome"}'),
      mcpDone("a", '{"query":"Paris"}'),
    ]);
    assert.deepEqual(updates.map(({ type, id, preview }) => [type, id, preview]), [
      ["start", "a", undefined],
      ["start", "b", undefined],
      ["update", "a", { query: "Par" }],
      ["update", "b", { query: "Ro" }],
      ["update", "a", { query: "Paris" }],
      ["update", "b", { query: "Rome" }],
      ["complete", "b", { query: "Rome" }],
      ["complete", "a", { query: "Paris" }],
    ]);
    assert.equal(pool.size, 0);
    assert.deepEqual(stream.finish().map(({ id }) => id), ["b", "a"]);
  }
});

test("OpenAI MCP completion uses final arguments over missing, partial, or different deltas", () => {
  const text = '{"query":"final"}';
  for (const snapshots of ["live", "immutable"]) {
    for (const prefix of [undefined, "", '{"query":"dra', '{"query":"draft"}', text]) {
      const pool = createStructuredStreamPool({ snapshots });
      const stream = openAI(pool);
      if (prefix !== undefined) {
        stream.pushAll(mcpStart("m"));
        stream.pushAll(mcpDelta("m", prefix));
      }
      const updates = stream.pushAll(mcpDone("m", text));
      assert.deepEqual(updates.map(({ type }) => type),
        prefix === undefined ? ["start", "complete"] : ["complete"]);
      assert.deepEqual(updates.at(-1).value, { query: "final" });
      assert.equal(updates.at(-1).text, text);
      assert.equal(pool.size, 0);
      // The item snapshot cannot replace arguments that `arguments.done` completed.
      assert.deepEqual(stream.pushAll(mcpItemDone("m", '{"query":"other"}')), []);
      assert.deepEqual(stream.finish().map(({ value }) => value), [{ query: "final" }]);
    }
  }
});

test("a failed remote MCP call keeps its completed arguments and the stream continues", () => {
  for (const snapshots of ["live", "immutable"]) {
    const pool = createStructuredStreamPool({ snapshots });
    const diagnostics = [];
    const stream = openAI(pool, { onDiagnostic: (value) => diagnostics.push(value) });
    const updates = pushEach(stream, [
      mcpStart("m"),
      mcpDelta("m", '{"query":"Paris"}'),
      mcpDone("m", '{"query":"Paris"}'),
      mcpStatus("m", "in_progress"),
      mcpStatus("m", "failed"),
      mcpItemDone("m", '{"query":"Paris"}', { status: "failed", error: toolFailure }),
      start("f"),
      delta("f", '{"city":"Paris"}'),
      done("f", '{"city":"Paris"}'),
    ]);
    assert.deepEqual(updates.map(({ type, id }) => [type, id]), [
      ["start", "m"], ["update", "m"], ["complete", "m"],
      ["start", "f"], ["update", "f"], ["complete", "f"],
    ]);
    assert.equal(pool.size, 0);
    assert.deepEqual(stream.finish().map(({ id, value }) => [id, value]), [
      ["m", { query: "Paris" }],
      ["f", { city: "Paris" }],
    ]);
    assert.deepEqual(diagnostics, []);
  }
});

test("an MCP call that fails before arguments.done completes from its final item", () => {
  for (const snapshots of ["live", "immutable"]) {
    const pool = createStructuredStreamPool({ snapshots });
    const stream = openAI(pool);
    stream.pushAll(mcpStart("m"));
    stream.pushAll(mcpDelta("m", '{"query":"Pa'));
    assert.deepEqual(stream.pushAll(mcpStatus("m", "failed")), []);
    assert.equal(pool.size, 1);
    const updates = stream.pushAll(mcpItemDone("m", '{"query":"Paris"}', {
      status: "failed",
      error: { type: "http_error", code: 503, message: "server unavailable" },
    }));
    assert.deepEqual(updates.map(({ type, id, value }) => [type, id, value]), [
      ["complete", "m", { query: "Paris" }],
    ]);
    assert.equal(pool.size, 0);
    assert.deepEqual(stream.finish().map(({ value }) => value), [{ query: "Paris" }]);
  }
});

test("OpenAI MCP items without argument events complete from response.output_item.done", () => {
  for (const events of [
    [mcpStart("m"), mcpStatus("m", "in_progress"), mcpStatus("m", "completed")],
    [],
  ]) {
    const pool = createStructuredStreamPool();
    const stream = openAI(pool);
    const updates = [...events, mcpItemDone("m", '{"query":"Paris"}')]
      .flatMap((event) => stream.pushAll(event));
    assert.deepEqual(updates.map(({ type }) => type), ["start", "complete"]);
    assert.deepEqual(updates.at(-1).value, { query: "Paris" });
    assert.equal(pool.size, 0);
  }

  const pool = createStructuredStreamPool();
  const stream = openAI(pool);
  stream.pushAll(mcpStart("m"));
  assert.throws(() => stream.pushAll(mcpItemDone("m", "")), (error) => {
    assert.equal(error.code, "EMPTY_INPUT");
    assert.equal(error.id, "m");
    assert.equal(error.eventType, "response.output_item.done");
    return true;
  });
  assert.equal(pool.size, 0);
});

test("incomplete and failed responses abort pending MCP calls without completing them", () => {
  for (const snapshots of ["live", "immutable"]) {
    for (const [event, message] of [
      [{ type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" } } },
        "OpenAI response incomplete: max_output_tokens"],
      [{ type: "response.failed", response: { error: { code: "server_error", message: "service failed" } } },
        "service failed"],
    ]) {
      const pool = createStructuredStreamPool({ snapshots });
      const stream = openAI(pool);
      const updates = pushEach(stream, [
        mcpStart("m"), mcpDelta("m", '{"query":"Pa'), start("f"), delta("f", '{"city":'),
      ]);
      assert.deepEqual(updates.map(({ type }) => type), ["start", "update", "start", "update"]);
      let failure;
      assert.throws(() => stream.pushAll(event), (error) => {
        failure = error;
        assert.equal(error.code, "INTEGRATION_ERROR");
        assert.equal(error.eventType, event.type);
        assert.equal(error.message, message);
        return true;
      });
      assert.equal(pool.size, 0);
      for (const later of [
        mcpDone("m", '{"query":"Paris"}'),
        mcpItemDone("m", '{"query":"Paris"}', { status: "incomplete" }),
      ]) assert.throws(() => stream.pushAll(later), (error) => error === failure);
      assert.throws(() => stream.finish(), (error) => error === failure);
    }
  }
});

test("aborting a read releases a pending MCP call without completing it", async (t) => {
  const dispose = t.mock.method(IncrementalJsonScanner.prototype, "dispose");
  const controller = new AbortController();
  const reason = new Error("stop preview");
  const updates = readStructured([
    mcpStart("m"),
    mcpDelta("m", '{"query":"Pa'),
    mcpDone("m", '{"query":"Paris"}'),
  ], { integration: openAI, signal: controller.signal });
  assert.equal((await updates.next()).value.type, "start");
  assert.deepEqual((await updates.next()).value.partialValue, { query: "Pa" });
  controller.abort(reason);
  assert.equal(dispose.mock.callCount(), 1);
  await assert.rejects(updates.next(), (error) => error === reason);
  assert.equal(dispose.mock.callCount(), 1);
});

test("OpenAI streams function and MCP calls together and ignores MCP tool lists and approvals", () => {
  for (const snapshots of ["live", "immutable"]) {
    const pool = createStructuredStreamPool({ snapshots });
    const diagnostics = [];
    const stream = openAI(pool, { onDiagnostic: (value) => diagnostics.push(value) });
    const tools = [{ name: "search_docs", input_schema: { type: "object" } }];
    const approval = {
      type: "mcp_approval_request",
      id: "approval",
      server_label: "docs",
      name: "delete_doc",
      arguments: '{"id":"doc-1"}',
    };
    const updates = pushEach(stream, [
      { type: "response.created", response: { id: "resp" } },
      { type: "response.output_item.added", item: { type: "mcp_list_tools", id: "list", server_label: "docs", tools: [] } },
      { type: "response.mcp_list_tools.completed", item_id: "list" },
      { type: "response.output_item.done", item: { type: "mcp_list_tools", id: "list", server_label: "docs", tools } },
      start("f"),
      mcpStart("m"),
      delta("f", '{"city":"Pa'),
      mcpDelta("m", '{"query":"we'),
      { type: "response.output_text.delta", item_id: "message", delta: "Checking" },
      delta("f", 'ris"}'),
      mcpDelta("m", 'ather"}'),
      mcpDone("m", '{"query":"weather"}'),
      mcpStatus("m", "in_progress"),
      done("f", '{"city":"Paris"}'),
      mcpStatus("m", "completed"),
      mcpItemDone("m", '{"query":"weather"}', { output: "Sunny" }),
      {
        type: "response.output_item.done",
        item: { type: "function_call", id: "f", call_id: "call-f", name: "weather", arguments: '{"city":"Lyon"}' },
      },
      { type: "response.output_item.added", item: approval },
      { type: "response.output_item.done", item: approval },
      { type: "response.output_item.done", item: null },
      { type: "response.completed", response: { id: "resp" } },
    ]);
    assert.deepEqual(updates.map(({ type, id, preview }) => [type, id, preview]), [
      ["start", "f", undefined],
      ["start", "m", undefined],
      ["update", "f", { city: "Pa" }],
      ["update", "m", { query: "we" }],
      ["update", "f", { city: "Paris" }],
      ["update", "m", { query: "weather" }],
      ["complete", "m", { query: "weather" }],
      ["complete", "f", { city: "Paris" }],
    ]);
    assert.equal(pool.size, 0);
    assert.deepEqual(stream.finish().map(({ id, value }) => [id, value]), [
      ["m", { query: "weather" }],
      ["f", { city: "Paris" }],
    ]);
    assert.deepEqual(diagnostics, []);
  }

  const diagnostics = [];
  const stream = openAI(undefined, { onDiagnostic: (value) => diagnostics.push(value.code) });
  for (const item of [
    { type: "mcp_list_tools", id: "list", server_label: "docs", tools: [] },
    { type: "mcp_approval_request", id: "approval", server_label: "docs", name: "delete_doc", arguments: "{}" },
  ]) {
    assert.deepEqual(stream.pushAll({ type: "response.output_item.added", item }), []);
    assert.deepEqual(stream.pushAll({ type: "response.output_item.done", item }), []);
  }
  assert.deepEqual(stream.finish(), []);
  assert.deepEqual(diagnostics, ["NO_TOOL_EVENTS"]);
});
