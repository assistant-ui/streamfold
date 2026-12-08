import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import {
  DEFAULT_STREAM_LIMITS,
  createStructuredStream,
  createStructuredStreamPool,
} from "./index.js";
import { pathOf } from "./internal/patch-paths.js";
import {
  createWasmParser,
  finishWasmParser,
  freeWasmParser,
  pushWasmParser,
} from "./internal/wasm-runtime.js";

// The completion tree that field states used before they were derived from the
// parser's open path. It is kept here, unchanged, as the reference: it reads the
// raw patches, including the `invalidate` markers that `changes` leaves out.
const createCompletionNode = () => ({ complete: false, children: undefined });

const markFieldComplete = (root, path) => {
  let node = root;
  for (const segment of path) {
    const key = String(segment);
    let child = node.children?.get(key);
    if (child === undefined) {
      child = createCompletionNode();
      (node.children ??= new Map()).set(key, child);
    }
    node = child;
  }
  node.complete = true;
  node.children = undefined;
};

const invalidateField = (root, path) => {
  if (path.length === 0) {
    root.complete = false;
    root.children = undefined;
    return;
  }

  let node = root;
  for (let index = 0; index < path.length - 1; index++) {
    node = node.children?.get(String(path[index]));
    if (node === undefined) return;
  }
  node.children?.delete(String(path.at(-1)));
};

const isFieldComplete = (root, path) => {
  let node = root;
  if (node.complete) return true;
  for (const segment of path) {
    node = node.children?.get(String(segment));
    if (node === undefined) return false;
    if (node.complete) return true;
  }
  return false;
};

const createReference = () => {
  let parser = createWasmParser(DEFAULT_STREAM_LIMITS);
  const root = createCompletionNode();
  const apply = ({ state, changes }) => {
    for (const change of changes) {
      if (state.complete) break;
      const path = pathOf(change);
      if (change.op === "complete") markFieldComplete(root, path);
      else if (change.op === "set" || change.op === "invalidate")
        invalidateField(root, path);
    }
    if (state.complete) markFieldComplete(root, []);
  };
  const run = (operation) => {
    try {
      apply(operation());
    } catch (error) {
      freeWasmParser(parser);
      parser = undefined;
      throw error;
    }
  };
  return {
    push: (chunk) => run(() => pushWasmParser(parser, chunk)),
    finish: () => run(() => finishWasmParser(parser)),
    fieldState: (path) => (isFieldComplete(root, path) ? "complete" : "partial"),
    dispose: () => parser !== undefined && freeWasmParser(parser),
  };
};

// Every path in each value, plus near misses: missing keys, out-of-range and
// non-canonical indexes, string indexes, and segments below scalars.
const collectPaths = (paths, value, path = []) => {
  paths.set(JSON.stringify(path), path);
  if (value === null || typeof value !== "object") {
    for (const probe of ["x", 0]) paths.set(JSON.stringify([...path, probe]), [...path, probe]);
    return;
  }
  const probes = Array.isArray(value)
    ? [value.length, value.length + 1, -1, "-0", "00", "01", " 0", "1.0", "length"]
    : ["missing", "toString", "__proto__", "constructor", 0];
  for (const probe of probes) paths.set(JSON.stringify([...path, probe]), [...path, probe]);
  for (const key of Object.keys(value)) {
    const segment = Array.isArray(value) ? Number(key) : key;
    collectPaths(paths, value[key], [...path, segment]);
    if (Array.isArray(value)) paths.set(JSON.stringify([...path, key]), [...path, key]);
  }
};

const split = (text, sizes) => {
  const chunks = [];
  for (let offset = 0, index = 0; offset < text.length; index++) {
    const size = sizes[index % sizes.length];
    chunks.push(text.slice(offset, offset + size));
    offset += size;
  }
  return chunks;
};

// Every path any snapshot of this input holds, including values a duplicate
// key later replaces, and every path of the final document.
const pathsFor = (text, chunks) => {
  const paths = new Map();
  const stream = createStructuredStream({ snapshots: "immutable" });
  try {
    for (const chunk of chunks) collectPaths(paths, stream.push(chunk).partialValue);
    collectPaths(paths, stream.finish().partialValue);
  } catch {
    // Truncated and trailing-data inputs fail; their prefixes still count.
  } finally {
    stream.dispose();
  }
  try {
    collectPaths(paths, JSON.parse(text));
  } catch {
    // Not a complete document.
  }
  return [...paths.values()];
};

const assertSameStates = (paths, actual, reference, context) => {
  for (const path of paths) {
    assert.equal(
      actual(path),
      reference.fieldState(path),
      `${context}: ${JSON.stringify(path)}`,
    );
  }
};

// Runs one operation on both sides. They must fail on the same operation.
const step = (operation, referenceOperation) => {
  let failure;
  let referenceFailure;
  try {
    operation();
  } catch (error) {
    failure = error;
  }
  try {
    referenceOperation();
  } catch (error) {
    referenceFailure = error;
  }
  assert.equal(failure?.code, referenceFailure?.code);
  return failure === undefined;
};

const compareScanner = (text, chunks, snapshots, paths) => {
  const stream = createStructuredStream({ snapshots });
  const reference = createReference();
  const actual = (path) => stream.getFieldState(path);
  const context = `${snapshots} scanner ${JSON.stringify(chunks)}`;
  try {
    assertSameStates(paths, actual, reference, `${context} before input`);
    let open = true;
    for (const [index, chunk] of chunks.entries()) {
      open = step(() => stream.push(chunk), () => reference.push(chunk));
      assertSameStates(paths, actual, reference, `${context} after chunk ${index}`);
      if (!open) break;
    }
    if (open) {
      step(() => stream.finish(), () => reference.finish());
      assertSameStates(paths, actual, reference, `${context} after finish`);
    }
    stream.dispose();
    assertSameStates(paths, actual, reference, `${context} after dispose`);
  } finally {
    stream.dispose();
    reference.dispose();
  }
};

const comparePool = (chunks, snapshots, paths) => {
  const pool = createStructuredStreamPool({ snapshots });
  const reference = createReference();
  const actual = (path) => pool.getFieldState("call", path);
  const context = `${snapshots} pool ${JSON.stringify(chunks)}`;
  try {
    const [first = "", ...rest] = chunks;
    if (!step(() => pool.start("call", first), () => reference.push(first))) return;
    assertSameStates(paths, actual, reference, `${context} after start`);
    for (const [index, chunk] of rest.entries()) {
      if (!step(() => pool.push("call", chunk), () => reference.push(chunk))) return;
      assertSameStates(paths, actual, reference, `${context} after chunk ${index + 1}`);
    }
  } finally {
    pool.abort("call");
    reference.dispose();
  }
};

const compare = (text, sizes) => {
  const chunks = split(text, sizes);
  const paths = pathsFor(text, chunks);
  for (const snapshots of ["live", "immutable"]) {
    compareScanner(text, chunks, snapshots, paths);
    comparePool(chunks, snapshots, paths);
  }
};

const whitespace = fc.constantFrom("", "", "", " ", "\n\t ");
const key = fc.oneof(
  fc.constantFrom("a", "b", "0", "1", "__proto__", "constructor", "toString", "", "é"),
  fc.string({ maxLength: 3 }),
);
const scalar = fc.oneof(
  fc.constantFrom(
    "true", "false", "null", "0", "-0", "-1", "-12.5e-3", "1E+2", "1e400",
    '""', '"\\u00e9\\ud83d\\ude80"', '"\\""', '"\\ud800"', '"é🚀"',
  ),
  fc.integer().map(String),
  fc.double({ noNaN: true, noDefaultInfinity: true }).map(JSON.stringify),
  fc.string({ maxLength: 6 }).map(JSON.stringify),
);
// Object keys repeat often, so duplicate keys replace finished and unfinished
// values, and negative numbers replace values before their first digit.
const { document } = fc.letrec((tie) => ({
  value: fc.oneof({ depthSize: "small", maxDepth: 4 }, scalar, tie("array"), tie("object")),
  array: fc
    .array(fc.tuple(whitespace, tie("value"), whitespace), { maxLength: 5 })
    .map((items) => `[${items.map((parts) => parts.join("")).join(",")}]`),
  object: fc
    .array(fc.tuple(whitespace, key, whitespace, tie("value")), { maxLength: 5 })
    .map((entries) => `{${entries
      .map(([before, name, after, value]) => `${before}${JSON.stringify(name)}${after}:${value}`)
      .join(",")}}`),
  document: fc.tuple(whitespace, tie("value"), whitespace).map((parts) => parts.join("")),
}));
// Mostly whole documents; some are cut short or followed by invalid input.
const input = fc.oneof(
  { weight: 3, arbitrary: document },
  { weight: 1, arbitrary: fc.tuple(document, fc.nat()).map(([text, cut]) => text.slice(0, cut % (text.length + 1))) },
  { weight: 1, arbitrary: fc.tuple(document, fc.constantFrom("x", "]", "}", ",1", " 2")).map((parts) => parts.join("")) },
);
const chunkSizes = fc.oneof(
  fc.constant([1]),
  fc.constant([Number.MAX_SAFE_INTEGER]),
  fc.array(fc.integer({ min: 1, max: 12 }), { minLength: 1, maxLength: 6 }),
);

test("field states match the completion tree for generated JSON and chunkings", () => {
  fc.assert(fc.property(input, chunkSizes, compare), { numRuns: 300, seed: 0x5f05d });
});

test("field states match the completion tree across every two-chunk split", () => {
  for (const text of [
    '{"a":{"x":1},"a":-12,"b":[true,{"c":"d"}],"a":{"y":[null]}}',
    '[1,[2,[3,[]]],{"a":[true,false]},"s",-0.5e1,{}]',
    '{"__proto__":{"a":1},"constructor":[1],"__proto__":[{"b":2}]}',
    '{"0":[0],"1":{"0":"x"},"0":"y"}',
    '{"a":[1,2],"a":[3]}',
    '[{"a":-1},{"a":-',
    '"root string"',
    "-123.5e+2",
    "true",
    "[]",
    '{"a":1} x',
  ]) {
    for (let cut = 0; cut <= text.length; cut++) compare(text, [cut || 1, Number.MAX_SAFE_INTEGER]);
    compare(text, [1]);
  }
});
