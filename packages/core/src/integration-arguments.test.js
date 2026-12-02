import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createStructuredStreamPool, readStructured, StructuredStreamPool } from "streamfold";

// Every built-in integration factory, by subpath, with its diagnostic adapter name.
const factories = [
  ["ag-ui", "agUI", "ag-ui"],
  ["anthropic", "anthropic", "anthropic"],
  ["assistant-ui", "assistantUI", "assistant-ui"],
  ["bedrock", "bedrock", "bedrock"],
  ["cohere", "cohere", "cohere"],
  ["gemini", "gemini", "gemini"],
  ["langchain", "langchain", "langchain"],
  ["langchain", "langchainStreamEvents", "langchain-stream-events"],
  ["mistral", "mistralChat", "mistral-chat"],
  ["mistral", "mistralConversations", "mistral-conversations"],
  ["openai", "openAI", "openai"],
  ["openai", "openAIChatCompletions", "openai-chat-completions"],
  ["openai-agents", "openAIAgents", "openai-agents"],
  ["openrouter", "openRouter", "openrouter"],
  ["pi", "pi", "pi"],
  ["strands", "strands", "strands"],
  ["vercel-ai", "vercelAI", "vercel-ai"],
];
// Function exports of adapter subpaths that are not integration factories.
const otherFunctions = new Set([
  "createStructuredStream",
  "createToolInputParser",
  "disableAssistantStream",
  "initializeAssistantStream",
]);

const modules = new Map();
for (const [subpath] of factories) {
  if (!modules.has(subpath)) modules.set(subpath, await import(`streamfold/${subpath}`));
}
const resolved = factories.map(([subpath, name, adapter]) => ({
  name,
  adapter,
  factory: modules.get(subpath)[name],
}));

const poolIssue = (name, received) =>
  `\`${name}\` takes a StructuredStreamPool or undefined as its first argument (received ${received}); pass limits to \`createStructuredStreamPool(limits)\`, or as \`limits\` to \`readStructured\`, and options as the second argument: \`${name}(createStructuredStreamPool(limits), { onDiagnostic })\``;
const optionsIssue = (name, received) =>
  `\`${name}\` options must be an object or undefined (received ${received})`;
const diagnosticIssue = (received) =>
  `\`onDiagnostic\` must be a function or undefined (received ${received})`;

const invalid = (adapter, message) => (error) => {
  assert.ok(error instanceof TypeError, `expected TypeError, got ${error?.name}`);
  assert.equal(error.streamfold, true);
  assert.equal(error.code, "INVALID_OPTIONS");
  assert.equal(error.adapter, adapter);
  assert.equal(error.message, message);
  return true;
};

test("the factory list covers every adapter subpath export", async () => {
  const { exports } = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  );
  const subpaths = Object.keys(exports)
    .filter((key) => key !== "." && key !== "./testing")
    .map((key) => key.slice(2));
  assert.deepEqual([...modules.keys()].sort(), subpaths.sort());
  for (const subpath of subpaths) {
    const module = await import(`streamfold/${subpath}`);
    const listed = factories.filter(([path]) => path === subpath).map(([, name]) => name);
    const found = Object.keys(module).filter(
      (key) => typeof module[key] === "function" && !otherFunctions.has(key),
    );
    assert.deepEqual(found.sort(), listed.sort(), `streamfold/${subpath}`);
    assert.ok(listed.some((name) => module[name] === module.createStructuredStream));
  }
});

test("options passed where the pool goes throw INVALID_OPTIONS at the factory call", () => {
  for (const { name, adapter, factory } of resolved) {
    for (const misplaced of [
      { limits: { maxBytes: 1024 } },
      { maxBytes: 1024 },
      { onDiagnostic() {} },
    ]) {
      assert.throws(() => factory(misplaced), invalid(adapter, poolIssue(name, "an object")));
    }
    for (const [pool, received] of [
      [null, "null"],
      ["pool", '"pool"'],
      [createStructuredStreamPool, "a function"],
      [[], "an array"],
    ]) {
      assert.throws(() => factory(pool), invalid(adapter, poolIssue(name, received)));
    }
  }
});

test("options that are not an object, or a non-function onDiagnostic, throw INVALID_OPTIONS", () => {
  for (const { name, adapter, factory } of resolved) {
    for (const [options, received] of [
      [5, "5"],
      [null, "null"],
      [[], "an array"],
      [() => {}, "a function"],
    ]) {
      assert.throws(
        () => factory(undefined, options),
        invalid(adapter, optionsIssue(name, received)),
      );
    }
    for (const [onDiagnostic, received] of [
      ["log", '"log"'],
      [null, "null"],
      [{}, "an object"],
    ]) {
      assert.throws(
        () => factory(createStructuredStreamPool(), { onDiagnostic }),
        invalid(adapter, diagnosticIssue(received)),
      );
    }
  }
});

test("one INVALID_OPTIONS error reports a bad pool and bad options together", () => {
  for (const { name, adapter, factory } of resolved) {
    assert.throws(
      () => factory({ maxBytes: 1024 }, 5),
      invalid(adapter, `${poolIssue(name, "an object")}; ${optionsIssue(name, "5")}`),
    );
    assert.throws(
      () => factory("pool", { onDiagnostic: "log" }),
      invalid(adapter, `${poolIssue(name, '"pool"')}; ${diagnosticIssue('"log"')}`),
    );
  }
});

test("undefined arguments, pools, and options with other keys still create integrations", () => {
  for (const { factory } of resolved) {
    for (const args of [
      [],
      [undefined, undefined],
      [undefined, {}],
      [undefined, { onDiagnostic: undefined }],
      [createStructuredStreamPool({ maxBytes: 1024 }), { onDiagnostic() {} }],
      // Other keys stay ignored, as they are for pool and scanner options.
      [createStructuredStreamPool(), { onDiagnostic() {}, label: "run-1" }],
    ]) {
      factory(...args).dispose?.();
    }
  }
});

test("a pool from another copy of the package is accepted", async () => {
  const { anthropic } = modules.get("anthropic");
  const copy = await import(new URL("./index.js?copy", import.meta.url).href);
  const pool = copy.createStructuredStreamPool({ maxBytes: 1024 });
  assert.notEqual(copy.StructuredStreamPool, StructuredStreamPool);
  assert.ok(!(pool instanceof StructuredStreamPool));

  const stream = anthropic(pool);
  stream.pushAll({
    type: "content_block_start",
    index: 0,
    content_block: { type: "tool_use", id: "call", input: {} },
  });
  stream.pushAll({
    type: "content_block_delta",
    index: 0,
    delta: { type: "input_json_delta", partial_json: '{"city":"Paris"}' },
  });
  stream.pushAll({ type: "content_block_stop", index: 0 });
  const [complete] = stream.pushAll({ type: "message_delta", delta: { stop_reason: "tool_use" } });
  assert.deepEqual(complete.value, { city: "Paris" });
});

test("a non-function onDiagnostic fails the managed reader before it reads an event", async () => {
  const { anthropic } = modules.get("anthropic");
  let pulled = false;
  const events = {
    [Symbol.iterator]() {
      pulled = true;
      return [][Symbol.iterator]();
    },
  };
  await assert.rejects(
    async () => {
      for await (const _ of readStructured(events, { integration: anthropic, onDiagnostic: "log" }));
    },
    invalid(undefined, diagnosticIssue('"log"')),
  );
  assert.equal(pulled, false);
});
