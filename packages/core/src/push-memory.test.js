import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { createStructuredStream } from "./index.js";
import { createToolInputParser } from "./vercel-ai.js";

const indexUrl = new URL("./index.js", import.meta.url).href;
const runtimeUrl = new URL("./internal/wasm-runtime.js", import.meta.url).href;

// Runs in a fresh process, because Wasm memory never shrinks and earlier tests
// would hide growth. Returns how many bytes the shared instance's memory grew.
const measureGrowth = (source) => {
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { createStructuredStream, createStructuredStreamPool } from ${JSON.stringify(indexUrl)};
    import { createWasmParser, freeWasmParser } from ${JSON.stringify(runtimeUrl)};
    const probe = createWasmParser({ maxBytes: 16 * 1024 * 1024, maxDepth: 128 });
    const before = probe.wasm.memory.buffer.byteLength;
    const digits = (count) => "[" + Array.from({ length: count }, (_, i) => i % 10).join(",") + "]";
    try {
      ${source}
      console.log(JSON.stringify({ grown: probe.wasm.memory.buffer.byteLength - before }));
    } finally {
      freeWasmParser(probe);
    }
  `], { encoding: "utf8", timeout: 60_000 });
  return JSON.parse(output).grown;
};

const MiB = 1024 * 1024;

test("a whole-document push spanning many patch batches reports one root set in bounded Wasm memory", () => {
  // 2,000,000 elements make a 4 MB document whose 4,000,002 encoded patches
  // take about 38 MiB, or roughly 600 batches. Before patches were batched,
  // this grew Wasm memory by about 140 MiB.
  const grown = measureGrowth(`
    const count = 2_000_000;
    const streams = [createStructuredStream(), createStructuredStream({ snapshots: "immutable" })];
    for (const stream of streams) {
      const update = stream.push(digits(count));
      assert.equal(update.complete, true);
      assert.equal(update.changes.length, 2);
      const [set, complete] = update.changes;
      assert.equal(set.op, "set");
      assert.deepEqual(set.path, []);
      assert.equal(set.value.length, count);
      for (let i = 0; i < count; i++) {
        if (set.value[i] !== i % 10) assert.fail("value " + i + " is " + set.value[i]);
      }
      assert.notEqual(set.value, update.partialValue);
      assert.deepEqual(complete, { op: "complete", path: [] });
      assert.equal(stream.getFieldState([count - 1]), "complete");
    }
    // The second stream reuses what the first one returned to the allocator.
    for (const stream of streams) {
      assert.deepEqual(stream.finish().changes, []);
      stream.dispose();
    }
  `);
  assert.ok(grown < 16 * MiB, `Wasm memory grew by ${grown} bytes for two 4 MB pushes`);
});

test("a push that leaves the root open keeps per-value patches across batches", () => {
  const grown = measureGrowth(`
    const count = 1_000_000;
    const stream = createStructuredStream();
    const open = digits(count).slice(0, -1);
    const update = stream.push(open);
    assert.equal(update.complete, false);
    // The last number is still open, so it has a set but no complete yet.
    assert.equal(update.changes.length, 2 * count);
    assert.deepEqual(update.changes[0], { op: "set", path: [], value: [] });
    for (let i = 0; i < count; i++) {
      const set = update.changes[1 + i * 2];
      if (set.op !== "set" || set.path.length !== 1 || set.path[0] !== i || set.value !== i % 10) {
        assert.fail("patch " + (1 + i * 2) + " is " + JSON.stringify(set));
      }
      const done = update.changes[2 + i * 2];
      if (i < count - 1 && (done.op !== "complete" || done.path[0] !== i)) {
        assert.fail("patch " + (2 + i * 2) + " is " + JSON.stringify(done));
      }
    }
    assert.deepEqual(stream.push("]").changes, [
      { op: "complete", path: [count - 1] },
      { op: "complete", path: [] },
    ]);
    assert.equal(stream.finish().partialValue.length, count);
    stream.dispose();
  `);
  assert.ok(grown < 16 * MiB, `Wasm memory grew by ${grown} bytes for a 2 MB open push`);
});

test("a push that leaves a deep document open holds each path prefix once", () => {
  // Each change used to copy its whole path, so values nested 128 deep
  // retained about seven times the heap of the same values at depth 1, and a
  // 1.9 MiB push ran out of a 512 MiB heap. The deep push is compared with the
  // shallow one in the same process, so the bound does not depend on the engine.
  const output = execFileSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", `
    import { createStructuredStream } from ${JSON.stringify(indexUrl)};
    const values = 10_000;
    const retained = (depth, snapshots) => {
      const stream = createStructuredStream({ snapshots });
      const text = "[".repeat(depth) + "1,".repeat(values);
      gc();
      gc();
      const before = process.memoryUsage().heapUsed;
      const update = stream.push(text);
      gc();
      gc();
      const after = process.memoryUsage().heapUsed;
      if (update.changes.length !== depth + values * 2) throw new Error("unexpected changes");
      stream.dispose();
      return after - before;
    };
    console.log(JSON.stringify({
      shallow: retained(1, "live"),
      live: retained(128, "live"),
      immutable: retained(128, "immutable"),
    }));
  `], { encoding: "utf8", timeout: 60_000 });
  const { shallow, live, immutable } = JSON.parse(output);
  for (const [mode, deep] of Object.entries({ live, immutable })) {
    assert.ok(
      deep < shallow * 1.5,
      `a ${mode} push nested 128 deep retained ${deep} bytes, against ${shallow} at depth 1`,
    );
  }
});

test("unsafe keys after many patch batches are still rejected in a whole-document push", () => {
  const padding = Array.from({ length: 50_000 }, (_, i) => i % 10).join(",");
  for (const tail of ['{"__proto__":{"polluted":true}}', '{"constructor":{"prototype":{"polluted":true}}}']) {
    const text = '{"padding":[' + padding + '],"items":[' + tail + "]}";
    const parser = createToolInputParser();
    assert.throws(() => parser.push(text), /unsafe key/);
    assert.equal(Object.hasOwn(Object.prototype, "polluted"), false);
  }
});

test("replacing a pool stream's text on finish keeps Wasm growth bounded", () => {
  const grown = measureGrowth(`
    const count = 2_000_000;
    const pool = createStructuredStreamPool();
    pool.start("call", "[");
    const result = pool.finish("call", digits(count));
    assert.equal(result.complete, true);
    assert.equal(result.value.length, count);
    assert.equal(result.value[count - 1], (count - 1) % 10);
  `);
  assert.ok(grown < 16 * MiB, `Wasm memory grew by ${grown} bytes for a 4 MB final text`);
});

test("one long string push sizes its input from UTF-8 and appends once", () => {
  // Before, this grew Wasm memory by about 39 MiB: a 12 MB input buffer for
  // 4 MB of ASCII, and a patch buffer that doubled past the appended text.
  const grown = measureGrowth(`
    const text = "x".repeat(4_000_000);
    const stream = createStructuredStream();
    const update = stream.push(JSON.stringify(text));
    assert.equal(update.changes.length, 3);
    assert.equal(update.changes[1].op, "append");
    assert.equal(update.changes[1].value, text);
    assert.equal(stream.finish().partialValue, text);
    stream.dispose();
  `);
  assert.ok(grown < 28 * MiB, `Wasm memory grew by ${grown} bytes for a 4 MB string`);
});

test("unfinished streams keep none of a long string push's buffers", () => {
  // A push of string text holds a UTF-8 copy, the UTF-16 text, and a UTF-16
  // patch. Before these were released, each unfinished stream here kept about
  // 6 MiB, so eight grew Wasm memory by about 54 MiB instead of 12 MiB.
  const grown = measureGrowth(`
    const text = "x".repeat(2_000_000);
    const pool = createStructuredStreamPool();
    for (let id = 0; id < 8; id++) {
      pool.start(id, '{"a":"');
      const update = pool.push(id, text);
      assert.deepEqual(update.changes, [{ op: "append", path: ["a"], value: text }]);
      assert.deepEqual(pool.push(id, "y").changes, [{ op: "append", path: ["a"], value: "y" }]);
    }
    assert.equal(pool.size, 8);
    assert.deepEqual(pool.finish(7, '{"a":"' + text + 'y"}').value, { a: text + "y" });
  `);
  assert.ok(grown < 24 * MiB, `Wasm memory grew by ${grown} bytes for eight 2 MB strings`);
});

test("non-ASCII whole-document pushes keep their values and byte counts", () => {
  for (const snapshots of ["live", "immutable"]) {
    const value = {
      ascii: "a".repeat(70_000),
      mixed: "é🚀".repeat(30_000) + "tail",
      items: Array.from({ length: 20_000 }, (_, i) => ({ id: i, label: "ü" + i })),
    };
    const text = JSON.stringify(value);
    const stream = createStructuredStream({ snapshots });
    try {
      const update = stream.push(text);
      assert.equal(update.bytesSeen, Buffer.byteLength(text));
      assert.deepEqual(update.partialValue, value);
      assert.deepEqual(stream.finish().partialValue, value);
    } finally {
      stream.dispose();
    }
  }
});
