import assert from "node:assert/strict";
import test from "node:test";
import { createStructuredStreamPool, readStructured } from "./index.js";
import { mistralChat } from "./mistral.js";
import { openAIChatCompletions } from "./openai.js";
import { openAIAgents } from "./openai-agents.js";
import { openRouter } from "./openrouter.js";

const chunk = (tools = [], reason = null, index = 0) => ({
  choices: [{ index, delta: { tool_calls: tools }, finish_reason: reason }],
});
const camelChunk = (tools = [], reason = null) => ({
  choices: [{ index: 0, delta: { toolCalls: tools }, finishReason: reason }],
});
const sharedChatAdapters = [
  ["openAIChatCompletions", openAIChatCompletions, chunk],
  [
    "openAIAgents",
    openAIAgents,
    (tools, reason) => ({
      type: "raw_model_stream_event",
      source: "openai-chat-completions",
      data: { type: "model", event: chunk(tools, reason) },
    }),
  ],
  ["openRouter", openRouter, camelChunk],
  ["mistralChat", mistralChat, (tools, reason) => ({ data: camelChunk(tools, reason) })],
];
const start = (id, text = "", index = 0) => ({
  index,
  id,
  type: "function",
  function: { name: "weather", arguments: text },
});
const delta = (text, index = 0) => ({ index, function: { arguments: text } });

for (const snapshots of ["live", "immutable"]) {
  test(`Chat Completions preserves every interleaved ${snapshots} tool update`, () => {
    const pool = createStructuredStreamPool({ snapshots });
    const stream = openAIChatCompletions(pool);
    const first = stream.pushAll(
      chunk([start("a", '{"city":"Pa'), start("b", "[", 1)]),
    );
    assert.deepEqual(
      first.map(({ type, id }) => [type, id]),
      [
        ["start", "a"],
        ["update", "a"],
        ["start", "b"],
        ["update", "b"],
      ],
    );
    const previous = first[1].partialValue;
    stream.pushAll(chunk([start("c", "42")], null, 1));
    const updates = stream.pushAll(
      chunk([delta('ris"}'), delta("1,2]", 1)], "tool_calls"),
    );
    assert.deepEqual(
      updates.map(({ type, id }) => [type, id]),
      [
        ["update", "a"],
        ["update", "b"],
        ["complete", "a"],
        ["complete", "b"],
      ],
    );
    assert.equal(pool.size, 1);
    assert.deepEqual(
      stream.pushAll(chunk([], "stop", 1)).map(({ value }) => value),
      [42],
    );
    assert.deepEqual(
      stream.finish().map(({ id, value }) => [id, value]),
      [
        ["a", { city: "Paris" }],
        ["b", [1, 2]],
        ["c", 42],
      ],
    );
    assert.equal(pool.size, 0);
    if (snapshots === "immutable") {
      assert.deepEqual(previous, { city: "Pa" });
      assert.ok(Object.isFrozen(updates[2].value));
    }
  });

  test(`Chat Completions does not finalize ${snapshots} input at truncated EOF`, () => {
    for (const text of ["{}", '{"city":"Pa', ""]) {
      const pool = createStructuredStreamPool({ snapshots });
      const stream = openAIChatCompletions(pool);
      stream.pushAll(chunk([start("a", text)]));
      assert.throws(() => stream.finish(), /finish_reason/);
      assert.equal(pool.size, 0);
    }
  });

  test(`Chat Completions rejects failed ${snapshots} choices and releases all parsers`, () => {
    for (const reason of [
      "length",
      "content_filter",
      "function_call",
      "unknown",
    ]) {
      const pool = createStructuredStreamPool({ snapshots });
      const diagnostics = [];
      const stream = openAIChatCompletions(pool, {
        onDiagnostic: (d) => diagnostics.push(d),
      });
      stream.pushAll(chunk([start("a", "{}"), start("b", "{}", 1)]));
      let failure;
      assert.throws(
        () => stream.pushAll(chunk([], reason)),
        (error) => {
          failure = error;
          assert.equal(error.code, "INTEGRATION_ERROR");
          assert.equal(error.adapter, "openai-chat-completions");
          assert.match(error.message, new RegExp(reason));
          return true;
        },
      );
      assert.equal(pool.size, 0);
      assert.throws(
        () => stream.pushAll(chunk()),
        (error) => error === failure,
      );
      assert.throws(
        () => stream.finish(),
        (error) => error === failure,
      );
      assert.deepEqual(
        diagnostics.map(({ code }) => code),
        ["STREAM_ERROR"],
      );
    }
  });
}

test("Chat Completions ignores text, usage, and non-JSON custom tool input", () => {
  const diagnostics = [];
  const stream = openAIChatCompletions(undefined, {
    onDiagnostic: (d) => diagnostics.push(d),
  });
  for (const event of [
    {
      choices: [{ index: 0, delta: { content: "hello" }, finish_reason: null }],
    },
    chunk([
      { index: 0, id: "custom", type: "custom", custom: { input: "not json" } },
    ]),
    chunk([{ index: 0, custom: { input: "still not json" } }], "tool_calls"),
    { choices: [], usage: { total_tokens: 12 } },
  ])
    assert.deepEqual(stream.pushAll(event), []);
  assert.deepEqual(stream.finish(), []);
  assert.deepEqual(
    diagnostics.map(({ code }) => code),
    ["NO_TOOL_EVENTS"],
  );
});

test("Chat Completions handles multiple choices in one chunk and duplicate endings", () => {
  const stream = openAIChatCompletions();
  const events = [
    chunk([start("a", "{}")], "tool_calls"),
    chunk([start("b", "[]")], "stop", 1),
  ];
  const updates = stream.pushAll({
    choices: events.flatMap(({ choices }) => choices),
  });
  assert.deepEqual(
    updates.filter(({ type }) => type === "complete").map(({ id }) => id),
    ["a", "b"],
  );
  assert.deepEqual(stream.pushAll(chunk([], "tool_calls")), []);
  assert.deepEqual(stream.finish(), stream.finish());
  assert.equal(stream.finish().length, 2);
});

test("Chat Completions rejects ambiguous tool identities and unsupported legacy function calls", () => {
  for (const event of [
    chunk([delta("{}")]),
    chunk([start("", "{}")]),
    chunk([start("a", "{}", -1)]),
    chunk([start("a", "{}")], null, -1),
    { choices: [{ index: 0, delta: { function_call: { arguments: "{}" } } }] },
  ]) {
    const pool = createStructuredStreamPool();
    const stream = openAIChatCompletions(pool);
    assert.throws(() => stream.pushAll(event), { code: "INTEGRATION_ERROR" });
    assert.equal(pool.size, 0);
  }
  for (const event of [
    chunk([start("b")]),
    chunk([start("a", "", 1)]),
    chunk([start("a")], null, 1),
  ]) {
    const pool = createStructuredStreamPool();
    const stream = openAIChatCompletions(pool);
    // `a` is incomplete: a new id at its index may only replace a complete call.
    stream.pushAll(chunk([start("a", "{")]));
    assert.throws(() => stream.pushAll(event), /id/);
    assert.equal(pool.size, 0);
  }
  const stream = openAIChatCompletions();
  stream.pushAll(chunk([start("a", "{}")], "tool_calls"));
  assert.throws(() => stream.pushAll(chunk([start("b", "{}")])), /finished/);
});

test("Chat Completions treats null or empty continuation ids as omitted and null arguments as no fragment", async () => {
  const read = async (chunks) => {
    const updates = [];
    for await (const { type, id, partialValue, value } of readStructured(chunks, {
      integration: openAIChatCompletions,
      limits: { snapshots: "immutable" },
    }))
      updates.push([type, id, type === "complete" ? value : partialValue]);
    return updates;
  };
  const named = (id, text) => ({
    index: 0,
    id,
    type: "function",
    function: { name: "weather", arguments: text },
  });
  for (const id of [null, "", undefined])
    assert.deepEqual(
      await read([
        chunk([named("call_weather", '{"city":')]),
        chunk([{ index: 0, id, function: { arguments: '"Paris"}' } }]),
        chunk([], "tool_calls"),
      ]),
      [
        ["start", "call_weather", undefined],
        ["update", "call_weather", {}],
        ["update", "call_weather", { city: "Paris" }],
        ["complete", "call_weather", { city: "Paris" }],
      ],
    );
  assert.deepEqual(
    await read([
      chunk([named("call_weather", null)]),
      chunk([{ index: 0, id: null, function: { arguments: '{"city":' } }]),
      chunk([{ index: 0, id: "", function: { name: null, arguments: null } }]),
      chunk([{ index: 0, function: { arguments: '"Paris"}' } }], "tool_calls"),
    ]),
    [
      ["start", "call_weather", undefined],
      ["update", "call_weather", {}],
      ["update", "call_weather", { city: "Paris" }],
      ["complete", "call_weather", { city: "Paris" }],
    ],
  );
});

test("Chat Completions still rejects changed, missing, and reused ids from compatible servers", async () => {
  const named = (id, text = "{}", index = 0) => ({
    index,
    id,
    type: "function",
    function: { name: "weather", arguments: text },
  });
  for (const [chunks, message] of [
    [[chunk([named("call_1", "")]), chunk([named("call_2", "{}")])], /id changed/],
    [[chunk([named(null)])], /missing its id/],
    [[chunk([named("")])], /missing its id/],
    [[chunk([named(undefined)])], /missing its id/],
    [[chunk([named("call_1")]), chunk([named("call_1", "{}", 1)])], /reused/],
  ]) {
    let pool;
    await assert.rejects(
      async () => {
        for await (const _ of readStructured(chunks, {
          integration: (ownedPool, options) => {
            pool = ownedPool;
            return openAIChatCompletions(ownedPool, options);
          },
        }));
      },
      (error) => {
        assert.equal(error.code, "INTEGRATION_ERROR");
        assert.match(error.message, message);
        return true;
      },
    );
    assert.equal(pool.size, 0);
  }
});

for (const [name, integration, frame] of sharedChatAdapters) {
  const read = async (frames) => {
    const updates = [];
    const diagnostics = [];
    for await (const { type, id, partialValue, value } of readStructured(frames, {
      integration,
      limits: { snapshots: "immutable" },
      onDiagnostic: ({ code }) => diagnostics.push(code),
    }))
      updates.push([type, id, type === "complete" ? value : partialValue]);
    return { updates, diagnostics };
  };
  const withType = (tool, type) => (type === undefined ? tool : { ...tool, type });
  const first = (type) =>
    withType(
      { index: 0, id: "call_weather", function: { name: "weather", arguments: '{"city":' } },
      type,
    );
  const next = (type) => withType({ index: 0, function: { arguments: '"Paris"}' } }, type);

  for (const [label, firstType, nextType] of [
    ["every chunk", null, null],
    ["the first chunk only", null, undefined],
    ["a continuation only", "function", null],
  ])
    test(`${name} treats type: null on ${label} like an omitted type`, async () => {
      assert.deepEqual(
        await read([frame([first(firstType)]), frame([next(nextType)]), frame([], "tool_calls")]),
        {
          updates: [
            ["start", "call_weather", undefined],
            ["update", "call_weather", {}],
            ["update", "call_weather", { city: "Paris" }],
            ["complete", "call_weather", { city: "Paris" }],
          ],
          diagnostics: [],
        },
      );
    });

  test(`${name} still skips custom and other non-function tool types`, async () => {
    assert.deepEqual(
      await read([
        frame([
          first(null),
          { index: 1, id: "call_custom", type: "custom", custom: { name: "shell", input: "ls" } },
          {
            index: 2,
            id: "call_other",
            type: "other",
            function: { name: "weather", arguments: "{}" },
          },
        ]),
        frame([next(null), { index: 1, type: "custom", custom: { input: " -la" } }]),
        frame([{ index: 1, custom: { input: " /" } }], "tool_calls"),
      ]),
      {
        updates: [
          ["start", "call_weather", undefined],
          ["update", "call_weather", {}],
          ["update", "call_weather", { city: "Paris" }],
          ["complete", "call_weather", { city: "Paris" }],
        ],
        diagnostics: [],
      },
    );
    for (const later of [
      { index: 0, type: "custom", custom: { input: '"Paris"}' } },
      { index: 0, type: null, custom: { input: '"Paris"}' } },
      { index: 0, type: "other", function: { arguments: '"Paris"}' } },
    ]) {
      let pool;
      await assert.rejects(
        async () => {
          for await (const _ of readStructured([frame([first(null)]), frame([later])], {
            integration: (ownedPool, options) => {
              pool = ownedPool;
              return integration(ownedPool, options);
            },
          }));
        },
        (error) => {
          assert.equal(error.code, "INTEGRATION_ERROR");
          assert.match(error.message, /tool type changed/);
          return true;
        },
      );
      assert.equal(pool.size, 0);
    }
  });
}

// Shapes from servers that omit `index`, or number every chunk's calls from 0.
// The examples tests run the sourced fixtures through the real openai decoder.
for (const [name, integration, frame] of sharedChatAdapters) {
  const read = async (frames) => {
    let pool;
    const updates = [];
    try {
      for await (const { type, id, partialValue, value } of readStructured(frames, {
        integration: (ownedPool, options) => {
          pool = ownedPool;
          return integration(ownedPool, options);
        },
        limits: { snapshots: "immutable" },
      }))
        updates.push([type, id, type === "complete" ? value : partialValue]);
    } catch (error) {
      return { updates, error, pool };
    }
    return { updates, pool };
  };
  const call = (id, text, index) => ({
    ...(index === undefined ? {} : { index }),
    id,
    type: "function",
    function: { name: "weather", arguments: text },
  });
  const more = (text) => ({ function: { arguments: text } });

  test(`${name} reads whole calls without an index, as Gemini sends them`, async () => {
    const { updates, error, pool } = await read([
      frame(
        [call("call_paris", '{"city":"Paris"}'), call("call_addis", '{"city":"Addis Ababa"}')],
        "stop",
      ),
    ]);
    assert.equal(error, undefined);
    assert.deepEqual(updates, [
      ["start", "call_paris", undefined],
      ["update", "call_paris", { city: "Paris" }],
      ["start", "call_addis", undefined],
      ["update", "call_addis", { city: "Addis Ababa" }],
      ["complete", "call_paris", { city: "Paris" }],
      ["complete", "call_addis", { city: "Addis Ababa" }],
    ]);
    assert.equal(pool.size, 0);
  });

  test(`${name} continues the latest open call when a chunk has no index or id`, async () => {
    const { updates, error } = await read([
      frame([call("call_paris", '{"city":"Paris"}'), call("call_rome", '{"city":')]),
      frame([more('"Ro')]),
      frame([{ index: null, id: null, type: "function", function: { name: null, arguments: 'me"}' } }]),
      frame([], "tool_calls"),
    ]);
    assert.equal(error, undefined);
    assert.deepEqual(updates, [
      ["start", "call_paris", undefined],
      ["update", "call_paris", { city: "Paris" }],
      ["start", "call_rome", undefined],
      ["update", "call_rome", {}],
      ["update", "call_rome", { city: "Ro" }],
      ["update", "call_rome", { city: "Rome" }],
      ["complete", "call_paris", { city: "Paris" }],
      ["complete", "call_rome", { city: "Rome" }],
    ]);
  });

  test(`${name} finishes a complete call when a new id reuses its index, as LiteLLM numbers them`, async () => {
    const { updates, error } = await read([
      frame([call("call_paris", '{"city":"Paris"}', 0)]),
      frame([call("call_addis", '{"city":"Addis Ababa"}', 0)]),
      frame([], "tool_calls"),
    ]);
    assert.equal(error, undefined);
    assert.deepEqual(updates, [
      ["start", "call_paris", undefined],
      ["update", "call_paris", { city: "Paris" }],
      ["complete", "call_paris", { city: "Paris" }],
      ["start", "call_addis", undefined],
      ["update", "call_addis", { city: "Addis Ababa" }],
      ["complete", "call_addis", { city: "Addis Ababa" }],
    ]);
  });

  test(`${name} continues a reused index's new call when a chunk has no index or id`, async () => {
    const { updates, error } = await read([
      frame([call("call_paris", '{"city":"Paris"}', 0)]),
      frame([call("call_addis", '{"city":', 0)]),
      frame([more('"Addis Ababa"}')]),
      frame([], "tool_calls"),
    ]);
    assert.equal(error, undefined);
    assert.deepEqual(updates, [
      ["start", "call_paris", undefined],
      ["update", "call_paris", { city: "Paris" }],
      ["complete", "call_paris", { city: "Paris" }],
      ["start", "call_addis", undefined],
      ["update", "call_addis", {}],
      ["update", "call_addis", { city: "Addis Ababa" }],
      ["complete", "call_addis", { city: "Addis Ababa" }],
    ]);
  });

  test(`${name} fails closed instead of mixing two calls' arguments`, async () => {
    const opened = (id, value) => [
      ["start", id, undefined],
      ["update", id, value],
    ];
    for (const [label, frames, message, before] of [
      [
        "id-less chunk while two calls are incomplete",
        [frame([call("a", '{"city":'), call("b", '{"city":')]), frame([more('"Paris"}')])],
        /no index or id while calls a, b are open/,
        [...opened("a", {}), ...opened("b", {})],
      ],
      [
        "id-less chunk while an earlier call is incomplete",
        [frame([call("a", '{"city":'), call("b", '{"city":"Rome"}')]), frame([more('"Paris"}')])],
        /no index or id while calls a, b are open/,
        [...opened("a", {}), ...opened("b", { city: "Rome" })],
      ],
      [
        "named call with no id or index while a call is open",
        [frame([call("a", '{"city":')]), frame([call(null, '{"city":"Rome"}')])],
        /weather has no id or index/,
        opened("a", {}),
      ],
      [
        "id-less text after the open call is complete",
        [frame([call("a", '{"city":"Paris"}')]), frame([more('{"city":"Rome"}')])],
        /after tool call a was complete/,
        opened("a", { city: "Paris" }),
      ],
      [
        "repeated id without an index after its call is complete",
        [frame([call("0", '{"city":"Paris"}')]), frame([call("0", '{"city":"Rome"}')])],
        /after tool call 0 was complete/,
        opened("0", { city: "Paris" }),
      ],
      [
        "first chunk with an empty id and no index",
        [frame([call("", '{"city":"Paris"}')])],
        /missing its id/,
        [],
      ],
      [
        "new id at an index whose call is incomplete",
        [frame([call("a", '{"city":', 0)]), frame([call("b", '"Paris"}', 0)])],
        /id changed from a to b at index 0/,
        opened("a", {}),
      ],
      [
        "new id at an index whose call is an unfinished number",
        [frame([call("a", "42", 0)]), frame([call("b", "{}", 0)])],
        /id changed from a to b/,
        opened("a", 42),
      ],
      [
        "new id at a complete call's index that reuses another call's id",
        [frame([call("a", "{}", 0), call("b", "{}", 1)]), frame([call("b", "{}", 0)])],
        /reused/,
        [...opened("a", {}), ...opened("b", {})],
      ],
    ]) {
      const { updates, error, pool } = await read(frames);
      assert.equal(error?.code, "INTEGRATION_ERROR", label);
      assert.match(error.message, message, label);
      assert.deepEqual(updates, before, label);
      assert.equal(pool.size, 0, label);
    }
  });
}

test("mistralChat finishes an object-argument call when the SDK's default index 0 repeats", async () => {
  // The Mistral SDK fills a missing `index` with 0, so separate calls share it.
  const frame = (tools, reason = null) => ({ data: camelChunk(tools, reason) });
  const call = (id, city) => ({
    index: 0,
    id,
    type: "function",
    function: { name: "weather", arguments: { city } },
  });
  const updates = [];
  for await (const { type, id, value } of readStructured(
    [frame([call("call_paris", "Paris")]), frame([call("call_rome", "Rome")]), frame([], "tool_calls")],
    { integration: mistralChat },
  ))
    updates.push([type, id, value]);
  assert.deepEqual(updates, [
    ["start", "call_paris", undefined],
    ["complete", "call_paris", { city: "Paris" }],
    ["start", "call_rome", undefined],
    ["complete", "call_rome", { city: "Rome" }],
  ]);
});

test("Chat Completions keeps strict JSON and pool limits", () => {
  for (const [limits, text, code] of [
    [{}, "", "EMPTY_INPUT"],
    [{}, "{]", "MISMATCHED_CLOSING"],
    [{}, '{"city":"Pa', "INCOMPLETE_JSON"],
    [{ maxBytes: 4 }, '"long"', "MAX_BYTES_EXCEEDED"],
    [{ maxDepth: 1 }, "[[]]", "MAX_DEPTH_EXCEEDED"],
  ]) {
    const pool = createStructuredStreamPool(limits);
    const stream = openAIChatCompletions(pool);
    assert.throws(
      () => stream.pushAll(chunk([start("a", text)], "tool_calls")),
      (error) => {
        assert.equal(error.code, code);
        return true;
      },
    );
    assert.equal(pool.size, 0);
  }
});

test("Chat Completions preserves provider errors and legacy push returns the final update", () => {
  const pool = createStructuredStreamPool();
  const stream = openAIChatCompletions(pool);
  assert.deepEqual(
    stream.push(chunk([start("a", "{}")], "tool_calls")).value,
    {},
  );
  stream.push(chunk([start("b", "{")], null, 1));
  const failure = new Error("provider failed");
  assert.throws(
    () => stream.push({ error: failure }),
    (error) => error === failure,
  );
  assert.equal(pool.size, 0);
});

test("Chat Completions reads a chunk with a null error as a normal chunk", () => {
  const stream = openAIChatCompletions();
  assert.deepEqual(
    stream.pushAll({ error: null, ...chunk([start("a", '{"x":1}')]) }).map(({ type, id }) => [type, id]),
    [["start", "a"], ["update", "a"]],
  );
  const [completion] = stream.pushAll({ error: null, ...chunk([], "tool_calls") });
  assert.equal(completion.type, "complete");
  assert.deepEqual(completion.value, { x: 1 });
});

test("managed Chat Completions closes sources and disposes on cancellation and early return", async () => {
  for (const mode of ["normal", "break", "abort", "source-error"]) {
    const controller = new AbortController();
    const failure = new Error("source failed");
    let closed = false;
    let pool;
    async function* events() {
      try {
        yield chunk([start("a", '{"city":"Pa')]);
        if (mode === "source-error") throw failure;
        yield chunk([delta('ris"}')], "tool_calls");
        yield { choices: [] };
      } finally {
        closed = true;
      }
    }
    const completed = [];
    const run = async () => {
      for await (const update of readStructured(events(), {
        integration: (ownedPool, options) => {
          pool = ownedPool;
          return openAIChatCompletions(ownedPool, options);
        },
        signal: controller.signal,
      })) {
        if (mode === "break") break;
        if (mode === "abort") controller.abort();
        if (update.type === "complete") completed.push(update.value);
      }
    };
    if (mode === "abort") await assert.rejects(run, { name: "AbortError" });
    else if (mode === "source-error")
      await assert.rejects(run, (error) => error === failure);
    else await run();
    assert.equal(closed, true);
    assert.equal(pool.size, 0);
    assert.deepEqual(completed, mode === "normal" ? [{ city: "Paris" }] : []);
  }
});

test("Chat Completions enforces active-call limits without leaking parsers", () => {
  const pool = createStructuredStreamPool({ maxActiveStreams: 1 });
  const stream = openAIChatCompletions(pool);
  assert.throws(() => stream.pushAll(chunk([start("a"), start("b", "", 1)])), {
    code: "MAX_ACTIVE_STREAMS_EXCEEDED",
  });
  assert.equal(pool.size, 0);
});
