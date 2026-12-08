import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { createStructuredStream, createStructuredStreamPool } from "./index.js";
import { COMPACTED_DELTAS } from "./internal/string-appends.js";

const modes = ["live", "immutable"];

// Source-like text with escapes and multi-byte characters.
const code = (length) => {
  const lines = [
    'export const greet = (name) => `Hello, ${name}!`;',
    '\tif (input === "\\"quoted\\"") return { ok: true };',
    "// é, 界, and 🚀 take two, three, and four UTF-8 bytes.",
  ];
  let text = "";
  for (let line = 0; text.length < length; line++) text += `${lines[line % lines.length]}\n`;
  return text.slice(0, length);
};

// Each string fixture is long enough that small deltas compact it several
// times; the last one has only short strings.
const fixtures = [
  JSON.stringify({ path: "src/greet.ts", content: code(6_000) }),
  JSON.stringify(code(5_000)),
  JSON.stringify(["first", code(3_000), { nested: [code(2_500)] }, "last"]),
  // A duplicate key restarts the string, so its next appends start a new run.
  JSON.stringify({ a: code(2_500) }).slice(0, -1) + `,"a":${JSON.stringify(code(2_200))}}`,
  // Escaped surrogate pairs that chunks split between their halves.
  `{"emoji":"${"\\uD83D\\uDE80 \\u00e9".repeat(800)}"}`,
  JSON.stringify(Array.from({ length: 40 }, (_, id) => ({ id, name: `row ${id}`, tags: ["a", "b"] }))),
];

const chunksOf = (text, sizes) => {
  const chunks = [];
  for (let offset = 0, index = 0; offset < text.length; index++) {
    const size = sizes[index % sizes.length];
    chunks.push(text.slice(offset, offset + size));
    offset += size;
  }
  return chunks;
};

// The semantics without compaction, applied from the patches alone: `set`
// copies the value and `append` concatenates onto the string at the path.
const applyReference = (root, changes) => {
  for (const { op, path, value } of changes) {
    if (op !== "set" && op !== "append") continue;
    const next = (current) => (op === "set" ? structuredClone(value) : current + value);
    if (path.length === 0) {
      root = next(root);
      continue;
    }
    let target = root;
    for (const key of path.slice(0, -1)) target = target[key];
    const key = path.at(-1);
    Object.defineProperty(target, key, {
      value: next(target[key]),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return root;
};

const isPrefix = (prefix, path) =>
  prefix.length <= path.length && prefix.every((key, index) => key === path[index]);

const assertFrozen = (value) => {
  if (value === null || typeof value !== "object") return;
  assert.equal(Object.isFrozen(value), true);
  for (const child of Object.values(value)) assertFrozen(child);
};

// Immutable updates copy the containers on each changed path once and share
// every other container with the previous snapshot.
const assertSharing = (previous, next, changes) => {
  const changed = changes.filter(({ op }) => op === "set" || op === "append");
  const walk = (before, after, path) => {
    if (before === null || typeof before !== "object") return;
    if (after === null || typeof after !== "object") return;
    if (changed.some((change) => change.op === "set" && isPrefix(change.path, path))) return;
    if (!changed.some((change) => change.path.length > path.length && isPrefix(path, change.path))) {
      assert.equal(after, before, `container at ${JSON.stringify(path)} was copied`);
      return;
    }
    assert.notEqual(after, before, `container at ${JSON.stringify(path)} was shared`);
    for (const key of Object.keys(after)) {
      if (Object.hasOwn(before, key))
        walk(before[key], after[key], [...path, Array.isArray(after) ? Number(key) : key]);
    }
  };
  walk(previous, next, []);
};

// Every push is compared as JSON, which is exact for these fixtures, and
// every 64th push is also compared deeply, so the check stays fast.
const DEEP_CHECK_INTERVAL = 64;

const checkScanner = (text, chunks, snapshots) => {
  const stream = createStructuredStream({ snapshots });
  const history = [];
  const patches = [];
  let reference;
  let previous;
  try {
    for (let index = 0; index < chunks.length; index++) {
      const update = stream.push(chunks[index]);
      const deep = index % DEEP_CHECK_INTERVAL === 0;
      reference = applyReference(reference, update.changes);
      assert.equal(JSON.stringify(update.partialValue), JSON.stringify(reference));
      if (deep) assert.deepStrictEqual(update.partialValue, reference);
      assert.equal(stream.value, update.partialValue);
      patches.push(JSON.stringify(update.changes));
      if (snapshots === "live") {
        if (previous !== null && typeof previous === "object")
          assert.equal(update.partialValue, previous);
      } else {
        assertSharing(previous, update.partialValue, update.changes);
        if (deep) {
          assertFrozen(update.partialValue);
          history.push([update.partialValue, structuredClone(update.partialValue)]);
        }
      }
      previous = update.partialValue;
    }
    const final = stream.finish();
    assert.deepStrictEqual(final.partialValue, JSON.parse(text));
    assert.deepStrictEqual(final.changes, []);
    assert.equal(stream.getFieldState([]), "complete");
    for (const [snapshot, saved] of history) assert.deepStrictEqual(snapshot, saved);
    return patches;
  } finally {
    stream.dispose();
  }
};

const checkPool = (text, chunks, snapshots) => {
  for (const finalText of [undefined, text, JSON.stringify({ replaced: code(100) })]) {
    const pool = createStructuredStreamPool({ snapshots });
    pool.start("call");
    let last;
    for (const chunk of chunks) last = pool.push("call", chunk);
    const result = pool.finish("call", finalText);
    assert.equal(result.text, finalText ?? text);
    assert.deepStrictEqual(result.value, JSON.parse(finalText ?? text));
    if (snapshots === "immutable") assert.equal(result.value, result.partialValue);
    else if (typeof result.value === "object") assert.notEqual(result.value, result.partialValue);
    // Matching final text keeps the parser and its partial value.
    if (finalText === undefined || finalText === text)
      assert.equal(result.partialValue, last.partialValue);
    assert.equal(pool.size, 0);
  }
};

const check = (text, sizes) => {
  const chunks = chunksOf(text, sizes);
  const [live, immutable] = modes.map((snapshots) => checkScanner(text, chunks, snapshots));
  // Both modes report the same patches for the same chunks.
  assert.deepStrictEqual(immutable, live);
  for (const snapshots of modes) checkPool(text, chunks, snapshots);
};

test("fixtures stream more than one compaction of deltas into one string", () => {
  for (const text of fixtures.slice(0, 5)) {
    const appends = new Map();
    const stream = createStructuredStream();
    for (const chunk of chunksOf(text, [1])) {
      for (const { op, path } of stream.push(chunk).changes) {
        const key = JSON.stringify(path);
        if (op === "set") appends.set(key, 0);
        else if (op === "append") appends.set(key, appends.get(key) + 1);
      }
    }
    stream.dispose();
    assert.ok(Math.max(...appends.values()) > 2 * COMPACTED_DELTAS, text.slice(0, 40));
  }
});

test("compacted strings match uncompacted appends across fixed chunk sizes", () => {
  for (const text of fixtures) {
    for (const size of [1, 2, 3, 4, 7, 64, text.length]) check(text, [size]);
  }
});

test("compacted strings match uncompacted appends across generated chunkings", () => {
  fc.assert(
    fc.property(
      fc.constantFrom(...fixtures),
      fc.array(fc.integer({ min: 1, max: 9 }), { minLength: 1, maxLength: 40 }),
      (text, sizes) => check(text, sizes),
    ),
    { numRuns: 40, seed: 0x5717 },
  );
});

test("a replaced live string keeps receiving appends after compaction", () => {
  const replacements = [
    ["a different string", () => "replaced:"],
    ["an equal string", (value) => [...value].join("")],
    ["a number", () => 7],
    ["null", () => null],
    ["an object with toString", () => ({ toString: () => "T", valueOf: () => 1 })],
  ];
  const text = JSON.stringify({ content: code(6_000) });
  const chunks = chunksOf(text, [2]);
  // Past the first compaction, partway through the next block.
  const at = COMPACTED_DELTAS + 300;
  for (const [label, replace] of replacements) {
    const stream = createStructuredStream();
    try {
      let value;
      for (const chunk of chunks.slice(0, at)) value = stream.push(chunk).partialValue;
      const replacement = replace(value.content);
      value.content = replacement;
      let expected = `${replacement}`;
      for (const chunk of chunks.slice(at)) {
        const update = stream.push(chunk);
        for (const change of update.changes)
          if (change.op === "append") expected += change.value;
        assert.equal(update.partialValue.content, expected, label);
      }
      stream.finish();
      assert.equal(value.content, expected, label);
    } finally {
      stream.dispose();
    }
  }
});
