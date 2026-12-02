import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);

const indexUrl = new URL("./index.js", import.meta.url).href;
const runtimeUrl = new URL("./internal/wasm-runtime.js", import.meta.url).href;
const MiB = 1024 * 1024;
const TEXT_LENGTH = 16 * MiB - 64;

// Wasm memory can't be capped from outside the module, so a fresh process
// grows it from JavaScript until only `headroomMiB` is left below the 4 GiB
// wasm32 limit. The grown pages are never touched, so this costs address
// space, not RAM. One pool stream then pushes a 16 MiB string.
const pushWithHeadroom = async (headroomMiB) => {
  const { stdout } = await run(process.execPath, ["--input-type=module", "-e", `
    import { createStructuredStream, createStructuredStreamPool, isStructuredStreamError } from ${JSON.stringify(indexUrl)};
    import { createWasmParser } from ${JSON.stringify(runtimeUrl)};
    const outcome = (call) => {
      try {
        return { value: call() };
      } catch (error) {
        return {
          error: {
            streamfold: isStructuredStreamError(error),
            rangeError: error instanceof RangeError,
            code: error.code,
            byteOffset: error.byteOffset,
            id: error.id,
            operation: error.operation,
            message: error.message,
          },
        };
      }
    };
    const { memory } = createWasmParser({ maxBytes: 16, maxDepth: 8 }).wasm;
    const sibling = createStructuredStream();
    sibling.push('{"b":');
    const pool = createStructuredStreamPool();
    pool.start("victim", '{"a":"');
    memory.grow(65536 - memory.buffer.byteLength / 65536 - ${headroomMiB} * 16);
    const victim = outcome(() => pool.push("victim", "x".repeat(${TEXT_LENGTH})).changes[0].value.length);
    const active = pool.has("victim");
    const siblingValue = outcome(() => sibling.push("1}").partialValue);
    const fresh = outcome(() => {
      pool.start("fresh", '{"c":');
      return pool.finish("fresh", '{"c":[1,2]}').value;
    });
    console.log(JSON.stringify({ victim, active, sibling: siblingValue, fresh }));
  `], { encoding: "utf8", timeout: 120_000 });
  return { headroomMiB, ...JSON.parse(stdout) };
};

test("running out of Wasm memory fails only the stream that needed it", async () => {
  // The push needs about 96 MiB at its peak. With 0 and 48 MiB of headroom,
  // its input or UTF-8 copy can't be allocated; with 80 MiB, its UTF-16 text
  // or patch can't. Before, a failed allocation trapped and failed the sibling
  // too, and an input buffer above 2 GiB failed on a negative pointer.
  const results = await Promise.all([0, 48, 80, 160].map(pushWithHeadroom));
  const failures = [];
  for (const { headroomMiB, victim, active, sibling, fresh } of results) {
    const context = `with ${headroomMiB} MiB of headroom: ${JSON.stringify(victim)}`;
    assert.deepEqual(sibling, { value: { b: 1 } }, context);
    assert.deepEqual(fresh, { value: { c: [1, 2] } }, context);
    if (victim.error === undefined) {
      assert.equal(victim.value, TEXT_LENGTH, context);
      assert.equal(active, true, context);
      continue;
    }
    const { error } = victim;
    assert.equal(error.code, "WASM_OUT_OF_MEMORY", context);
    assert.equal(error.streamfold, true, context);
    assert.equal(error.rangeError, true, context);
    assert.equal(error.id, "victim", context);
    assert.equal(error.operation, "push", context);
    assert.ok(error.byteOffset >= 6 && error.byteOffset <= 6 + TEXT_LENGTH, context);
    assert.match(error.message, /ran out of WebAssembly memory at byte \d+ of this stream/, context);
    assert.match(error.message, /other streams continue/, context);
    assert.equal(active, false, context);
    failures.push({ headroomMiB, byteOffset: error.byteOffset });
  }
  // Above 2 GiB, Wasm returns pointers as negative numbers; a push there with
  // room to spare must still succeed.
  assert.equal(failures[0]?.headroomMiB, 0);
  assert.ok(failures.some(({ byteOffset }) => byteOffset === 6), JSON.stringify(failures));
  assert.ok(failures.some(({ byteOffset }) => byteOffset > 6), JSON.stringify(failures));
  assert.ok(failures.every(({ headroomMiB }) => headroomMiB < 160), JSON.stringify(failures));
});

test("creating a stream without room for its parser fails only that stream", async () => {
  // With no headroom left, each stream's parser comes from the allocator's
  // remaining free memory until none is left. Before, that allocation trapped.
  const { stdout } = await run(process.execPath, ["--input-type=module", "-e", `
    import { createStructuredStream } from ${JSON.stringify(indexUrl)};
    import { createWasmParser } from ${JSON.stringify(runtimeUrl)};
    const { memory } = createWasmParser({ maxBytes: 16, maxDepth: 8 }).wasm;
    const first = createStructuredStream();
    first.push('{"a":');
    memory.grow(65536 - memory.buffer.byteLength / 65536);
    const streams = [];
    let failure;
    while (failure === undefined && streams.length < 1_000_000) {
      try {
        streams.push(createStructuredStream());
      } catch (error) {
        failure = { code: error.code, byteOffset: error.byteOffset, rangeError: error instanceof RangeError, message: error.message };
      }
    }
    const value = first.push("1}").partialValue;
    for (const stream of streams) stream.dispose();
    const after = createStructuredStream();
    after.push("[2]");
    console.log(JSON.stringify({ created: streams.length, failure, value, after: after.finish().partialValue }));
  `], { encoding: "utf8", timeout: 120_000 });
  const { created, failure, value, after } = JSON.parse(stdout);
  assert.ok(created > 0);
  assert.equal(failure?.code, "WASM_OUT_OF_MEMORY", JSON.stringify(failure));
  assert.equal(failure.byteOffset, 0);
  assert.equal(failure.rangeError, true);
  assert.match(failure.message, /ran out of WebAssembly memory/);
  assert.deepEqual(value, { a: 1 });
  assert.deepEqual(after, [2]);
});
