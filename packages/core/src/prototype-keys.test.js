import assert from "node:assert/strict";
import test from "node:test";
import { createStructuredStream, createStructuredStreamPool } from "./index.js";

const keys = ["__proto__", "constructor", "prototype", "toString", "hasOwnProperty"];
const member = (key, value) => `${JSON.stringify(key)}:${value}`;
const object = (members) => `{${members.join(",")}}`;

// Every key holds every JSON value type, on the root, in nested objects and in
// array items. The duplicate `constructor` and `__proto__` members replace
// existing own properties, and `constructor.prototype.polluted` is the
// assignment path that would reach `Object.prototype`.
const inner = object(
  keys.map((key, index) => member(key, ['"s"', "1", "null", "true", "[1]"][index])),
);
const text = object([
  ...keys.map((key) => member(key, inner)),
  member("rows", `[${inner},[${inner}]]`),
  member("constructor", object([member("prototype", object([member("polluted", "true")]))])),
  member("__proto__", object([member("polluted", "true"), member("toString", '"x"')])),
]);
const expected = JSON.parse(text);

const schedules = [
  ["one character per push", [...text]],
  ...Array.from({ length: text.length + 1 }, (_, split) => [
    `split at ${split}`,
    [text.slice(0, split), text.slice(split)],
  ]),
];

const prototypeState = () => ({
  objectPrototype: Object.getOwnPropertyDescriptors(Object.prototype),
  arrayPrototype: Object.getOwnPropertyDescriptors(Array.prototype),
  chain: [Object.getPrototypeOf(Object.prototype), Object.getPrototypeOf(Array.prototype)],
});

// Reads descriptors rather than values, so an accessor would fail the check
// instead of running.
const assertOwnDataTree = (value, frozen) => {
  if (value === null || typeof value !== "object") return;
  const array = Array.isArray(value);
  assert.equal(Object.getPrototypeOf(value), array ? Array.prototype : Object.prototype);
  for (const key of Reflect.ownKeys(value)) {
    if (array && key === "length") continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    assert.deepEqual(descriptor, {
      value: descriptor.value,
      writable: !frozen,
      enumerable: true,
      configurable: !frozen,
    });
    assertOwnDataTree(descriptor.value, frozen);
  }
};

const assertFinal = (value, frozen) => {
  assert.deepEqual(value, expected);
  assert.equal(Object.hasOwn(value, "__proto__"), true);
  assert.equal(Object.hasOwn(value.__proto__, "toString"), true);
  assert.equal(Object.hasOwn(value.constructor.prototype, "polluted"), true);
  assertOwnDataTree(value, frozen);
};

test("prototype-named keys become own data properties in scanner snapshots", () => {
  const before = prototypeState();
  for (const snapshots of ["live", "immutable"]) {
    const frozen = snapshots === "immutable";
    for (const [name, chunks] of schedules) {
      const stream = createStructuredStream({ snapshots });
      try {
        for (const chunk of chunks) {
          const update = stream.push(chunk);
          assert.equal(stream.value, update.partialValue, name);
          assertOwnDataTree(update.partialValue, frozen);
        }
        const final = stream.finish();
        assert.equal(stream.value, final.partialValue);
        assertFinal(final.partialValue, frozen);
      } finally {
        stream.dispose();
      }
    }
  }
  assert.deepEqual(prototypeState(), before);
  assert.equal({}.polluted, undefined);
});

test("prototype-named keys become own data properties in pool snapshots and values", () => {
  const before = prototypeState();
  for (const snapshots of ["live", "immutable"]) {
    const frozen = snapshots === "immutable";
    const pool = createStructuredStreamPool({ snapshots });
    for (const [name, chunks] of schedules) {
      try {
        assertOwnDataTree(pool.start("call").partialValue, frozen);
        for (const chunk of chunks)
          assertOwnDataTree(pool.push("call", chunk).partialValue, frozen);
        const final = pool.finish("call");
        assertFinal(final.partialValue, frozen);
        assertFinal(final.value, frozen);
        assert.equal(final.value === final.partialValue, frozen, name);
      } finally {
        pool.abort("call");
      }
    }
  }
  assert.deepEqual(prototypeState(), before);
  assert.equal({}.polluted, undefined);
});

test("keys inherited from a polluted Object.prototype never run its setter", () => {
  const key = "streamfoldInheritedSetterProbe";
  let calls = 0;
  Object.defineProperty(Object.prototype, key, {
    configurable: true,
    get: () => "inherited",
    set() {
      calls++;
    },
  });
  try {
    for (const snapshots of ["live", "immutable"]) {
      const frozen = snapshots === "immutable";
      // The root stays open in the first push, so each key arrives as its own
      // patch and is added to an existing container.
      const source = `{"a":{${member(key, '"v"')}},"rows":[{${member(key, "1")}}],${member(key, "[]")}}`;
      for (let split = 1; split < source.length; split++) {
        const stream = createStructuredStream({ snapshots });
        try {
          stream.push(source.slice(0, split));
          const value = stream.push(source.slice(split)).partialValue;
          for (const target of [value, value.a, value.rows[0]]) {
            assert.equal(Object.hasOwn(target, key), true);
            assertOwnDataTree(target, frozen);
          }
          assert.deepEqual(value.a[key], "v");
        } finally {
          stream.dispose();
        }
      }
    }
    assert.equal(calls, 0);
  } finally {
    delete Object.prototype[key];
  }
});
