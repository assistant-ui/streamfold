import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import OpenAI from "openai";
import { readToolInputs } from "./openai-chat-completions.mjs";

const chunk = (tool_calls = [], finish_reason = null) => ({
  id: "chatcmpl_fixture",
  object: "chat.completion.chunk",
  created: 1,
  model: "fixture",
  choices: [{ index: 0, delta: { tool_calls }, finish_reason, logprobs: null }],
});
const first = chunk([
  {
    index: 0,
    id: "call_weather",
    type: "function",
    function: { name: "weather", arguments: '{"city":"Pa' },
  },
  {
    index: 1,
    id: "call_time",
    type: "function",
    function: { name: "time", arguments: '{"zone":' },
  },
]);
const last = (reason = "tool_calls") =>
  chunk(
    [
      { index: 1, function: { arguments: '"UTC"}' } },
      { index: 0, function: { arguments: 'ris"}' } },
    ],
    reason,
  );
const request = {
  model: "fixture",
  stream: true,
  messages: [{ role: "user", content: "Weather?" }],
  tools: [
    {
      type: "function",
      function: { name: "weather", parameters: { type: "object" } },
    },
  ],
};
const encode = (events) =>
  events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");

test("Chat Completions example consumes the real SDK over local HTTP with fragmented SSE", async () => {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    requests.push({ url: req.url, body: JSON.parse(body) });
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const sse =
      encode([
        first,
        last(),
        { ...chunk(), choices: [], usage: { total_tokens: 12 } },
      ]) + "data: [DONE]\n\n";
    for (let offset = 0; offset < sse.length; offset += 7)
      res.write(sse.slice(offset, offset + 7));
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const client = new OpenAI({
      apiKey: "fixture",
      baseURL: `http://127.0.0.1:${server.address().port}/v1`,
    });
    const source = await client.chat.completions.create(request);
    const updates = [];
    for await (const update of readToolInputs(source)) updates.push(update);
    assert.equal(requests[0].url, "/v1/chat/completions");
    assert.deepEqual(requests[0].body, request);
    assert.deepEqual(
      updates
        .filter(({ type }) => type === "complete")
        .map(({ id, value }) => [id, value]),
      [
        ["call_weather", { city: "Paris" }],
        ["call_time", { zone: "UTC" }],
      ],
    );
    assert.deepEqual(
      updates.find(({ type }) => type === "update").partialValue,
      { city: "Pa" },
    );
    assert.ok(Object.isFrozen(updates.at(-1).value));
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test("Chat Completions SDK accepts null ids and null arguments from compatible servers", async () => {
  const sse =
    encode([
      chunk([
        {
          index: 0,
          id: "call_weather",
          type: "function",
          function: { name: "weather", arguments: null },
        },
        {
          index: 1,
          id: "call_time",
          type: "function",
          function: { name: "time", arguments: '{"zone":' },
        },
      ]),
      chunk([
        { index: 0, id: null, function: { name: null, arguments: '{"city":"Pa' } },
        { index: 1, id: "", function: { arguments: null } },
      ]),
      chunk(
        [
          { index: 0, id: "", function: { arguments: 'ris"}' } },
          { index: 1, id: null, function: { arguments: '"UTC"}' } },
        ],
        "tool_calls",
      ),
    ]) + "data: [DONE]\n\n";
  const client = new OpenAI({
    apiKey: "fixture",
    fetch: async () =>
      new Response(sse, { headers: { "Content-Type": "text/event-stream" } }),
  });
  const source = await client.chat.completions.create(request);
  const completed = [];
  for await (const update of readToolInputs(source))
    if (update.type === "complete") completed.push([update.id, update.value]);
  assert.deepEqual(completed, [
    ["call_weather", { city: "Paris" }],
    ["call_time", { zone: "UTC" }],
  ]);
});

for (const [label, firstType, nextType] of [
  ["every chunk", null, null],
  ["the first chunk only", null, undefined],
  ["a continuation only", "function", null],
]) {
  test(`Chat Completions SDK treats type: null on ${label} like an omitted type`, async () => {
    const withType = (tool, type) => (type === undefined ? tool : { ...tool, type });
    const sse =
      encode([
        chunk([
          withType(
            { index: 0, id: "call_weather", function: { name: "weather", arguments: '{"city":"Pa' } },
            firstType,
          ),
        ]),
        chunk([withType({ index: 0, function: { arguments: 'ris"}' } }, nextType)], "tool_calls"),
      ]) + "data: [DONE]\n\n";
    const client = new OpenAI({
      apiKey: "fixture",
      fetch: async () =>
        new Response(sse, { headers: { "Content-Type": "text/event-stream" } }),
    });
    const source = await client.chat.completions.create(request);
    const updates = [];
    for await (const update of readToolInputs(source)) updates.push(update);
    assert.deepEqual(
      updates.map(({ type, id }) => [type, id]),
      [
        ["start", "call_weather"],
        ["update", "call_weather"],
        ["update", "call_weather"],
        ["complete", "call_weather"],
      ],
    );
    assert.deepEqual(updates.at(-1).value, { city: "Paris" });
  });
}

// Tool-call shapes from servers that omit `index`, or that fill it per chunk.
// None were recorded live for these tests: each fixture names where its shape
// comes from, and the chunk envelope (id, created, model) is synthetic.
const compatible = (tool_calls, finish_reason = null) => ({
  ...chunk(tool_calls, finish_reason),
  choices: [{ index: 0, delta: { role: "assistant", tool_calls }, finish_reason }],
});
const weather = (id, args) => ({
  id,
  type: "function",
  function: { name: "get_current_weather", arguments: args },
});
const readCompatible = async (events) => {
  const sse = encode(events) + "data: [DONE]\n\n";
  const client = new OpenAI({
    apiKey: "fixture",
    fetch: async () =>
      new Response(sse, { headers: { "Content-Type": "text/event-stream" } }),
  });
  const source = await client.chat.completions.create(request);
  const completed = [];
  for await (const update of readToolInputs(source))
    if (update.type === "complete") completed.push([update.id, update.value]);
  return completed;
};

for (const { server, events, completed } of [
  {
    server: "Gemini calls without an index",
    source:
      "gemini-2.0-flash-exp delta quoted in https://discuss.ai.google.dev/t/59886 (no index, id \"0\"); " +
      "finish_reason stop with tool calls as in https://discuss.ai.google.dev/t/58174",
    events: [
      compatible(
        [weather("0", '{"location":"Miami","unit":"fahrenheit"}')],
        "stop",
      ),
    ],
    completed: [["0", { location: "Miami", unit: "fahrenheit" }]],
  },
  {
    server: "parallel Gemini calls without an index",
    source:
      "not recorded: the same per-call shape twice in one delta, as vercel/ai's openai-compatible " +
      "chunk schema allows (`index: z.number().nullish(), //google does not send index`)",
    events: [
      compatible(
        [
          weather("call_miami", '{"location":"Miami"}'),
          weather("call_paris", '{"location":"Paris"}'),
        ],
        "stop",
      ),
    ],
    completed: [
      ["call_miami", { location: "Miami" }],
      ["call_paris", { location: "Paris" }],
    ],
  },
  {
    server: "Fireworks calls without an index",
    source:
      "schema only, low confidence: DeltaMessage.tool_calls items in https://docs.fireworks.ai/api-reference/post-chatcompletions " +
      "have no index, a nullable id, and type defaulting to function; the function-calling guide's code still reads tool_call.index",
    events: [
      compatible([weather("call_fw", '{"location":')]),
      compatible([{ id: null, type: "function", function: { name: null, arguments: '"Miami"}' } }]),
      compatible([], "tool_calls"),
    ],
    completed: [["call_fw", { location: "Miami" }]],
  },
  {
    server: "Cerebras calls with a null index",
    source:
      "types only: @cerebras/cerebras_cloud_sdk 1.92.0 ChatChunkResponse.Choice.Delta.ToolCall has " +
      "`index?: number | null`, `id?: string | null`, and `type: 'function'`",
    events: [
      compatible([{ ...weather("call_cb", '{"location":'), index: null }]),
      compatible([{ index: null, id: null, type: "function", function: { arguments: '"Miami"}' } }]),
      compatible([], "tool_calls"),
    ],
    completed: [["call_cb", { location: "Miami" }]],
  },
  {
    server: "LiteLLM calls numbered from 0 in every chunk",
    source:
      "litellm/types/utils.py lines 1709-1727 at 5da7b23: a missing index becomes 0, 1, ... within each chunk, " +
      "and a missing type becomes function, so one whole call per chunk arrives as index 0 with a new id",
    events: [
      compatible([{ index: 0, ...weather("call_miami", '{"location":"Miami"}') }]),
      compatible([{ index: 0, ...weather("call_paris", '{"location":"Paris"}') }]),
      compatible([], "tool_calls"),
    ],
    completed: [
      ["call_miami", { location: "Miami" }],
      ["call_paris", { location: "Paris" }],
    ],
  },
]) {
  test(`Chat Completions SDK reads ${server}`, async () => {
    assert.deepEqual(await readCompatible(events), completed);
  });
}

for (const { server, events, message } of [
  {
    server: "a Gemini call with an empty id and no index",
    source:
      "id \"\" with no index reported for gemini-2.5-pro-exp-03-25 in https://discuss.ai.google.dev/t/77073",
    events: [compatible([weather("", '{"location":"Miami"}')], "stop")],
    message: /missing its id/,
  },
  {
    server: "a LiteLLM index reused before the earlier call is complete",
    source:
      "LiteLLM's per-chunk index (utils.py lines 1709-1727 at 5da7b23) applied to an upstream that starts a call before the previous one's JSON closes",
    events: [
      compatible([{ index: 0, ...weather("call_miami", '{"location":') }]),
      compatible([{ index: 0, ...weather("call_paris", '"Paris"}') }]),
      compatible([], "tool_calls"),
    ],
    message: /id changed from call_miami to call_paris/,
  },
  {
    server: "a Fireworks continuation while two calls are open",
    source: "Fireworks' index-less delta schema with an id-less continuation while two calls are incomplete",
    events: [
      compatible([weather("call_miami", '{"location":'), weather("call_paris", '{"location":')]),
      compatible([{ id: null, type: "function", function: { name: null, arguments: '"Miami"}' } }]),
      compatible([], "tool_calls"),
    ],
    message: /no index or id while calls call_miami, call_paris are open/,
  },
]) {
  test(`Chat Completions SDK fails closed on ${server}`, async () => {
    await assert.rejects(readCompatible(events), (error) => {
      assert.equal(error.code, "INTEGRATION_ERROR");
      assert.match(error.message, message);
      return true;
    });
  });
}

for (const mode of [
  "length",
  "content_filter",
  "truncated",
  "provider-error",
  "malformed",
  "break",
  "abort",
]) {
  test(`Chat Completions SDK ${mode} closes the source without a completed tool`, async () => {
    const controller = new AbortController();
    let cancelled = false;
    const events = [first];
    if (mode === "length" || mode === "content_filter") events.push(last(mode));
    if (mode === "provider-error")
      events.push({
        error: { message: "fixture failure", type: "server_error" },
      });
    if (mode === "malformed")
      events.push(
        chunk([{ index: 0, function: { arguments: '"]' } }], "tool_calls"),
      );
    const body = new ReadableStream({
      start(sink) {
        sink.enqueue(
          new TextEncoder().encode(
            encode(events) + (mode === "truncated" ? "data: [DONE]\n\n" : ""),
          ),
        );
        if (mode === "truncated") sink.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    const client = new OpenAI({
      apiKey: "fixture",
      fetch: async () =>
        new Response(body, {
          headers: { "Content-Type": "text/event-stream" },
        }),
    });
    const source = await client.chat.completions.create(request, {
      signal: controller.signal,
    });
    const completed = [];
    const run = async () => {
      for await (const update of readToolInputs(source, {
        signal: controller.signal,
      })) {
        if (mode === "break") break;
        if (mode === "abort") controller.abort();
        if (update.type === "complete") completed.push(update.value);
      }
    };
    if (mode === "break") await run();
    else
      await assert.rejects(
        run,
        mode === "abort"
          ? { name: "AbortError" }
          : /finish_reason|fixture failure|closing/i,
      );
    assert.deepEqual(completed, []);
    if (mode !== "truncated") assert.equal(cancelled, true);
  });
}
