import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

const indexUrl = new URL("./index.js", import.meta.url).href;

// Runs in a fresh process with explicit garbage collection, so the heap
// measured is what the open stream keeps.
const measure = (source) => {
  const output = execFileSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { createStructuredStream, createStructuredStreamPool } from ${JSON.stringify(indexUrl)};
    const heap = () => {
      for (let i = 0; i < 4; i++) global.gc();
      return process.memoryUsage().heapUsed;
    };
    // 1 MiB of ASCII, as a file-write tool would stream it.
    const content = "export const line = 'value';\\n".repeat(37_450).slice(0, 1024 * 1024);
    const documents = {
      nested: JSON.stringify({ path: "src/generated.ts", content }),
      root: JSON.stringify(content),
    };
    const open = (api, snapshots) => {
      if (api === "scanner") {
        const stream = createStructuredStream({ snapshots, maxBytes: 64 * 1024 * 1024 });
        return { push: (chunk) => stream.push(chunk), finish: () => stream.finish().partialValue };
      }
      const pool = createStructuredStreamPool({ snapshots, maxBytes: 64 * 1024 * 1024 });
      pool.start("call");
      return { push: (chunk) => pool.push("call", chunk), finish: () => pool.finish("call").value };
    };
    for (const api of ["scanner", "pool"]) {
      const warm = open(api, "live");
      for (const chunk of ['{"a":"', "xyzw", '"}']) warm.push(chunk);
      warm.finish();
    }
    const results = [];
    ${source}
    console.log(JSON.stringify(results));
  `], { encoding: "utf8", timeout: 120_000 });
  return JSON.parse(output);
};

test("a long string streamed in small deltas keeps a bounded heap per character", () => {
  const results = measure(`
    for (const api of ["scanner", "pool"]) {
      for (const snapshots of ["live", "immutable"]) {
        for (const [shape, text] of Object.entries(documents)) {
          const before = heap();
          const stream = open(api, snapshots);
          // Every delta is a fresh 4-character string, as SDK events carry
          // them. The closing quote is held back so the string is still open.
          const end = text.lastIndexOf('"');
          let update;
          for (let offset = 0; offset < end; offset += 4)
            update = stream.push(text.slice(offset, Math.min(offset + 4, end)));
          assert.equal(update.inString, true);
          update = undefined;
          const bytesPerCharacter = (heap() - before) / content.length;
          stream.push(text.slice(end));
          assert.deepEqual(stream.finish(), JSON.parse(text));
          results.push({ api, snapshots, shape, bytesPerCharacter });
        }
      }
    }
  `);
  assert.equal(results.length, 8);
  // A flat one-byte string takes 1 byte per character, and a pool also keeps
  // the text. Without compaction this took about 14 bytes in a scanner and 23
  // in a pool, a rope node and a delta string for every append.
  for (const { api, snapshots, shape, bytesPerCharacter } of results) {
    assert.ok(bytesPerCharacter < 4,
      `${api} ${snapshots} ${shape}: an open 1 MiB string kept ${bytesPerCharacter.toFixed(2)} bytes per character`);
  }
});

test("a string pushed whole is already flat", () => {
  const results = measure(`
    for (const api of ["scanner", "pool"]) {
      for (const snapshots of ["live", "immutable"]) {
        for (const [shape, text] of Object.entries(documents)) {
          const before = heap();
          const stream = open(api, snapshots);
          let update = stream.push(text);
          assert.equal(update.complete, true);
          update = undefined;
          const bytesPerCharacter = (heap() - before) / content.length;
          assert.deepEqual(stream.finish(), JSON.parse(text));
          results.push({ api, snapshots, shape, bytesPerCharacter });
        }
      }
    }
  `);
  assert.equal(results.length, 8);
  for (const { api, snapshots, shape, bytesPerCharacter } of results) {
    assert.ok(bytesPerCharacter < 4,
      `${api} ${snapshots} ${shape}: a 1 MiB string pushed whole kept ${bytesPerCharacter.toFixed(2)} bytes per character`);
  }
});
