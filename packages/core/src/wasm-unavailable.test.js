import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { promisify } from "node:util";

// V8 turns WebAssembly off under `--jitless`, so Node.js started with that flag
// has no `WebAssembly` global. The probe runs in such a process and reports
// each failure as JSON.
const probe = `
const {
  createStructuredStream,
  createStructuredStreamPool,
  defineAdapter,
  isStructuredStreamError,
  prepareStreamfold,
  readStructured,
} = await import(${JSON.stringify(new URL("./index.js", import.meta.url).href)});
const capture = async (run) => {
  try {
    await run();
    return { threw: false };
  } catch (error) {
    return {
      threw: true,
      name: error?.constructor?.name,
      structured: isStructuredStreamError(error),
      code: error?.code,
      message: error?.message,
      adapter: error?.adapter,
    };
  }
};
const pool = createStructuredStreamPool();
const adapter = defineAdapter((operations) => operations);
console.log(JSON.stringify({
  webAssembly: typeof WebAssembly,
  scanner: await capture(() => createStructuredStream()),
  prepare: await capture(() => prepareStreamfold()),
  pool: await capture(() => pool.start("a", "{")),
  poolSize: pool.size,
  read: await capture(async () => {
    for await (const _ of readStructured([[{ type: "start", id: "a" }]], { adapter }));
  }),
}));
`;

const runWithoutWasm = async () => {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--jitless", "--input-type=module", "--eval", probe],
    { timeout: 60_000 },
  );
  return JSON.parse(stdout);
};

const assertUnavailable = (failure) => {
  assert.equal(failure.threw, true);
  assert.equal(failure.name, "Error");
  assert.equal(failure.structured, true);
  assert.equal(failure.code, "WASM_UNAVAILABLE");
  assert.match(failure.message, /WebAssembly/);
  assert.match(failure.message, /--jitless/);
};

test("a runtime without WebAssembly fails every entry point with WASM_UNAVAILABLE", async () => {
  const result = await runWithoutWasm();
  assert.equal(result.webAssembly, "undefined", "--jitless should remove the WebAssembly global");
  assertUnavailable(result.scanner);
  assertUnavailable(result.prepare);
  assertUnavailable(result.pool);
  assert.equal(result.poolSize, 0);
  assertUnavailable(result.read);
  assert.equal(result.read.adapter, "custom");
});
