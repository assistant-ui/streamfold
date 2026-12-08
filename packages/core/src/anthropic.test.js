import assert from "node:assert/strict";
import test from "node:test";
import { createStructuredStreamPool, readStructured } from "./index.js";
import { anthropic } from "./anthropic.js";

const start = (index, id, type = "tool_use", input = {}) => ({
  type: "content_block_start", index,
  content_block: { type, id, name: "weather", input, ...(type === "mcp_tool_use" ? { server_name: "weather-tools" } : {}) },
});
const delta = (index, partial_json) => ({
  type: "content_block_delta", index,
  delta: { type: "input_json_delta", partial_json },
});
const stop = (index) => ({ type: "content_block_stop", index });
const movedOn = { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null } };

test("Anthropic completes empty tool inputs after block stop and fails at EOF without it", () => {
  for (const type of ["tool_use", "server_tool_use", "mcp_tool_use"]) {
    for (const method of ["push", "pushAll"]) {
      for (const blockStop of [false, true]) {
        const pool = createStructuredStreamPool();
        const stream = anthropic(pool);
        stream[method](start(0, "weather", type));
        stream[method](delta(0, ""));
        if (!blockStop) {
          assert.throws(() => stream.finish(), {
            code: "INTEGRATION_ERROR",
            id: "weather",
            adapter: "anthropic",
          });
          assert.equal(pool.size, 0);
          continue;
        }
        assert.deepEqual(stream[method](stop(0)), method === "push" ? undefined : []);
        const result = stream[method](movedOn);
        assert.deepEqual((method === "push" ? result : result[0]).value, {});
        assert.deepEqual(stream.finish().map(({ id, value }) => ({ id, value })), [
          { id: "weather", value: {} },
        ]);
        assert.equal(pool.size, 0);
        assert.equal(stream.finish().length, 1);
      }
    }
  }
});

test("Anthropic keeps empty and streamed inputs separate across tool blocks", () => {
  const stream = anthropic();
  assert.equal(stream.pushAll(start(0, "empty", "mcp_tool_use"))[0].partialValue, undefined);
  stream.pushAll(start(1, "paris"));
  const partial = stream.pushAll(delta(1, '{"city":"Pa'))[0];
  assert.deepEqual(partial.partialValue, { city: "Pa" });
  stream.pushAll(delta(1, 'ris"}'));
  assert.deepEqual(stream.pushAll(stop(1)), []);
  assert.deepEqual(stream.pushAll(stop(0)), []);
  assert.deepEqual(stream.pushAll(stop(0)), []);
  assert.deepEqual(stream.pushAll({
    type: "content_block_start", index: 2,
    content_block: { type: "mcp_tool_result", tool_use_id: "empty", content: "Done", is_error: false },
  }).map(({ type, id, value }) => [type, id, value]), [
    ["complete", "paris", { city: "Paris" }],
    ["complete", "empty", {}],
  ]);
  assert.deepEqual(stream.finish().map(({ id, value }) => ({ id, value })), [
    { id: "paris", value: { city: "Paris" } },
    { id: "empty", value: {} },
  ]);
});

test("Anthropic empty placeholders do not hide invalid arguments or bypass limits", () => {
  for (const [limits, text, code] of [
    [{}, '{"city":', "INCOMPLETE_JSON"],
    [{}, '{"city":invalid}', "INVALID_JSON"],
    [{ maxBytes: 1 }, "", "MAX_BYTES_EXCEEDED"],
  ]) {
    for (const blockStop of [false, true]) {
      const pool = createStructuredStreamPool(limits);
      const stream = anthropic(pool);
      stream.pushAll(start(0, "weather"));
      assert.throws(() => {
        stream.pushAll(delta(0, text));
        if (blockStop) {
          assert.deepEqual(stream.pushAll(stop(0)), []);
          stream.pushAll(movedOn);
        } else stream.finish();
      }, {
        code: blockStop || text !== "" ? code : "INTEGRATION_ERROR",
        id: "weather",
        adapter: "anthropic",
      });
      assert.equal(pool.size, 0);
    }
  }
});

test("Anthropic completes complete argument text at EOF without content_block_stop", async () => {
  for (const method of ["push", "pushAll"]) {
    for (const tail of [[], [{ type: "message_delta", delta: { stop_reason: "tool_use" } }, { type: "message_stop" }]]) {
      const pool = createStructuredStreamPool();
      const stream = anthropic(pool);
      stream[method](start(0, "weather"));
      stream[method](delta(0, '{"city":'));
      stream[method](delta(0, '"SF"}'));
      for (const event of tail) stream[method](event);
      assert.deepEqual(stream.finish().map(({ id, value }) => ({ id, value })), [
        { id: "weather", value: { city: "SF" } },
      ]);
      assert.equal(pool.size, 0);
    }
  }

  const updates = [];
  for await (const update of readStructured(
    [start(0, "weather"), delta(0, '{"city":"SF"}'), { type: "message_stop" }],
    { integration: anthropic },
  )) updates.push(update);
  assert.deepEqual(updates.at(-1).value, { city: "SF" });
});

test("Anthropic rejects whitespace-only argument text with EMPTY_INPUT", () => {
  for (const method of ["push", "pushAll"]) {
    for (const blockStop of [false, true]) {
      const pool = createStructuredStreamPool();
      const stream = anthropic(pool);
      stream[method](start(0, "weather"));
      stream[method](delta(0, " "));
      assert.throws(() => {
        if (blockStop) {
          stream[method](stop(0));
          stream[method](movedOn);
        } else stream.finish();
      }, { code: "EMPTY_INPUT", id: "weather", adapter: "anthropic" });
      assert.equal(pool.size, 0);
    }
  }
});

test("Anthropic error events abort pending calls and preserve the provider failure", () => {
  for (const method of ["push", "pushAll"]) {
    const pool = createStructuredStreamPool();
    const stream = anthropic(pool);
    stream[method](start(0, "empty"));
    stream[method](start(1, "complete-json"));
    stream[method](delta(1, '{"city":"Paris"}'));
    stream[method](start(2, "partial-json"));
    stream[method](delta(2, '{"city":'));
    const details = { type: "overloaded_error", message: "Overloaded" };
    let failure;
    assert.throws(() => stream[method]({ type: "error", error: details }), (error) => {
      failure = error;
      assert.equal(error.message, "Overloaded");
      assert.equal(error.cause, details);
      assert.equal(error.code, "INTEGRATION_ERROR");
      assert.equal(error.adapter, "anthropic");
      assert.equal(error.eventType, "error");
      return true;
    });
    assert.equal(pool.size, 0);
    assert.throws(() => stream.finish(), (error) => error === failure);
    assert.throws(() => stream[method](stop(0)), (error) => error === failure);
  }
});

test("managed Anthropic reads do not complete arguments after a decoded provider error", async () => {
  const completed = [];
  await assert.rejects(async () => {
    for await (const update of readStructured([
      start(0, "empty"),
      start(1, "complete-json"),
      delta(1, '{"city":"Paris"}'),
      { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
    ], { integration: anthropic })) {
      if (update.type === "complete") completed.push(update);
    }
  }, { message: "Overloaded", code: "INTEGRATION_ERROR", adapter: "anthropic" });
  assert.deepEqual(completed, []);
});

test("Anthropic MCP initial inputs retain byte/depth limits and clean up failures", () => {
  for (const [limits, code] of [
    [{ maxBytes: 2 }, "MAX_BYTES_EXCEEDED"],
    [{ maxDepth: 1 }, "MAX_DEPTH_EXCEEDED"],
  ]) {
    for (const blockStop of [false, true]) {
      const pool = createStructuredStreamPool(limits);
      const stream = anthropic(pool);
      stream.push(start(0, "mcp", "mcp_tool_use", { city: { name: "Paris" } }));
      assert.throws(
        () => {
          if (blockStop) {
            assert.equal(stream.push(stop(0)), undefined);
            stream.push(movedOn);
          } else stream.finish();
        },
        { code: blockStop ? code : "INTEGRATION_ERROR", id: "mcp", adapter: "anthropic" },
      );
      assert.equal(pool.size, 0);
    }
  }
});

test("Anthropic legacy push returns the last completion when a held call was cancelled", () => {
  const pool = createStructuredStreamPool();
  const stream = anthropic(pool);
  stream.push(start(0, "paris"));
  stream.push(start(1, "rome"));
  stream.push(delta(0, '{"city":"Paris"}'));
  stream.push(delta(1, '{"city":"Rome"}'));
  stream.push(stop(0));
  stream.push(stop(1));
  assert.equal(pool.abort("rome"), true);
  const update = stream.push(movedOn);
  assert.equal(update?.id, "paris");
  assert.deepEqual(update.value, { city: "Paris" });
  assert.equal(pool.size, 0);
});

test("Anthropic rejects a tool block start at an index whose block is still open", async () => {
  for (const type of ["tool_use", "server_tool_use", "mcp_tool_use"]) {
    for (const [before, after] of [
      [[], [delta(0, '{"city":"Paris"}'), stop(0)]],
      [[delta(0, '{"city":"Paris"}')], [stop(0)]],
    ]) {
      const updates = [];
      const diagnostics = [];
      await assert.rejects(async () => {
        for await (const update of readStructured([start(0, "first", type), ...before, start(0, "second", type), ...after], {
          integration: anthropic,
          onDiagnostic: (event) => diagnostics.push(event.code),
        })) updates.push(update);
      }, (error) => {
        assert.equal(error.code, "INTEGRATION_ERROR");
        assert.equal(error.adapter, "anthropic");
        assert.equal(error.eventType, "content_block_start");
        assert.match(error.message, /content_block_start reused index 0 while tool call first is open; use one integration per response/);
        return true;
      });
      assert.deepEqual(updates.map(({ type, id }) => [type, id]), [
        ["start", "first"], ...before.map(() => ["update", "first"]),
      ]);
      assert.deepEqual(diagnostics, ["STREAM_ERROR"]);
    }
  }

  const pool = createStructuredStreamPool();
  const stream = anthropic(pool);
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

test("Anthropic starts a new tool block at an index whose block already stopped", async () => {
  const updates = [];
  for await (const update of readStructured([
    start(0, "first"), delta(0, '{"city":"Paris"}'), stop(0),
    start(0, "second"), delta(0, '{"city":"Tokyo"}'), stop(0),
  ], { integration: anthropic })) updates.push(update);
  assert.deepEqual(
    updates.filter(({ type }) => type === "complete").map(({ id, value }) => [id, value]),
    [["first", { city: "Paris" }], ["second", { city: "Tokyo" }]],
  );
});
