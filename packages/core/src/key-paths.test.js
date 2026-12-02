import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { createStructuredStream } from "./index.js";

const indexUrl = new URL("./index.js", import.meta.url).href;
const runtimeUrl = new URL("./internal/wasm-runtime.js", import.meta.url).href;

// Runs one stream in a fresh process, because Wasm memory never shrinks and
// earlier tests would hide growth. Returns how many bytes the memory grew.
const measureGrowth = (source) => {
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { createStructuredStream } from ${JSON.stringify(indexUrl)};
    import { createWasmParser, freeWasmParser } from ${JSON.stringify(runtimeUrl)};
    const probe = createWasmParser({ maxBytes: 16 * 1024 * 1024, maxDepth: 128 });
    const before = probe.wasm.memory.buffer.byteLength;
    const stream = createStructuredStream();
    try {
      ${source}
      console.log(JSON.stringify({ grown: probe.wasm.memory.buffer.byteLength - before }));
    } finally {
      stream.dispose();
      freeWasmParser(probe);
    }
  `], { encoding: "utf8", timeout: 60_000 });
  return JSON.parse(output).grown;
};

const limit = 64 * 1024 * 1024;

test("a long key under many values keeps Wasm memory proportional to the input", () => {
  const grown = measureGrowth(`
    const key = "k".repeat(1_000_000);
    const text = '{"' + key + '":[' + Array(2000).fill(0).join(",") + "]}";
    // The root stays open so the push reports a patch per value.
    const update = stream.push(text.slice(0, -1));
    assert.equal(update.complete, false);
    assert.equal(update.changes.length, 2 + 2000 * 2 + 1);
    for (const change of update.changes.slice(1)) assert.equal(change.path[0], key);
    assert.equal(stream.push("}").complete, true);
    assert.deepEqual(stream.finish().partialValue, { [key]: Array(2000).fill(0) });
  `);
  assert.ok(grown < limit, `Wasm memory grew by ${grown} bytes for a 1 MB input`);
});

test("a long key above deep nesting keeps Wasm memory proportional to the input", () => {
  const grown = measureGrowth(`
    const key = "k".repeat(4_000_000);
    const update = stream.push('{"' + key + '":' + "[".repeat(120));
    assert.equal(update.depth, 121);
    assert.deepEqual(update.changes.at(-1), { op: "set", path: [key, ...Array(119).fill(0)], value: [] });
    stream.push("]".repeat(120) + "}");
    let expected = [];
    for (let depth = 1; depth < 120; depth++) expected = [expected];
    assert.deepEqual(stream.finish().partialValue, { [key]: expected });
  `);
  assert.ok(grown < limit, `Wasm memory grew by ${grown} bytes for a 4 MB input`);
});

test("deep patch paths read like copied arrays", () => {
  // Paths deeper than eight segments share their prefix between changes and
  // are built when read, so this checks every way a caller can observe one.
  const depth = 12;
  const zeros = (length) => Array(length).fill(0);
  const inner = zeros(depth - 1);
  const expected = [
    ...Array.from({ length: depth }, (_, index) => ({
      op: "set",
      path: zeros(index),
      value: [],
    })),
    { op: "set", path: [...inner, 0], value: 1 },
    { op: "complete", path: [...inner, 0] },
    { op: "set", path: [...inner, 1], value: {} },
    { op: "set", path: [...inner, 1, "k"], value: "" },
    { op: "append", path: [...inner, 1, "k"], value: "vw" },
    { op: "complete", path: [...inner, 1, "k"] },
    { op: "complete", path: [...inner, 1] },
    { op: "set", path: [...inner, 2], value: 2 },
  ];
  const text = "[".repeat(depth) + '1,{"k":"vw"},2';
  const read = () => {
    const stream = createStructuredStream();
    const { changes } = stream.push(text);
    return { stream, changes };
  };

  for (const snapshots of ["live", "immutable"]) {
    const stream = createStructuredStream({ snapshots });
    const { changes } = stream.push(text);
    assert.deepStrictEqual(changes, expected);
    assert.equal(stream.getFieldState([...inner, 1]), "complete");
    assert.equal(stream.getFieldState([...inner, 2]), "partial");
    stream.dispose();
  }

  const { changes: fresh } = read();
  assert.equal(JSON.stringify(fresh), JSON.stringify(expected));
  assert.deepStrictEqual(structuredClone(read().changes), expected);
  assert.deepStrictEqual(read().changes.map((change) => ({ ...change })), expected);
  assert.deepStrictEqual(Object.keys(fresh[depth + 1]), ["op", "path"]);

  const frozen = read().changes.map((change) => Object.freeze(change));
  assert.deepStrictEqual(frozen, expected);

  const { stream, changes } = read();
  for (const change of changes) {
    const path = change.path;
    assert.equal(change.path, path);
    path.splice(0, Infinity, "mutated");
  }
  assert.ok(changes.every(({ path }) => path.length === 1 && path[0] === "mutated"));
  changes[0].path = ["assigned"];
  assert.deepStrictEqual(changes[0].path, ["assigned"]);
  assert.deepStrictEqual(stream.push("]".repeat(depth)).changes, [
    { op: "complete", path: [...inner, 2] },
    ...Array.from({ length: depth }, (_, index) => ({
      op: "complete",
      path: zeros(depth - 1 - index),
    })),
  ]);
  assert.deepStrictEqual(
    stream.finish().partialValue,
    zeros(depth - 1).reduce((value) => [value], [1, { k: "vw" }, 2]),
  );
  stream.dispose();
});

test("patch paths stay complete across pushes and independent of caller mutation", () => {
  const long = "k".repeat(300) + "é";
  const text = JSON.stringify({ [long]: [1, { [long]: "ab", n: null }], z: true });
  const read = (mutate) => {
    const stream = createStructuredStream();
    const changes = [];
    const collect = ({ changes: update }) => {
      for (const change of update) {
        changes.push(structuredClone(change));
        if (mutate) change.path.splice(0, Infinity, "mutated");
      }
    };
    for (const char of text) collect(stream.push(char));
    collect(stream.finish());
    stream.dispose();
    return changes;
  };

  const changes = read(false);
  assert.deepEqual(read(true), changes);
  assert.deepEqual(
    changes.filter((change) => change.op !== "append"),
    [
      { op: "set", path: [], value: {} },
      { op: "set", path: [long], value: [] },
      { op: "set", path: [long, 0], value: 1 },
      { op: "complete", path: [long, 0] },
      { op: "set", path: [long, 1], value: {} },
      { op: "set", path: [long, 1, long], value: "" },
      { op: "complete", path: [long, 1, long] },
      { op: "set", path: [long, 1, "n"], value: null },
      { op: "complete", path: [long, 1, "n"] },
      { op: "complete", path: [long, 1] },
      { op: "complete", path: [long] },
      { op: "set", path: ["z"], value: true },
      { op: "complete", path: ["z"] },
      { op: "complete", path: [] },
    ],
  );
  assert.deepEqual(
    changes.filter((change) => change.op === "append"),
    [
      { op: "append", path: [long, 1, long], value: "a" },
      { op: "append", path: [long, 1, long], value: "b" },
    ],
  );
});
