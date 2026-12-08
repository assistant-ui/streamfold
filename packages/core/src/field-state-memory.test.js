import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

const indexUrl = new URL("./index.js", import.meta.url).href;

// Streams about 4 MiB of one container that never closes, as a malicious or
// broken provider can, in a fresh process. Returns the heap the open scanner
// retains after garbage collection, and what `JSON.parse` retains for the same
// text once closed.
const measure = (shape, snapshots, pushBytes) => {
  const output = execFileSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { createStructuredStream } from ${JSON.stringify(indexUrl)};
    const [shape, snapshots, pushBytes] = process.argv.slice(1);
    const heap = () => {
      for (let i = 0; i < 4; i++) globalThis.gc();
      return process.memoryUsage().heapUsed;
    };
    const parts = [shape === "array" ? "[" : "{"];
    let length = 1;
    let items = 0;
    while (length < 4 * 1024 * 1024) {
      const part = shape === "array" ? "0," : '"k' + items + '":0,';
      parts.push(part);
      length += part.length;
      items++;
    }
    // A flat copy, so the measured heap does not include flattening a rope.
    const text = Buffer.from(parts.join(""), "latin1").toString("latin1");
    parts.length = 0;
    const chunks = [];
    for (let offset = 0; offset < text.length; offset += Number(pushBytes))
      chunks.push(text.slice(offset, offset + Number(pushBytes)));
    const closed = text.slice(0, -1) + (shape === "array" ? "]" : "}");

    let before = heap();
    let parsed = JSON.parse(closed);
    const parseBytes = heap() - before;
    assert.equal(shape === "array" ? parsed.length : Object.keys(parsed).length, items);
    parsed = undefined;

    const stream = createStructuredStream({ maxBytes: text.length, snapshots });
    before = heap();
    let state;
    for (const chunk of chunks) state = stream.push(chunk);
    const openBytes = heap() - before;
    assert.equal(state.bytesSeen, text.length);
    assert.equal(state.complete, false);
    const first = shape === "array" ? 0 : "k0";
    const last = shape === "array" ? items - 1 : "k" + (items - 1);
    const next = shape === "array" ? items : "k" + items;
    assert.equal(stream.getFieldState([first]), "complete");
    assert.equal(stream.getFieldState([last]), "complete");
    assert.equal(stream.getFieldState([next]), "partial");
    assert.equal(stream.getFieldState([]), "partial");
    assert.equal(shape === "array" ? state.partialValue.length : Object.keys(state.partialValue).length, items);
    stream.dispose();
    console.log(JSON.stringify({ items, parseBytes, openBytes }));
  `, shape, snapshots, String(pushBytes)], { encoding: "utf8", timeout: 120_000 });
  return JSON.parse(output);
};

const MiB = 1024 * 1024;

test("an unclosed array keeps field states within a small multiple of JSON.parse", () => {
  // Immutable mode copies the array on every push, so it gets fewer pushes.
  for (const [snapshots, pushBytes] of [["live", 4096], ["immutable", 65_536]]) {
    const { items, parseBytes, openBytes } = measure("array", snapshots, pushBytes);
    assert.equal(items, 2 * MiB);
    // Before field states followed the open path, one completion node per
    // item retained about 10 times what JSON.parse needs.
    assert.ok(openBytes < 2 * parseBytes,
      `${snapshots}: ${items} open items retained ${(openBytes / MiB).toFixed(1)} MiB; JSON.parse retained ${(parseBytes / MiB).toFixed(1)} MiB`);
  }
});

test("an unclosed object keeps field states within its value's size", () => {
  const { items, parseBytes, openBytes } = measure("object", "live", 4096);
  // Before, one completion node per key retained about 1.7 times what
  // JSON.parse needs; the keys themselves now carry the field states.
  assert.ok(openBytes < 1.3 * parseBytes,
    `${items} open keys retained ${(openBytes / MiB).toFixed(1)} MiB; JSON.parse retained ${(parseBytes / MiB).toFixed(1)} MiB`);
});
