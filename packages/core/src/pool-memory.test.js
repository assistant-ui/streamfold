import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

test("empty deltas do not retain input storage in an active pool", () => {
  const output = execFileSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { createStructuredStreamPool } from ${JSON.stringify(new URL("./index.js", import.meta.url).href)};
    const results = [];
    for (const snapshots of ["live", "immutable"]) {
      const pool = createStructuredStreamPool({ maxBytes: 2, snapshots });
      pool.start("a", "{");
      for (let i = 0; i < 1000; i++) pool.push("a", "");
      const heap = () => {
        for (let i = 0; i < 4; i++) global.gc();
        return process.memoryUsage().heapUsed;
      };
      const before = heap();
      let state;
      for (let i = 0; i < 500000; i++) state = pool.push("a", "");
      const retainedBytes = heap() - before;
      assert.equal(state.bytesSeen, 1);
      assert.deepEqual(state.partialValue, {});
      assert.deepEqual(state.changes, []);
      pool.push("a", "}");
      const result = pool.finish("a");
      assert.equal(result.text, "{}");
      assert.deepEqual(result.value, {});
      assert.equal(pool.size, 0);
      results.push({ snapshots, retainedBytes });
    }
    console.log(JSON.stringify(results));
  `], { encoding: "utf8", timeout: 20_000 });
  for (const { snapshots, retainedBytes } of JSON.parse(output)) {
    assert.ok(retainedBytes < 1024 * 1024,
      `${snapshots}: empty deltas retained ${retainedBytes} bytes without adding input`);
  }
});

test("finishing with different final text frees the replaced parser right away", () => {
  // A final text that differs from the streamed chunks is parsed by a new
  // scanner. Waiting for garbage collection to free the old one would grow the
  // shared Wasm memory with every such call, and Wasm memory never shrinks.
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { createStructuredStreamPool } from ${JSON.stringify(new URL("./index.js", import.meta.url).href)};
    import { createWasmParser, freeWasmParser } from ${JSON.stringify(new URL("./internal/wasm-runtime.js", import.meta.url).href)};
    const probe = createWasmParser({ maxBytes: 16 * 1024 * 1024, maxDepth: 128 });
    const results = [];
    try {
      for (const snapshots of ["live", "immutable"]) {
        const pool = createStructuredStreamPool({ snapshots });
        const finalText = JSON.stringify({ blob: "x".repeat(4096) });
        const reparse = (id) => {
          pool.start(id, finalText.slice(0, 2048));
          const result = pool.finish(id, finalText);
          assert.equal(result.text, finalText);
          assert.equal(result.value.blob.length, 4096);
        };
        for (let id = 0; id < 100; id++) reparse(id);
        const before = probe.wasm.memory.buffer.byteLength;
        for (let id = 0; id < 1000; id++) reparse(id);
        assert.equal(pool.size, 0);
        results.push({ snapshots, grownBytes: probe.wasm.memory.buffer.byteLength - before });
      }
    } finally {
      freeWasmParser(probe);
    }
    console.log(JSON.stringify(results));
  `], { encoding: "utf8", timeout: 20_000 });
  for (const { snapshots, grownBytes } of JSON.parse(output)) {
    assert.ok(grownBytes < 1024 * 1024,
      `${snapshots}: 1,000 reparsing finishes grew Wasm memory by ${grownBytes} bytes`);
  }
});
