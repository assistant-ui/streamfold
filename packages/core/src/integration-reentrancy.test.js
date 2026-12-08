import assert from "node:assert/strict";
import test from "node:test";
import { createStructuredStreamPool, readStructured } from "./index.js";
import { langchain } from "./langchain.js";

// A LangChain message whose first chunk has no known index, so reading it emits
// UNMATCHED_TOOL_EVENT before the real call is read.
const message = (chunks) => ({ content: "", tool_call_chunks: chunks });
const orphanThenCall = message([
  { index: 5, args: "orphan" },
  { index: 0, id: "call_1", args: '{"a":1}' },
]);
const summarize = (updates) => updates.map(({ type, id }) => `${type}:${id}`);

for (const method of ["push", "pushAll"]) {
  test(`pushAll keeps its updates when onDiagnostic calls ${method} on the same stream`, () => {
    let stream;
    let nested;
    stream = langchain(undefined, {
      onDiagnostic(diagnostic) {
        if (diagnostic.code === "UNMATCHED_TOOL_EVENT") nested = stream[method](message([]));
      },
    });
    assert.deepEqual(summarize(stream.pushAll(orphanThenCall)), ["start:call_1", "update:call_1"]);
    if (method === "pushAll") assert.deepEqual(nested, []);
    assert.deepEqual(stream.finish().map(({ id, value }) => [id, value]), [["call_1", { a: 1 }]]);
  });
}

test("diagnostics after a nested push keep the outer event type", () => {
  const diagnostics = [];
  let stream;
  stream = langchain(undefined, {
    onDiagnostic(diagnostic) {
      diagnostics.push(diagnostic.eventType);
      if (diagnostics.length === 1) stream.pushAll({ type: "other" });
    },
  });
  stream.pushAll(message([{ index: 5, args: "x" }, { index: 6, args: "y" }]));
  assert.deepEqual(diagnostics, ["tool_call_chunks", "tool_call_chunks"]);
});

test("a nested push that fails the stream fails the outer pushAll with the same error", () => {
  const pool = createStructuredStreamPool();
  const diagnostics = [];
  let stream;
  let nestedError;
  stream = langchain(pool, {
    onDiagnostic(diagnostic) {
      diagnostics.push(diagnostic.code);
      if (diagnostic.code !== "UNMATCHED_TOOL_EVENT") return;
      try {
        stream.pushAll(message([{ index: 1, id: "bad", args: "]" }]));
      } catch (error) {
        nestedError = error;
      }
    },
  });
  assert.throws(
    () => stream.pushAll(orphanThenCall),
    (error) => error === nestedError,
  );
  assert.equal(nestedError.id, "bad");
  assert.equal(pool.size, 0);
  assert.deepEqual(diagnostics, ["UNMATCHED_TOOL_EVENT", "STREAM_ERROR"]);
  assert.throws(() => stream.pushAll(message([])), (error) => error === nestedError);
});

test("readStructured reads an event whose diagnostic re-enters the stream", async () => {
  let stream;
  const seen = [];
  for await (const update of readStructured([orphanThenCall], {
    integration: (pool, options) =>
      (stream = langchain(pool, {
        onDiagnostic(diagnostic) {
          if (diagnostic.code === "UNMATCHED_TOOL_EVENT") stream.push(message([]));
        },
      })),
  })) {
    seen.push(`${update.type}:${update.id}`);
  }
  assert.deepEqual(seen, ["start:call_1", "update:call_1", "complete:call_1"]);
});
