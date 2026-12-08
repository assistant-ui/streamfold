import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { createStructuredStream } from "./index.js";
import {
  createWasmParser,
  finishWasmParser,
  freeWasmParser,
  pushWasmParser,
} from "./internal/wasm-runtime.js";

const indexUrl = new URL("./index.js", import.meta.url).href;
const runtimeUrl = new URL("./internal/wasm-runtime.js", import.meta.url).href;

// The text a parser has received, less a trailing high surrogate that it holds
// back until the next chunk.
const consumed = (text) => {
  const last = text.charCodeAt(text.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? text.slice(0, -1) : text;
};

const chunksOf = (text, size, offset = 0) => {
  const chunks = offset === 0 ? [] : [text.slice(0, offset)];
  for (let index = offset; index < text.length; index += size) {
    chunks.push(text.slice(index, index + size));
  }
  return chunks;
};

// Short chunks up to 64 code units are copied as ASCII when they are ASCII;
// longer ones always go through TextEncoder.
const inputs = {
  ascii: JSON.stringify({
    query: 'a "quoted" value\twith \\ escapes and a DEL \u007f',
    items: [1, -2.5e3, true, null, { ok: false }],
    text: "plain ascii text ".repeat(6),
  }),
  multibyte: JSON.stringify({
    city: "東京",
    emoji: "🌾👋🏽",
    accent: "café ñ",
    edges: "\u0080߿ࠀ￿\u{10000}\u{10ffff}",
  }),
  mixed: JSON.stringify({
    text: `${"plain ascii text ".repeat(5)}é${"more ascii ".repeat(8)}🌾 end`,
    keys: { ключ: 1, k: "v", "🌾": [1, "x"] },
  }),
};
const sizes = [1, 2, 3, 5, 8, 63, 64, 65, 200];

test("bytesSeen equals the Rust parser's count after every push and at finish", () => {
  for (const [name, input] of Object.entries(inputs)) {
    for (const size of sizes) {
      for (const offset of [0, 1]) {
        const context = `${name}, ${size}-unit chunks from ${offset}`;
        const parser = createWasmParser({ maxBytes: 1024 * 1024, maxDepth: 128 });
        const rustBytesSeen = () =>
          parser.wasm.streamfold_parser_bytes_seen(parser.handle) >>> 0;
        try {
          let text = "";
          for (const chunk of chunksOf(input, size, offset)) {
            text += chunk;
            const { state } = pushWasmParser(parser, chunk);
            assert.equal(state.bytesSeen, rustBytesSeen(), context);
            assert.equal(state.bytesSeen, Buffer.byteLength(consumed(text)), context);
          }
          const { state } = finishWasmParser(parser);
          assert.equal(state.bytesSeen, rustBytesSeen(), context);
          assert.equal(state.bytesSeen, Buffer.byteLength(input), context);
        } finally {
          freeWasmParser(parser);
        }
      }
    }
  }
});

test("short chunks that split multibyte characters and surrogate pairs keep every value", () => {
  for (const snapshots of ["live", "immutable"]) {
    for (const [name, input] of Object.entries(inputs)) {
      for (const size of sizes) {
        for (const offset of [0, 1]) {
          const context = `${snapshots}, ${name}, ${size}-unit chunks from ${offset}`;
          const stream = createStructuredStream({ snapshots });
          let text = "";
          for (const chunk of chunksOf(input, size, offset)) {
            text += chunk;
            const update = stream.push(chunk);
            assert.equal(update.bytesSeen, Buffer.byteLength(consumed(text)), context);
            // A surrogate encoded on its own would decode as U+FFFD.
            assert.doesNotMatch(JSON.stringify(update.partialValue) ?? "", /�/, context);
          }
          const final = stream.finish();
          assert.equal(final.bytesSeen, Buffer.byteLength(input), context);
          assert.deepEqual(final.partialValue, JSON.parse(input), context);
          stream.dispose();
        }
      }
    }
  }
});

test("short and boundary-length chunks still reject an unpaired low surrogate", () => {
  for (const length of [1, 64, 65]) {
    const stream = createStructuredStream();
    stream.push('"');
    assert.throws(() => stream.push("a".repeat(length - 1) + "\udc00"), {
      name: "TypeError",
      code: "INVALID_CHUNK",
    });
  }
});

test("cached memory views are rebuilt when Wasm memory grows between calls", () => {
  const probe = createWasmParser({ maxBytes: 1, maxDepth: 1 });
  const { memory } = probe.wasm;
  freeWasmParser(probe);
  const grow = () => {
    const before = memory.buffer;
    memory.grow(1);
    assert.equal(before.byteLength, 0, "growing detaches the old buffer");
  };

  for (const snapshots of ["live", "immutable"]) {
    const stream = createStructuredStream({ snapshots });
    stream.push('{"a":"x');
    grow();
    // Copied as ASCII into the grown memory.
    stream.push('yz","b":');
    grow();
    // Encoded with TextEncoder into the grown memory.
    stream.push('"é🌾"');
    grow();
    stream.push(',"c":[1,2');
    const final = stream.push("]}");
    assert.deepEqual(final.partialValue, { a: "xyz", b: "é🌾", c: [1, 2] });
    assert.equal(final.bytesSeen, Buffer.byteLength('{"a":"xyz","b":"é🌾","c":[1,2]}'));
    stream.dispose();

    // finish() reads patches without writing input first, so only the patch
    // reader can notice the grown memory.
    const number = createStructuredStream({ snapshots });
    number.push("12");
    grow();
    const finished = number.finish();
    assert.equal(finished.partialValue, 12);
    assert.equal(finished.complete, true);
    assert.deepEqual(finished.changes.at(-1), { op: "complete", path: [] });
    number.dispose();
  }
});

// Each case runs in a fresh process with a small memory, so a chunk with more
// code units than the memory has bytes must grow it during the push. Sizing
// the chunk from an already grown memory would grow it geometrically.
for (const [label, unit] of [
  ["An ASCII", "x"],
  ["A two-byte", "é"],
  ["A surrogate-pair", "🌾"],
]) {
  for (const snapshots of ["live", "immutable"]) {
    test(`${label} chunk that grows Wasm memory mid-stream keeps earlier and later pushes intact (${snapshots})`, () => {
      execFileSync(process.execPath, ["--input-type=module", "-e", `
        import assert from "node:assert/strict";
        import { createStructuredStream } from ${JSON.stringify(indexUrl)};
        import { createWasmParser, freeWasmParser } from ${JSON.stringify(runtimeUrl)};
        const probe = createWasmParser({ maxBytes: 1, maxDepth: 1 });
        const { memory } = probe.wasm;
        freeWasmParser(probe);
        const consumed = ${consumed.toString()};
        const chunksOf = ${chunksOf.toString()};

        const stream = createStructuredStream({
          snapshots: ${JSON.stringify(snapshots)},
          maxBytes: 64 * 1024 * 1024,
        });
        let text = "";
        const push = (chunk) => {
          text += chunk;
          const update = stream.push(chunk);
          assert.equal(update.bytesSeen, Buffer.byteLength(consumed(text)));
        };
        // Short pushes first, so the cached views exist before the grow.
        for (const chunk of chunksOf('{"before":"ab é","big":"', 3)) push(chunk);
        const unit = ${JSON.stringify(unit)};
        const big = unit.repeat(Math.ceil(memory.buffer.byteLength / unit.length) + 1);
        const buffer = memory.buffer;
        push(big);
        assert.equal(buffer.byteLength, 0, "the push grew Wasm memory");
        for (const chunk of chunksOf('","after":"cd 🌾 é","n":[1,2,3]}', 2)) push(chunk);
        const { big: value, ...rest } = stream.finish().partialValue;
        assert.ok(value === big, "the large string round-trips");
        assert.deepEqual(rest, { before: "ab é", after: "cd 🌾 é", n: [1, 2, 3] });
        stream.dispose();
      `], { stdio: "pipe", timeout: 60_000 });
    });
  }
}
