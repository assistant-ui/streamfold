import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import {
  IncrementalJsonScanner,
  STREAMFOLD_ENGINE,
  StructuredStreamPool,
} from "./index.js";
import { createWasmParser, freeWasmParser } from "./internal/wasm-runtime.js";

test("rejects unpaired raw UTF-16 instead of returning inconsistent partial and final values", () => {
  for (const units of [[0xd800], [0xdc00], [0xd800, 0xd800], [0xd800, 0x61]]) {
    const value = String.fromCharCode(...units);
    const pool = new StructuredStreamPool();
    pool.start("raw");
    assert.throws(() => pool.push("raw", '{"value":"' + value + '"}'), {
      name: "TypeError",
      code: "INVALID_CHUNK",
    });
    assert.equal(pool.size, 0);

    // JSON Unicode escapes are lossless and remain valid, even when unpaired.
    pool.start("escaped");
    pool.push("escaped", JSON.stringify({ value }));
    const result = pool.finish("escaped");
    assert.deepEqual(result.partialValue, { value });
    assert.deepEqual(result.partialValue, result.value);
  }
});

test("validates a buffered high surrogate on the next chunk or finish", () => {
  for (const finish of [false, true]) {
    const pool = new StructuredStreamPool();
    pool.start("split", '{"value":"');
    pool.push("split", String.fromCharCode(0xd800));
    assert.throws(() => finish ? pool.finish("split") : pool.push("split", '"}'), {
      name: "TypeError",
      code: "INVALID_CHUNK",
    });
    assert.equal(pool.size, 0);
  }
});

test("runs the published scanner through the Rust WebAssembly backend", () => {
  const scanner = new IncrementalJsonScanner();
  assert.equal(STREAMFOLD_ENGINE, "rust-wasm");
  assert.equal(scanner.backend, "rust-wasm");
  scanner.dispose();
  assert.throws(() => scanner.push("{}"), /disposed/);
});

test("authoritative final text replaces streamed values and emits replacement patches", () => {
  for (const snapshots of ["live", "immutable"]) {
    const pool = new StructuredStreamPool({ snapshots, maxActiveStreams: 1 });
    const prior = pool.start("a", '{"city":"Paris","extra":true}').partialValue;
    const text = '{"location":"Paris"}';
    const result = pool.finish("a", text);
    assert.equal(result.text, text);
    assert.deepEqual(result.value, { location: "Paris" });
    assert.deepEqual(result.partialValue, result.value);
    assert.equal(result.bytesSeen, Buffer.byteLength(text));
    assert.equal(result.complete, true);
    assert.deepEqual(result.changes, [
      { op: "set", path: [], value: { location: "Paris" } },
      { op: "complete", path: [] },
    ]);
    assert.notEqual(result.changes[0].value, result.partialValue);
    assert.deepEqual(prior, { city: "Paris", extra: true });
    if (snapshots === "immutable") {
      assert.equal(Object.isFrozen(result.partialValue), true);
      assert.equal(Object.isFrozen(result.value), true);
    }
    assert.equal(pool.size, 0);
  }
});

test("matching final text keeps the existing immutable value and completion patches", () => {
  const pool = new StructuredStreamPool({ snapshots: "immutable" });
  const text = '{"city":"Paris"}';
  const prior = pool.start("a", text).partialValue;
  const result = pool.finish("a", text);
  assert.equal(result.partialValue, prior);
  assert.deepEqual(result.changes, []);
});

test("authoritative final text validates replacements and releases failed calls", () => {
  for (const [options, text, code] of [
    [{ maxBytes: 4 }, '"long"', "MAX_BYTES_EXCEEDED"],
    [{ maxDepth: 1 }, "[[]]", "MAX_DEPTH_EXCEEDED"],
    [{}, "{]", "MISMATCHED_CLOSING"],
  ]) {
    const pool = new StructuredStreamPool(options);
    pool.start("a", "{}");
    assert.throws(() => pool.finish("a", text), { code, id: "a", operation: "finish" });
    assert.equal(pool.size, 0);
  }
  const pool = new StructuredStreamPool();
  pool.start("a", '{"city":"Pa');
  assert.deepEqual(pool.finish("a", '{"city":"Paris"}').value, { city: "Paris" });
});

test("incrementally scans every possible two-part split", () => {
  const input =
    '{"query":"a \\"quoted\\" 👋 value","items":[1,true,null,{"ok":false}]}';
  for (let split = 0; split <= input.length; split++) {
    const scanner = new IncrementalJsonScanner();
    scanner.push(input.slice(0, split));
    const update = scanner.push(input.slice(split));
    assert.equal(scanner.state.complete, true, `split ${split}`);
    assert.equal(scanner.state.bytesSeen, Buffer.byteLength(input));
    assert.deepEqual(update.partialValue, JSON.parse(input), `split ${split}`);
    scanner.dispose();
  }
});

test("preserves surrogate pairs split across separate pushes", () => {
  const input = '{"message":"Hello 👋 from Streamfold"}';
  const scanner = new IncrementalJsonScanner();

  for (let index = 0; index < input.length; index++) {
    scanner.push(input[index]);
  }

  const update = scanner.finish();
  assert.deepEqual(update.partialValue, JSON.parse(input));
  assert.equal(update.bytesSeen, Buffer.byteLength(input));
  scanner.dispose();
});

test("empty deltas preserve pending tokens and buffered Unicode", () => {
  const cases = [
    ["", "null", undefined, null],
    ["0.", "5", 0, 0.5],
    ["1e", "+2", 1, 100],
    ["tru", "e", true, true],
    ['{"a":1,"a":-', "2}", { a: 1 }, { a: -2 }],
    ['{"value":"\uD83D', '\uDE80"}', { value: "" }, { value: "🚀" }],
  ];
  for (const snapshots of ["live", "immutable"]) {
    for (const [prefix, suffix, partial, expected] of cases) {
      const scanner = new IncrementalJsonScanner({ snapshots });
      try {
        assert.deepEqual(scanner.push(prefix).partialValue, partial);
        const state = scanner.state;
        const rootState = scanner.getFieldState([]);
        const fieldState = scanner.getFieldState(["a"]);
        for (let index = 0; index < 3; index++) {
          const update = scanner.push("");
          assert.deepEqual(update, state);
          assert.equal(update.partialValue, state.partialValue);
          assert.equal(scanner.getFieldState([]), rootState);
          assert.equal(scanner.getFieldState(["a"]), fieldState);
        }
        scanner.push(suffix);
        assert.deepEqual(scanner.finish().partialValue, expected);
        assert.deepEqual(scanner.push(""), scanner.state);
        assert.equal(scanner.getFieldState([]), "complete");
      } finally {
        scanner.dispose();
      }
      assert.throws(() => scanner.push(""), { code: "STREAM_DISPOSED" });
    }
  }
});

test("preserves UTF-16 code units in long paths and retained string patches", () => {
  const cases = [
    ["\uFEFF" + "key".repeat(50), ["\uFEFF" + "é界🚀".repeat(80), "tail"]],
    ["key".repeat(50) + "\uD800", ["x".repeat(128) + "\uD83D", "\uDE80" + "y".repeat(128)]],
    ["\uDC00" + "key".repeat(50), ["\uDC00" + "z".repeat(5000) + "\uD800", "\uFEFF" + "ok".repeat(100)]],
    ["é界🚀".repeat(64), ["first", "second"]],
    ["key".repeat(50) + "\uD800" + "tail", ["first", "second"]],
    ["key".repeat(50) + "🚀\uFFFD\uD800tail", ["x".repeat(128) + "🚀\uFFFD\uD800tail", "next"]],
    ["k".repeat(4095) + "🚀tail", ["first", "second"]],
    ["middle", ["x".repeat(128) + "\uD800" + "tail", "\uFEFF" + "ok".repeat(100)]],
  ];
  for (const snapshots of ["live", "immutable"]) {
    for (const [key, pieces] of cases) {
      const scanner = new IncrementalJsonScanner({ snapshots });
      const history = [];
      const patches = [];
      let value = "";
      try {
        scanner.push(`{${JSON.stringify(key)}:"`);
        for (const piece of pieces) {
          const update = scanner.push(JSON.stringify(piece).slice(1, -1));
          value += piece;
          assert.deepEqual(update.changes, [{ op: "append", path: [key], value: piece }]);
          assert.deepEqual(update.partialValue, { [key]: value });
          patches.push([update.changes, structuredClone(update.changes)]);
          if (snapshots === "immutable") history.push([update.partialValue, value]);
        }
        scanner.push('"}');
        assert.deepEqual(scanner.finish().partialValue, { [key]: value });
        assert.equal(scanner.getFieldState([key]), "complete");
        for (const [patch, saved] of patches) assert.deepEqual(patch, saved);
        for (const [snapshot, expected] of history) assert.deepEqual(snapshot, { [key]: expected });
      } finally {
        scanner.dispose();
      }
    }
  }
});

test("decodes long paths and string patches without a platform TextDecoder", () => {
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    globalThis.TextDecoder = undefined;
    const { IncrementalJsonScanner } = await import(${JSON.stringify(new URL("./index.js", import.meta.url).href)});
    const scanner = new IncrementalJsonScanner();
    try {
      const value = "\\uFEFF" + "é界🚀".repeat(100);
      const key = "key".repeat(50) + "\\uD800" + "tail";
      const update = scanner.push(JSON.stringify({ [key]: value }));
      assert.deepEqual(update.partialValue, { [key]: value });
      assert.deepEqual(scanner.finish().partialValue, { [key]: value });
      assert.equal(scanner.getFieldState([key]), "complete");
    } finally {
      scanner.dispose();
    }
  `], { timeout: 10_000 });
});

test("rejects raw controls after string runs at the original byte offset", () => {
  for (let control = 0; control < 0x20; control++) {
    for (const prefix of ['{"', '{"value":"']) {
      const before = prefix + "é".repeat(128);
      const input = before + String.fromCharCode(control) + 'tail"}';
      for (const split of [0, prefix.length + 64, before.length]) {
        const scanner = new IncrementalJsonScanner();
        try {
          assert.throws(() => {
            scanner.push(input.slice(0, split));
            scanner.push(input.slice(split));
          }, { name: "SyntaxError", code: "INVALID_JSON", byteOffset: Buffer.byteLength(before) });
        } finally {
          scanner.dispose();
        }
      }
    }
  }
});

test("reports useful partial structural state", () => {
  const scanner = new IncrementalJsonScanner();
  const state = scanner.push('{"items":[{"name":"hel');
  assert.deepEqual({
    bytesSeen: state.bytesSeen,
    depth: state.depth,
    complete: state.complete,
    inString: state.inString,
  }, {
    bytesSeen: 22,
    depth: 3,
    complete: false,
    inString: true,
  });
  assert.deepEqual(state.partialValue, { items: [{ name: "hel" }] });
  assert.equal(state.changes.length, 5);
});

test("finishes primitive values at the stream boundary", () => {
  const scanner = new IncrementalJsonScanner();
  scanner.push("42");
  assert.equal(scanner.state.complete, false);
  assert.equal(scanner.finish().complete, true);
});

test("reports UTF-8 bytes for non-ASCII input", () => {
  const scanner = new IncrementalJsonScanner();
  const input = '{"message":"Hello, 世界 👋"}';
  const state = scanner.push(input);
  assert.equal(state.bytesSeen, Buffer.byteLength(input));
  assert.equal(state.complete, true);
  scanner.dispose();
});

test("rejects non-JSON whitespace across chunk boundaries", () => {
  for (const whitespace of ["\v", "\f"]) {
    for (const input of [
      `${whitespace}{}`,
      `{"value":${whitespace}1}`,
      `[1,${whitespace}2]`,
      `{}${whitespace}`,
      `1${whitespace}`,
    ]) {
      for (let split = 0; split <= input.length; split++) {
        const scanner = new IncrementalJsonScanner();
        try {
          assert.throws(() => {
            scanner.push(input.slice(0, split));
            scanner.push(input.slice(split));
            scanner.finish();
          }, SyntaxError, `${JSON.stringify(input)} at split ${split}`);
        } finally {
          scanner.dispose();
        }
      }
    }
  }
});

test("accepts JSON whitespace and escaped form-feed values", () => {
  const input = ' \t\r\n{ "value": "\\f" } \t\r\n';
  const scanner = new IncrementalJsonScanner();
  try {
    for (const character of input) scanner.push(character);
    assert.deepEqual(scanner.finish().partialValue, { value: "\f" });
  } finally {
    scanner.dispose();
  }
});

test("translates Rust parser failures into JavaScript syntax errors", () => {
  const empty = new IncrementalJsonScanner();
  assert.throws(() => empty.finish(), /Empty JSON input/);
  empty.dispose();

  const mismatched = new IncrementalJsonScanner();
  assert.throws(() => mismatched.push("{]"), /Mismatched closing at 1/);
  mismatched.dispose();

  const incomplete = new IncrementalJsonScanner();
  incomplete.push('{"value":"partial');
  assert.throws(() => incomplete.finish(), /Incomplete JSON at 17/);
  incomplete.dispose();

  const trailing = new IncrementalJsonScanner();
  trailing.push("{}");
  assert.throws(() => trailing.push("x"), /Trailing data at 2/);
  trailing.dispose();
});

test("keeps concurrent streams isolated and parses once on completion", () => {
  const pool = new StructuredStreamPool();
  pool.start("first");
  pool.start("second");
  pool.push("first", '{"value":');
  pool.push("second", '{"value":2}');
  pool.push("first", "1}");

  assert.deepEqual(pool.finish("second").value, { value: 2 });
  assert.deepEqual(pool.finish("first").value, { value: 1 });
  assert.equal(pool.size, 0);
});

test("releases aborted streams", () => {
  const pool = new StructuredStreamPool();
  pool.start("cancelled", '{"value":');
  assert.equal(pool.abort("cancelled"), true);
  assert.equal(pool.abort("cancelled"), false);
  assert.throws(() => pool.push("cancelled", "1}"), /Unknown structured stream/);
});

test("enforces byte and depth limits with terminal failures", () => {
  const bytes = new IncrementalJsonScanner({ maxBytes: 8 });
  let byteFailure;
  assert.throws(() => bytes.push('{"value":1}'), (error) => {
    byteFailure = error;
    return /maxBytes \(8\)/.test(error.message);
  });
  assert.throws(() => bytes.push("{}"), (error) => error === byteFailure);
  bytes.dispose();

  const depth = new IncrementalJsonScanner({ maxDepth: 2 });
  assert.throws(() => depth.push('{"value":[['), /maxDepth \(2\)/);
  assert.throws(() => depth.finish(), /maxDepth \(2\)/);
  depth.dispose();

  const utf8 = new IncrementalJsonScanner({ maxBytes: 4 });
  assert.equal(utf8.push('"é"').complete, true);
  utf8.dispose();
  assert.throws(
    () => new IncrementalJsonScanner({ maxBytes: 3 }).push('"é"'),
    /maxBytes \(3\)/,
  );

  assert.throws(
    () => new IncrementalJsonScanner({ maxDepth: 0 }),
    /maxDepth must be an integer/,
  );
});

test("enforces the remaining UTF-8 byte budget before growing WASM memory", () => {
  const probe = createWasmParser({ maxBytes: 8, maxDepth: 128 });
  const before = probe.wasm.memory.buffer.byteLength;
  const oversized = new IncrementalJsonScanner({ maxBytes: 8 });
  try {
    let failure;
    assert.throws(
      () => oversized.push('"' + "x".repeat(4 * 1024 * 1024) + '"'),
      (error) => {
        failure = error;
        return error.code === "MAX_BYTES_EXCEEDED";
      },
    );
    assert.equal(probe.wasm.memory.buffer.byteLength, before);
    assert.throws(() => oversized.push("{}"), (error) => error === failure);
  } finally {
    oversized.dispose();
    freeWasmParser(probe);
  }

  const multibyte = new IncrementalJsonScanner({ maxBytes: 8 });
  try {
    multibyte.push('"');
    assert.throws(() => multibyte.push("éééé"), (error) => {
      assert.equal(error.code, "MAX_BYTES_EXCEEDED");
      assert.match(error.message, /maxBytes \(8\)/);
      return true;
    });
  } finally {
    multibyte.dispose();
  }

  const exact = new IncrementalJsonScanner({ maxBytes: 6 });
  try {
    exact.push('"');
    exact.push("éé");
    assert.equal(exact.push('"').complete, true);
  } finally {
    exact.dispose();
  }
});

test("byte-limit failures report the accepted UTF-8 offset and stay terminal", () => {
  for (const [prefix, rejected, byteOffset] of [
    ['"abc', 'def"', 4],
    ['"é', 'éé"', 3],
  ]) {
    const scanner = new IncrementalJsonScanner({ maxBytes: 6 });
    try {
      assert.equal(scanner.push(prefix).bytesSeen, byteOffset);
      let failure;
      assert.throws(() => scanner.push(rejected), (error) => {
        failure = error;
        assert.equal(error.code, "MAX_BYTES_EXCEEDED");
        assert.equal(error.byteOffset, byteOffset);
        assert.equal(error.message, `Structured stream exceeds maxBytes (6) at ${byteOffset}`);
        return true;
      });
      assert.throws(() => scanner.finish(), (error) => error === failure);
    } finally {
      scanner.dispose();
    }
  }
});

test("disposing a failed scanner makes later calls report STREAM_DISPOSED", () => {
  const scanner = new IncrementalJsonScanner();
  assert.throws(() => scanner.push("{]"), { code: "MISMATCHED_CLOSING" });
  scanner.dispose();
  assert.throws(() => scanner.push("{}"), { code: "STREAM_DISPOSED" });
  assert.throws(() => scanner.finish(), { code: "STREAM_DISPOSED" });
});

test("bounds active streams and cleans up failed pool entries", () => {
  const bounded = new StructuredStreamPool({ maxActiveStreams: 1 });
  bounded.start("first");
  assert.throws(() => bounded.start("second"), /maxActiveStreams \(1\)/);
  bounded.abort("first");

  const malformed = new StructuredStreamPool();
  malformed.start("broken");
  assert.throws(() => malformed.push("broken", "{]"), SyntaxError);
  assert.equal(malformed.size, 0);

  assert.throws(() => malformed.start("initial", "{]"), SyntaxError);
  assert.equal(malformed.size, 0);

  const incomplete = new StructuredStreamPool();
  incomplete.start("broken", '{"value":');
  assert.throws(() => incomplete.finish("broken"), SyntaxError);
  assert.equal(incomplete.size, 0);
});

test("keeps numeric prefixes while validating their completed grammar", () => {
  for (const [input, value, valid] of [
    ["-", undefined, false],
    ["-0", -0, true],
    ["01", 0, false],
    ["-12.", -12, false],
    ["-12.5", -12.5, true],
    ["-12.5e", -12.5, false],
    ["-12.5e+", -12.5, false],
    ["-12.5e+2", -1250, true],
    ["1e-2e+4", 0.01, false],
    ["1" + "0".repeat(8000) + "e".repeat(8000), Infinity, false],
  ]) {
    const scanner = new IncrementalJsonScanner();
    try {
      assert.equal(scanner.push(input).partialValue, value);
      if (valid) assert.equal(scanner.finish().partialValue, value);
      else assert.throws(() => scanner.finish(), { code: "INVALID_JSON" });
    } finally {
      scanner.dispose();
    }
  }
});

test("long numeric prefixes preserve rounding, signed zero, and exponent recovery", () => {
  const inputs = [
    "-0." + "0".repeat(512),
    "1" + "0".repeat(600) + "e-600",
    "0." + "0".repeat(323) + "5",
    "1.7976931348623157" + "0".repeat(512) + "e308",
    "9007199254740993" + "0".repeat(512) + "e-512",
  ];
  for (const snapshots of ["live", "immutable"]) {
    for (const input of inputs) {
      const scanner = new IncrementalJsonScanner({ snapshots });
      try {
        scanner.push('{"n":');
        let prefix = "";
        for (let offset = 0; offset < input.length; offset += 16) {
          const chunk = input.slice(offset, offset + 16);
          prefix += chunk;
          const completePrefix = prefix.replace(/(?:\.|[eE][+-]?)$/, "");
          const update = scanner.push(chunk);
          assert.deepEqual(update.partialValue, { n: JSON.parse(completePrefix) });
          assert.equal(scanner.getFieldState(["n"]), "partial");
        }
        scanner.push("}");
        assert.deepEqual(scanner.finish().partialValue, { n: JSON.parse(input) });
        assert.equal(scanner.getFieldState(["n"]), "complete");
      } finally {
        scanner.dispose();
      }
    }
  }
});

test("malformed numeric continuations retain their last valid prefix until rejection", () => {
  for (const [initial, suffix, expected] of [
    ["0", "1".repeat(512), 0],
    ["1e2", "e" + "9".repeat(512), 100],
    ["-12.5", "." + "0".repeat(512), -12.5],
    ["1", "e+", 1],
  ]) {
    const scanner = new IncrementalJsonScanner();
    try {
      scanner.push(initial);
      for (const chunk of suffix) {
        const update = scanner.push(chunk);
        assert.equal(update.partialValue, expected);
        assert.deepEqual(update.changes, []);
      }
      assert.throws(() => scanner.finish(), { code: "INVALID_JSON" });
    } finally {
      scanner.dispose();
    }
  }
});

test("numbers past the partial patch digit limit keep every streamed value", () => {
  // The exact decimal of a subnormal midpoint has 768 significant digits.
  const midpoint = ((2n ** 53n + 1n) * 5n ** 1075n).toString();
  const subnormal = "0." + "0".repeat(1075 - midpoint.length) + midpoint;
  const inputs = [
    "1" + "0".repeat(2000),
    "-0." + "0".repeat(2000) + "7",
    "0." + "1".repeat(2000) + "e-5",
    "9007199254740993" + "0".repeat(1200),
    "9007199254740993" + "0".repeat(1200) + "1",
    "9007199254740993" + "0".repeat(784) + "1e-801",
    subnormal,
    subnormal + "0".repeat(100),
    subnormal + "0".repeat(100) + "1",
    "1" + "0".repeat(900) + "e-900",
  ];
  for (const snapshots of ["live", "immutable"]) {
    for (const input of inputs) {
      for (const chunkSize of [3, 16]) {
        const scanner = new IncrementalJsonScanner({ snapshots });
        try {
          scanner.push('{"n":');
          let prefix = "";
          for (let offset = 0; offset < input.length; offset += chunkSize) {
            const chunk = input.slice(offset, offset + chunkSize);
            prefix += chunk;
            const completePrefix = prefix.replace(/(?:\.|[eE][+-]?)$/, "");
            const update = scanner.push(chunk);
            assert.deepEqual(update.partialValue, { n: JSON.parse(completePrefix) }, completePrefix);
            assert.equal(scanner.getFieldState(["n"]), "partial");
          }
          scanner.push("}");
          assert.deepEqual(scanner.finish().partialValue, { n: JSON.parse(input) });
          assert.equal(scanner.getFieldState(["n"]), "complete");
        } finally {
          scanner.dispose();
        }
      }
    }
  }
});

test("decodes long numeric patches without a platform TextDecoder", () => {
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    globalThis.TextDecoder = undefined;
    const { IncrementalJsonScanner } = await import(${JSON.stringify(new URL("./index.js", import.meta.url).href)});
    for (const number of ["0." + "1".repeat(512), "-0." + "0".repeat(512)]) {
      const scanner = new IncrementalJsonScanner();
      try {
        scanner.push('{"n":' + number);
        assert.deepEqual(scanner.push("}").partialValue, { n: JSON.parse(number) });
        assert.deepEqual(scanner.finish().partialValue, { n: JSON.parse(number) });
      } finally {
        scanner.dispose();
      }
    }
  `], { timeout: 10_000 });
});
