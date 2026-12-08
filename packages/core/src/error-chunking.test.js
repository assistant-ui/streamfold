import assert from "node:assert/strict";
import test from "node:test";
import { createStructuredStream, createStructuredStreamPool } from "./index.js";

// Each input fails at one byte: the first that cannot continue valid JSON, or
// an earlier one that hits a limit. Its code and offset must not depend on how
// the text is split into pushes.
const cases = [
  ["\u0001]", "INVALID_JSON", 0],
  ["\\}", "INVALID_JSON", 0],
  ['6""}', "TRAILING_DATA", 1],
  ['{"a":1x}}', "INVALID_JSON", 6],
  ['{"é":1x}}', "INVALID_JSON", 7],
  ['{"a":tx}]', "INVALID_JSON", 6],
  ["[[]:]]", "INVALID_JSON", 3, { maxDepth: 2 }],
  ["[x,[[[", "INVALID_JSON", 1, { maxDepth: 3 }],
  ["[[[[x", "MAX_DEPTH_EXCEEDED", 3, { maxDepth: 3 }],
  ["1 }", "TRAILING_DATA", 2],
  ["1 ,", "TRAILING_DATA", 2],
  ["1-2 }", "INVALID_JSON", 3],
  ["[] ]", "TRAILING_DATA", 3],
  ['{"x"]', "MISMATCHED_CLOSING", 4],
  ["[1,}", "MISMATCHED_CLOSING", 3],
  ["tru}", "UNEXPECTED_TOKEN", 3],
  ["[1 2]", "INVALID_JSON", 3],
];

const signature = (chunks, limits) => {
  const stream = createStructuredStream(limits);
  try {
    for (const chunk of chunks) stream.push(chunk);
    stream.finish();
    return "accepted";
  } catch (error) {
    return `${error.code} @ ${error.byteOffset}`;
  } finally {
    stream.dispose();
  }
};

const chunkings = function* (text) {
  yield [text];
  yield [...text];
  for (let first = 1; first < text.length; first++) {
    yield [text.slice(0, first), text.slice(first)];
    for (let second = first + 1; second < text.length; second++) {
      yield [text.slice(0, first), text.slice(first, second), text.slice(second)];
    }
  }
};

test("malformed input reports the same error code and offset however it is chunked", () => {
  const reported = cases.map(([text, , , limits]) => {
    const signatures = new Set();
    for (const chunks of chunkings(text)) signatures.add(signature(chunks, limits));
    return [text, [...signatures]];
  });
  assert.deepEqual(
    reported,
    cases.map(([text, code, byteOffset]) => [text, [`${code} @ ${byteOffset}`]]),
  );
});

test("a pool reports the first invalid byte of a whole-document push", () => {
  const pool = createStructuredStreamPool();
  pool.start("call");
  assert.throws(() => pool.push("call", '{"a":1x}}'), {
    name: "SyntaxError",
    code: "INVALID_JSON",
    byteOffset: 6,
  });
});

test("a whole push longer than one patch batch reports its first invalid byte", () => {
  const value = "é".repeat(80_000);
  const text = `{"a":"${value}","b":[1,x]}]`;
  const invalid = Buffer.byteLength(`{"a":"${value}","b":[1,`);
  const middle = text.length / 2;
  for (const chunks of [
    [text],
    [text.slice(0, middle), text.slice(middle)],
    [text.slice(0, -4), text.slice(-4)],
    [text.slice(0, -3), text.slice(-3)],
  ]) {
    assert.equal(signature(chunks), `INVALID_JSON @ ${invalid}`, `${chunks.length} chunks`);
  }
});
