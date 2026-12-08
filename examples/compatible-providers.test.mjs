import assert from "node:assert/strict";
import test from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { DefaultChatTransport, jsonSchema, streamText, tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import OpenAI from "openai";
import { defineAdapter, readStructured } from "streamfold";
import { anthropic } from "streamfold/anthropic";
import { openAIChatCompletions } from "streamfold/openai";
import { vercelAI } from "streamfold/vercel-ai";

// Offline fixtures for the providers listed in INTEGRATIONS.md under
// "Compatible SDKs and servers". None is a recorded response; each names the
// source its shape comes from. No provider is called.

const sseBody = (frames) => {
  let cancelled = false;
  const bytes = new TextEncoder().encode(frames.join(""));
  const body = new ReadableStream({
    start(sink) {
      for (let offset = 0; offset < bytes.length; offset += 13) sink.enqueue(bytes.slice(offset, offset + 13));
      sink.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  return { body, isCancelled: () => cancelled };
};

const collect = async (source, options) => {
  const updates = [];
  try {
    for await (const update of readStructured(source, { limits: { snapshots: "immutable" }, ...options })) {
      updates.push(update);
    }
    return { updates };
  } catch (error) {
    return { updates, error };
  }
};

const completions = (updates) =>
  updates.filter(({ type }) => type === "complete").map(({ id, value }) => [id, value]);

// Anthropic fine-grained tool streaming (`eager_input_streaming: true`):
// https://platform.claude.com/docs/en/agents-and-tools/tool-use/fine-grained-tool-streaming
// The API streams tool input without validating it, so a block can close with
// cut-off or invalid JSON. The events are the ordinary Messages stream events.
const anthropicEvents = (blocks, stopReason) => [
  { type: "message_start", message: { id: "msg_fixture", type: "message", role: "assistant", content: [], model: "fixture", stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
  ...blocks.flatMap(([index, id, fragments]) => [
    { type: "content_block_start", index, content_block: { type: "tool_use", id, name: "make_file", input: {} } },
    ...fragments.map((partial_json) => ({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json } })),
    { type: "content_block_stop", index },
  ]),
  { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 9 } },
  { type: "message_stop" },
];

const anthropicStream = async (events) => {
  const { body, isCancelled } = sseBody(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`),
  );
  const client = new Anthropic({
    apiKey: "fixture",
    fetch: async () => new Response(body, { headers: { "Content-Type": "text/event-stream" } }),
  });
  const tool = {
    name: "make_file",
    eager_input_streaming: true,
    input_schema: { type: "object", properties: { filename: { type: "string" }, text: { type: "string" } } },
  };
  const source = await client.messages.create({
    model: "fixture",
    max_tokens: 64,
    tools: [tool],
    messages: [{ role: "user", content: "Write a poem to poem.txt" }],
    stream: true,
  });
  return { source, isCancelled };
};

// Mirrors the snippet in examples/README.md: keep each call's raw argument
// text, since Streamfold's parse error names the call but doesn't carry it.
async function* keepRawInputs(events, rawInputs) {
  const idsByIndex = new Map();
  for await (const event of events) {
    if (event.type === "content_block_start" && event.content_block.type === "tool_use") {
      idsByIndex.set(event.index, event.content_block.id);
      rawInputs.set(event.content_block.id, "");
    } else if (event.type === "content_block_delta" && event.delta.type === "input_json_delta") {
      const id = idsByIndex.get(event.index);
      rawInputs.set(id, rawInputs.get(id) + event.delta.partial_json);
    }
    yield event;
  }
}

test("Anthropic fine-grained streaming: input cut off at max_tokens fails with INCOMPLETE_JSON and the call id", async () => {
  const cutOff = '{"filename":"poem.txt","text":"Roses are';
  const { source, isCancelled } = await anthropicStream(
    anthropicEvents([[0, "toolu_poem", ['{"filename":"poem.txt",', '"text":"Roses are']]], "max_tokens"),
  );
  const rawInputs = new Map();
  const { updates, error } = await collect(keepRawInputs(source, rawInputs), { integration: anthropic });
  assert.equal(error?.code, "INCOMPLETE_JSON");
  assert.equal(error.id, "toolu_poem");
  assert.equal(error.eventType, "message_delta");
  assert.deepEqual(completions(updates), []);
  assert.deepEqual(updates.at(-1).partialValue, { filename: "poem.txt", text: "Roses are" });
  assert.ok(!JSON.stringify({ ...error, message: error.message }).includes("Roses"));
  assert.equal(rawInputs.get(error.id), cutOff);
  assert.equal(isCancelled(), true);
});

test("Anthropic fine-grained streaming: invalid input fails with INVALID_JSON and ends the read for later calls", async () => {
  const invalid = '{"filename":"a.txt","text":"say "hi""}';
  for (const order of ["sequential", "interleaved"]) {
    const events = order === "sequential"
      ? anthropicEvents([
        [0, "toolu_bad", ['{"filename":"a.txt",', '"text":"say "hi""}']],
        [1, "toolu_good", ['{"filename":"b.txt","text":"ok"}']],
      ], "tool_use")
      : [
        ...anthropicEvents([], "tool_use").slice(0, 1),
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_bad", name: "make_file", input: {} } },
        { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_good", name: "make_file", input: {} } },
        { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"filename":"b.txt",' } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"filename":"a.txt",' } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '"text":"say "hi""}' } },
        { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"text":"ok"}' } },
        { type: "content_block_stop", index: 0 },
        { type: "content_block_stop", index: 1 },
        ...anthropicEvents([], "tool_use").slice(1),
      ];
    const { source, isCancelled } = await anthropicStream(events);
    const rawInputs = new Map();
    const { updates, error } = await collect(keepRawInputs(source, rawInputs), { integration: anthropic });
    assert.equal(error?.code, "INVALID_JSON", order);
    assert.equal(error.id, "toolu_bad", order);
    assert.equal(error.eventType, "content_block_delta", order);
    assert.ok(!JSON.stringify({ ...error, message: error.message }).includes("hi"), order);
    assert.deepEqual(completions(updates), [], order);
    assert.equal(updates.some(({ id, type }) => id === "toolu_good" && type === "complete"), false, order);
    assert.equal(rawInputs.get(error.id), invalid, order);
    // The reader returns the SDK stream on failure, which cancels the response body.
    assert.equal(isCancelled(), true, order);
    // Anthropic's docs suggest returning the raw text in an `is_error` tool result.
    assert.deepEqual(JSON.parse(JSON.stringify({ INVALID_JSON: rawInputs.get(error.id) })), { INVALID_JSON: invalid });
  }
});

// Mirrors the recovery check in examples/README.md.
const isInvalidToolInput = (error) => error instanceof SyntaxError && error.id !== undefined;

test("Anthropic fine-grained streaming: every malformed input is caught by the README's recovery check", async () => {
  for (const [code, fragments, stopReason = "tool_use"] of [
    ["INCOMPLETE_JSON", ['{"filename":"poem.txt","text":"Roses'], "max_tokens"],
    ["INVALID_JSON", ['{"filename":"a.txt","text":"say "hi""}']],
    ["TRAILING_DATA", ['{"filename":"a.txt"}}']],
    ["MISMATCHED_CLOSING", ['{"filename":"a.txt"]']],
    ["UNEXPECTED_TOKEN", ["}"]],
    ["EMPTY_INPUT", ["  "]],
  ]) {
    const { source } = await anthropicStream(anthropicEvents([[0, "toolu_bad", fragments]], stopReason));
    const rawInputs = new Map();
    const { error } = await collect(keepRawInputs(source, rawInputs), { integration: anthropic });
    assert.equal(error?.code, code);
    assert.equal(isInvalidToolInput(error), true, code);
    assert.equal(rawInputs.get(error.id), fragments.join(""), code);
  }
});

test("Anthropic fine-grained streaming: a body that stops mid-call fails at EOF, apart from a max_tokens cut-off", async () => {
  // No content_block_stop, message_delta, or message_stop: the connection ended.
  const events = anthropicEvents([[0, "toolu_dropped", ['{"filename":"poem.txt","text":"Roses']]], "tool_use").slice(0, 3);
  const { source } = await anthropicStream(events);
  const rawInputs = new Map();
  const { error } = await collect(keepRawInputs(source, rawInputs), { integration: anthropic });
  assert.equal(error?.code, "INCOMPLETE_JSON");
  assert.equal(error.id, "toolu_dropped");
  assert.equal(error.eventType, undefined);
  assert.equal(isInvalidToolInput(error), true);
});

// Chat Completions-compatible SDKs and servers. Every fixture runs through
// `openai` 7.71.0's `chat.completions.create({ stream: true })` decoder, which
// JSON-parses each SSE `data` line and passes it on unchanged, so the adapter
// sees exactly what the server wrote.
const chunk = (choices, extra = {}) => ({
  id: "chatcmpl_fixture",
  object: "chat.completion.chunk",
  created: 1,
  model: "fixture",
  choices,
  ...extra,
});
const toolChoice = (tool_calls, finish_reason = null, index = 0) => ({
  index,
  delta: tool_calls === undefined ? {} : { tool_calls },
  finish_reason,
});
const finish = (reason = "tool_calls", extra) => chunk([toolChoice(undefined, reason)], extra);
const paris = { city: "Paris" };

const chatStream = async (chunks) => {
  const { body, isCancelled } = sseBody([
    ...chunks.map((value) => `data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`),
    "data: [DONE]\n\n",
  ]);
  const client = new OpenAI({
    apiKey: "fixture",
    fetch: async () => new Response(body, { headers: { "Content-Type": "text/event-stream" } }),
  });
  const source = await client.chat.completions.create({
    model: "fixture",
    messages: [{ role: "user", content: "Weather in Paris?" }],
    tools: [{ type: "function", function: { name: "weather", parameters: { type: "object" } } }],
    stream: true,
  });
  return { source, isCancelled };
};

// `completes` lists [id, value] pairs; `fails` matches the error. A failing
// fixture may still complete calls before the failure (`completes`).
const chatFixtures = [];
const chatFixture = (name, source, chunks, outcome) => chatFixtures.push({ name, source, chunks, ...outcome });

chatFixture(
  "Groq SDK chunks with x_groq metadata",
  "groq-sdk@1.6.0 src/resources/chat/completions.ts:392 (x_groq), 413 (choice index), 926-949 (tool call delta)",
  [
    chunk([toolChoice([{ index: 0, id: "call_groq", type: "function", function: { name: "weather", arguments: '{"city":"Pa' } }])], { x_groq: { id: "req_fixture" } }),
    chunk([toolChoice([{ index: 0, function: { arguments: 'ris"}' } }])]),
    finish("tool_calls", { x_groq: { id: "req_fixture", usage: { total_tokens: 12 } } }),
  ],
  { completes: [["call_groq", paris]] },
);
chatFixture(
  "Together SDK chunks that repeat id, type, and name",
  "together-ai@1.3.0 src/resources/completions.ts:161-175 (ToolChoice: every field required)",
  [
    chunk([toolChoice([{ index: 0, id: "call_together", type: "function", function: { name: "weather", arguments: '{"city":' } }])]),
    chunk([toolChoice([{ index: 0, id: "call_together", type: "function", function: { name: "weather", arguments: '"Paris"}' } }])]),
    finish("tool_calls", { usage: { total_tokens: 12 } }),
  ],
  { completes: [["call_together", paris]] },
);
chatFixture(
  "Together finish_reason eos (current limit)",
  "together-ai@1.3.0 src/resources/chat/completions.ts:144 (finish_reason includes 'eos')",
  [
    chunk([toolChoice([{ index: 0, id: "call_together", type: "function", function: { name: "weather", arguments: '{"city":"Paris"}' } }])]),
    finish("eos"),
  ],
  { fails: { code: "INTEGRATION_ERROR", message: /finish_reason eos/ } },
);
chatFixture(
  "Cerebras SDK chunks with a tool index",
  "@cerebras/cerebras_cloud_sdk@1.92.0 src/resources/chat/completions.ts:313 (choice index), 356-372 (tool call delta; index and id optional and nullable)",
  [
    chunk([toolChoice([{ index: 0, id: "call_cerebras", type: "function", function: { name: "weather", arguments: '{"city":"Pa' } }])]),
    chunk([toolChoice([{ index: 0, type: "function", function: { arguments: 'ris"}' } }])]),
    finish(),
  ],
  { completes: [["call_cerebras", paris]] },
);
chatFixture(
  "Writer SDK chunks with Writer-specific delta fields",
  "writer-sdk@3.0.0 src/resources/chat.ts:228 (finish_reason), 233 (choice index), 258-273 (delta); src/resources/shared.ts:225-237 (ToolCallStreaming)",
  [
    chunk([{ index: 0, delta: { role: "assistant", graph_data: null, tool_calls: [{ index: 0, id: "call_writer", type: "function", function: { name: "weather", arguments: "" } }] }, finish_reason: null }]),
    chunk([toolChoice([{ index: 0, function: { arguments: '{"city":"Paris"}' } }])]),
    finish(),
  ],
  { completes: [["call_writer", paris]] },
);

const LLAMA_CPP = "ggml-org/llama.cpp@94be107ac2f2069d8751950487fa7c117242111f";
chatFixture(
  "llama.cpp llama-server",
  `${LLAMA_CPP} tools/server/server-chat.cpp#L690-L716 (id and type only on a call's first diff, empty fields left out), common/chat.cpp#L292-L307 (first diff carries the call so far), tools/server/server-task.cpp#L1122-L1154 (role chunk), #L492-L505 (usage chunk)`,
  [
    chunk([{ index: 0, finish_reason: null, delta: { role: "assistant", content: null } }]),
    chunk([{ index: 0, finish_reason: null, delta: { tool_calls: [{ index: 0, id: "kVvWm0qT", type: "function", function: { name: "weather", arguments: '{"ci' } }] } }]),
    // A chunk whose parsed name grew repeats the call's id, type, and full name.
    chunk([{ index: 0, finish_reason: null, delta: { tool_calls: [{ index: 0, id: "kVvWm0qT", type: "function", function: { name: "weather" } }] } }]),
    chunk([{ index: 0, finish_reason: null, delta: { tool_calls: [{ index: 0, function: { arguments: 'ty":"Paris"}' } }] } }]),
    chunk([{ index: 0, finish_reason: "tool_calls", delta: {} }]),
    chunk([], { usage: { total_tokens: 12 } }),
  ],
  { completes: [["kVvWm0qT", paris]] },
);
const OLLAMA = "ollama/ollama@834f7f2ef15711f234c85408b821123d8e2c717e";
chatFixture(
  "Ollama /v1 whole calls",
  `${OLLAMA} openai/openai.go#L209-L216 (ToolCall fields always written), #L303-L321 (whole arguments), #L424-L451 (separate finish chunk); middleware/openai.go#L121-L159 (stop becomes tool_calls; usage chunk)`,
  [
    chunk([{ index: 0, delta: { content: "", tool_calls: [{ id: "call_a1b2c3d4", index: 0, type: "function", function: { name: "weather", arguments: '{"city":"Paris"}' } }] }, finish_reason: null }]),
    chunk([{ index: 0, delta: { content: "", tool_calls: [{ id: "call_e5f6g7h8", index: 1, type: "function", function: { name: "weather", arguments: '{"city":"Addis Ababa"}' } }] }, finish_reason: null }]),
    chunk([{ index: 0, delta: {}, finish_reason: "tool_calls" }]),
    chunk([], { usage: { total_tokens: 12 } }),
  ],
  { completes: [["call_a1b2c3d4", paris], ["call_e5f6g7h8", { city: "Addis Ababa" }]] },
);
const LITELLM = "BerriAI/litellm@3df2908b81eb067d102fac69f7d19a8bd87a0de1";
chatFixture(
  "LiteLLM proxy",
  `${LITELLM} litellm/types/utils.py#L1388-L1392 (ChatCompletionDeltaToolCall), #L1716-L1739 (missing type becomes "function"); litellm/proxy/proxy_server.py#L10346 (exclude_none and exclude_unset drop null id and name)`,
  [
    chunk([{ index: 0, finish_reason: null, delta: { role: "assistant", tool_calls: [{ id: "call_litellm", type: "function", index: 0, function: { name: "weather", arguments: "" } }] } }]),
    chunk([{ index: 0, finish_reason: null, delta: { tool_calls: [{ function: { arguments: '{"ci' }, type: "function", index: 0 }] } }]),
    chunk([{ index: 0, finish_reason: null, delta: { tool_calls: [{ function: { arguments: 'ty":"Paris"}' }, type: "function", index: 0 }] } }]),
    chunk([{ index: 0, finish_reason: "tool_calls", delta: {} }]),
  ],
  { completes: [["call_litellm", paris]] },
);
const DEEPSEEK = "https://api-docs.deepseek.com/api/create-chat-completion (streaming delta.tool_calls: id, type, and function on a call's first chunk; arguments only after)";
chatFixture(
  "DeepSeek",
  DEEPSEEK,
  [
    chunk([toolChoice([{ index: 0, id: "call_deepseek", type: "function", function: { name: "weather", arguments: "" } }])]),
    chunk([toolChoice([{ index: 0, function: { arguments: '{"city":' } }])]),
    chunk([toolChoice([{ index: 0, function: { arguments: '"Paris"}' } }])]),
    finish(),
  ],
  { completes: [["call_deepseek", paris]] },
);
chatFixture(
  "DeepSeek finish_reason insufficient_system_resource (current limit)",
  "https://api-docs.deepseek.com/api/create-chat-completion (finish_reason: stop, length, content_filter, tool_calls, insufficient_system_resource, aborted)",
  [
    chunk([toolChoice([{ index: 0, id: "call_deepseek", type: "function", function: { name: "weather", arguments: '{"city":' } }])]),
    finish("insufficient_system_resource"),
  ],
  { fails: { code: "INTEGRATION_ERROR", message: /finish_reason insufficient_system_resource/ } },
);
const KIMI = "https://platform.kimi.ai/docs/guide/utilize-the-streaming-output-feature-of-kimi-api (Handle Tool Calls: id, type, and function.name only in a call's first fragment; type is function or builtin_function)";
const KIMI_COOKBOOK = "MoonshotAI/MoonshotAI-Cookbook@25a9e46d2391dd4817d28ab980dac69eb59b582c examples/java_demo/Search.java#L609-L636 ($web_search declared as builtin_function; each chunk's arguments parsed as whole JSON)";
chatFixture(
  "Moonshot/Kimi function call",
  KIMI,
  [
    chunk([toolChoice([{ index: 0, id: "weather:0", type: "function", function: { name: "weather", arguments: '{"city":' } }])]),
    chunk([toolChoice([{ index: 0, function: { arguments: '"Paris"}' } }])]),
    finish(),
  ],
  { completes: [["weather:0", paris]] },
);
chatFixture(
  "Moonshot/Kimi builtin_function in one chunk is skipped",
  `${KIMI}; ${KIMI_COOKBOOK}`,
  [
    chunk([toolChoice([{ index: 0, id: "web_search:0", type: "builtin_function", function: { name: "$web_search", arguments: '{"search_result":{"search_id":"s1"}}' } }])]),
    chunk([toolChoice([{ index: 1, id: "weather:1", type: "function", function: { name: "weather", arguments: '{"city":"Paris"}' } }])]),
    finish(),
  ],
  { completes: [["weather:1", paris]] },
);
chatFixture(
  "Moonshot/Kimi builtin_function split across chunks (current limit)",
  `${KIMI}: a later fragment carries no type, so it can't be told apart from a function call that lost its first chunk`,
  [
    chunk([toolChoice([{ index: 0, id: "web_search:0", type: "builtin_function", function: { name: "$web_search", arguments: '{"search_result":' } }])]),
    chunk([toolChoice([{ index: 0, function: { arguments: '{"search_id":"s1"}}' } }])]),
    finish(),
  ],
  { fails: { code: "INTEGRATION_ERROR", message: /missing its id/ } },
);
const QWEN = "https://www.alibabacloud.com/help/en/model-studio/qwen-function-calling";
chatFixture(
  "Qwen/DashScope compatible mode id: \"\" continuations (needs 0.1.22)",
  `${QWEN} (Streaming output: continuation ChoiceDeltaToolCall with id='' and name=None); usage chunk with choices: [] from https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-chat-completions`,
  [
    chunk([toolChoice([{ index: 0, id: "call_8f08d2b0fc0c4d8fab7123", type: "function", function: { name: "get_current_weather", arguments: '{"location":' } }])]),
    chunk([toolChoice([{ index: 0, id: "", type: "function", function: { name: null, arguments: ' "杭州"}' } }])]),
    finish(),
    chunk([], { usage: { total_tokens: 12 } }),
  ],
  { completes: [["call_8f08d2b0fc0c4d8fab7123", { location: "杭州" }]] },
);
for (const [reading, first] of [
  ["arguments: null (needs 0.1.22)", { name: "get_current_weather", arguments: null }],
  ["arguments omitted", { name: "get_current_weather" }],
]) {
  chatFixture(
    `Qwen-Omni repeated id, audio chunks, first chunk ${reading}`,
    `${QWEN} (Tool calling for omni models: arguments=None on the first chunk, the same id on both; the SDK printout can't tell null from omitted); audio chunk and a finish chunk with another chunk id from https://www.alibabacloud.com/help/en/model-studio/qwen-omni`,
    [
      chunk([{ index: 0, delta: { audio: { data: "AAAA", expires_at: 1, id: "audio_1" } }, finish_reason: null }]),
      chunk([toolChoice([{ index: 0, id: "call_391c8e5787bc4972a388aa", type: "function", function: first }])]),
      chunk([toolChoice([{ index: 0, id: "call_391c8e5787bc4972a388aa", type: "function", function: { name: null, arguments: ' {"location": "杭州市"}' } }])]),
      { ...finish(), id: "chatcmpl-other" },
    ],
    { completes: [["call_391c8e5787bc4972a388aa", { location: "杭州市" }]] },
  );
}
chatFixture(
  "LM Studio raw capture",
  "lmstudio-ai/lmstudio-bug-tracker#723 (LM Studio 0.3.16 output: first chunk with id and type, continuation with type and no id, finish tool_calls)",
  [
    chunk([{ index: 0, delta: { tool_calls: [{ index: 0, id: "131506903", type: "function", function: { name: "weather", arguments: "" } }] }, finish_reason: null }]),
    chunk([{ index: 0, delta: { tool_calls: [{ index: 0, type: "function", function: { arguments: '{"city":"Paris"}' } }] }, finish_reason: null }]),
    chunk([{ index: 0, delta: {}, finish_reason: "tool_calls" }]),
  ],
  { completes: [["131506903", paris]] },
);
chatFixture(
  "LM Studio id: null and type: null continuations (needs 0.1.22)",
  "https://lmstudio.ai/docs/developer/openai-compat/tools (Streaming: continuation printed as id=None, type=None; the SDK printout can't tell null from omitted)",
  [
    chunk([toolChoice([{ index: 0, id: "814890118", type: "function", function: { name: "weather", arguments: "" } }])]),
    chunk([toolChoice([{ index: 0, id: null, type: null, function: { name: null, arguments: '{"' } }])]),
    chunk([toolChoice([{ index: 0, id: null, type: null, function: { name: null, arguments: 'city":"Paris"}' } }])]),
    finish(),
  ],
  { completes: [["814890118", paris]] },
);
const AZURE = "https://learn.microsoft.com/en-us/azure/foundry/openai/concepts/content-streaming";
const annotation = (finish_reason = null, filtered = false) => chunk([{
  index: 0,
  finish_reason,
  content_filter_results: filtered ? { protected_material_text: { detected: true, filtered: true } } : { hate: { filtered: false, severity: "safe" } },
  content_filter_offsets: { check_offset: 65, start_offset: 65, end_offset: 1056 },
}], { id: "", object: "", created: 0, model: "", usage: null });
const azureTool = [
  chunk([], { id: "", object: "", created: 0, model: "", prompt_filter_results: [{ prompt_index: 0, content_filter_results: {} }], usage: null }),
  chunk([toolChoice([{ index: 0, id: "call_azure", type: "function", function: { name: "weather", arguments: '{"city":' } }])]),
  chunk([toolChoice([{ index: 0, function: { arguments: '"Paris"}' } }])]),
  finish(),
];
chatFixture(
  "Azure OpenAI content filter annotations",
  `${AZURE} (#prompt-annotation-message: empty choices; #annotation-message: a choice with only content_filter_results; #sample-response-stream-passes-filters: an annotation after the finish chunk)`,
  [...azureTool, annotation()],
  { completes: [["call_azure", paris]] },
);
chatFixture(
  "Azure OpenAI async content_filter after a completed call (current limit)",
  `${AZURE} (#sample-response-stream-blocked-by-filters: a later choice with finish_reason content_filter)`,
  [...azureTool, annotation(), annotation("content_filter", true)],
  { completes: [["call_azure", paris]], fails: { code: "INTEGRATION_ERROR", message: /finish_reason content_filter/ } },
);

const VLLM = "vllm-project/vllm@683e390ccc35d53b5b6f96f8ed7fd6bb394e4fe4";
const VLLM_SERVING = `${VLLM} vllm/entrypoints/openai/chat_completion/serving.py#L508-L515 (only fields a parser set are written; an explicit None is written as null), #L810-L841 (one finish chunk per choice), #L933-L943 (usage chunk with choices: [])`;
const usageChunk = chunk([], { usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } });
const roleChunk = chunk([{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }]);
for (const [parser, id, fragments, source] of [
  ["qwen3_coder, qwen3_xml, granite", "chatcmpl-tool-9c1e4f", ['{"city": "Par', 'is"}'], `${VLLM} vllm/parser/engine/parser_engine.py#L996-L1104 (first entry: id, type, name; then index and arguments)`],
  ["mistral, v11+ tokenizer", "a1B2c3D4e", ["{", '"city": "Paris"}'], `${VLLM} vllm/parser/mistral.py#L521-L524, #L930-L958 (9-character id; "{" sent as the first arguments chunk)`],
  ["kimi_k2", "functions.weather:0", ['{"city": "Par', 'is"}'], `${VLLM} vllm/parser/kimi_k2.py#L191-L234 (the model's own id text); vllm/renderers/chat_utils/tool_call.py#L27-L32`],
]) {
  chatFixture(
    `vLLM ${parser}`,
    `${source}; ${VLLM_SERVING}`,
    [
      roleChunk,
      chunk([toolChoice([{ id, type: "function", index: 0, function: { name: "weather" } }])]),
      ...fragments.map((text) => chunk([toolChoice([{ index: 0, function: { arguments: text } }])])),
      finish(),
      usageChunk,
    ],
    { completes: [[id, paris]] },
  );
}
chatFixture(
  "vLLM llama3_json: whole arguments inside the finish chunk",
  `${VLLM} vllm/parser/llama_json.py#L97-L108 (name first, then the whole arguments in one entry at tool end); vllm/parser/abstract_parser.py#L807-L841 (unsent arguments are appended to the finish chunk); ${VLLM_SERVING}`,
  [
    roleChunk,
    chunk([toolChoice([{ id: "chatcmpl-tool-5d2a", type: "function", index: 0, function: { name: "weather" } }])]),
    chunk([toolChoice([{ index: 0, function: { arguments: '{"city": "Paris"}' } }], "tool_calls")]),
  ],
  { completes: [["chatcmpl-tool-5d2a", paris]] },
);
chatFixture(
  "vLLM mistral, pre-v11 tokenizer: type on every chunk",
  `${VLLM} vllm/parser/mistral.py#L700-L705, #L775-L838 (every entry carries type; the id only on the first)`,
  [
    chunk([toolChoice([{ id: "Xk2pQ9rTz", type: "function", index: 0, function: { name: "weather", arguments: "" } }])]),
    chunk([toolChoice([{ index: 0, type: "function", function: { arguments: '{"city": ' } }])]),
    chunk([toolChoice([{ index: 0, type: "function", function: { arguments: '"Paris"}' } }])]),
    finish(),
  ],
  { completes: [["Xk2pQ9rTz", paris]] },
);
chatFixture(
  "vLLM hermes and deepseek_v3: name and first arguments as two entries in one chunk",
  `${VLLM} vllm/tool_parsers/hermes_tool_parser.py#L237-L265, vllm/tool_parsers/deepseekv3_tool_parser.py#L282-L299 (name entry, then arguments entries; content: null)`,
  [
    chunk([{ index: 0, delta: { content: null, tool_calls: [
      { id: "chatcmpl-tool-7b3f", type: "function", index: 0, function: { name: "weather" } },
      { index: 0, function: { arguments: '{"city": ' } },
    ] }, finish_reason: null }]),
    chunk([{ index: 0, delta: { content: null, tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }] }, finish_reason: null }]),
    finish(),
  ],
  { completes: [["chatcmpl-tool-7b3f", paris]] },
);
chatFixture(
  "vLLM gpt-oss (openai parser)",
  `${VLLM} vllm/parser/harmony.py#L286-L322 (first entry: id, type, name, and the first arguments, which may be ""); vllm/entrypoints/serve/utils/tool_calls_utils.py#L41-L59 (stop becomes tool_calls)`,
  [
    chunk([toolChoice([{ id: "chatcmpl-tool-2e8c", type: "function", index: 0, function: { name: "weather", arguments: "" } }])]),
    chunk([toolChoice([{ index: 0, function: { arguments: '{"city":"Paris"}' } }])]),
    finish(),
  ],
  { completes: [["chatcmpl-tool-2e8c", paris]] },
);
chatFixture(
  "vLLM tool_choice required: name: null continuations",
  `${VLLM} vllm/tool_parsers/streaming.py#L277-L307 (continuations write "name": null and no id)`,
  [
    chunk([toolChoice([{ id: "chatcmpl-tool-4a9d", type: "function", index: 0, function: { name: "weather", arguments: "" } }])]),
    chunk([toolChoice([{ index: 0, function: { name: null, arguments: '{"city": "Par' } }])]),
    chunk([toolChoice([{ index: 0, function: { name: null, arguments: 'is"}' } }])]),
    finish(),
  ],
  { completes: [["chatcmpl-tool-4a9d", paris]] },
);
chatFixture(
  "vLLM named tool_choice: finish_reason stop",
  `${VLLM} vllm/tool_parsers/streaming.py#L22-L64 (first entry: id, type, name, and the text so far); vllm/entrypoints/serve/utils/tool_calls_utils.py#L41-L59 (stop stays stop for a named tool)`,
  [
    chunk([toolChoice([{ id: "chatcmpl-tool-6f1b", type: "function", index: 0, function: { name: "weather", arguments: '{"city": ' } }])]),
    chunk([toolChoice([{ index: 0, function: { arguments: '"Paris"}' } }])]),
    finish("stop"),
  ],
  { completes: [["chatcmpl-tool-6f1b", paris]] },
);
chatFixture(
  "vLLM pythonic: id: null continuations (needs 0.1.22)",
  `${VLLM} vllm/tool_parsers/utils.py#L1306-L1326 (continuations pass id=None, written as "id": null)`,
  [
    chunk([toolChoice([{ id: "chatcmpl-tool-8e0a", type: "function", index: 0, function: { name: "weather", arguments: "{" } }])]),
    chunk([toolChoice([{ id: null, index: 0, function: { arguments: '"city": "Paris"}' } }])]),
    finish(),
  ],
  { completes: [["chatcmpl-tool-8e0a", paris]] },
);
const SGLANG = "sgl-project/sglang@4765cf233d233dc598cf13e815b45402c78bed32 python/sglang/srt/entrypoints/openai/serving_chat.py";
chatFixture(
  "SGLang: id: null and name: null continuations (needs 0.1.22)",
  `${SGLANG}#L3267-L3285 (call_<24 hex> ids), #L3869-L3887 (continuations set id and name to None; type defaults to function), #L3998-L4025 (arguments flushed before the finish frame), #L2511-L2545 (separate finish frame), #L2856-L2864 (usage chunk with choices: []); base_format_detector.py#L249-L272 (first entry has arguments "")`,
  [
    roleChunk,
    chunk([toolChoice([{ id: "call_5f0c2a9e8b7d4e1fa3c6b209", index: 0, type: "function", function: { name: "weather", arguments: "" } }])]),
    chunk([toolChoice([{ id: null, index: 0, type: "function", function: { name: null, arguments: '{"city": "Par' } }])]),
    chunk([toolChoice([{ id: null, index: 0, type: "function", function: { name: null, arguments: 'is"}' } }])]),
    chunk([{ index: 0, delta: { reasoning_content: null }, logprobs: null, finish_reason: "tool_calls", matched_stop: null }]),
    usageChunk,
  ],
  { completes: [["call_5f0c2a9e8b7d4e1fa3c6b209", paris]] },
);

for (const fixture of chatFixtures) {
  test(`Chat Completions: ${fixture.name}`, async () => {
    const { source, isCancelled } = await chatStream(fixture.chunks);
    const { updates, error } = await collect(source, { integration: openAIChatCompletions });
    assert.deepEqual(completions(updates), fixture.completes ?? [], fixture.source);
    if (fixture.fails) {
      assert.ok(error, `expected a failure; source: ${fixture.source}`);
      assert.equal(error.code, fixture.fails.code);
      assert.match(error.message, fixture.fails.message);
      assert.equal(isCancelled(), true);
    } else {
      assert.equal(error, undefined, `${error?.code} ${error?.message}; source: ${fixture.source}`);
    }
  });
}

// Azure AI Inference (`@azure-rest/ai-inference` 1.0.0-beta.6) doesn't decode
// streams. Its README (lines 160-180) reads `.asNodeStream()` with
// `createSseStream` from `@azure/core-sse`, which yields `{ id, event, data }`
// messages (`@azure/core-sse` 2.4.0 dist/esm/models.d.ts:5-14), and parses each
// `data` until `[DONE]`. Mirrors `chatChunks` in examples/README.md.
async function* chatChunks(events) {
  for await (const event of events) {
    if (event.data === "[DONE]") return;
    yield JSON.parse(event.data);
  }
}

test("Chat Completions: Azure AI Inference SSE messages parsed until [DONE]", async () => {
  const messages = [
    chunk([], { prompt_filter_results: [] }),
    chunk([toolChoice([{ index: 0, id: "call_azure", type: "function", function: { name: "weather", arguments: '{"city":' } }])]),
    chunk([toolChoice([{ index: 0, function: { arguments: '"Paris"}' } }])]),
    finish(),
  ].map((value) => ({ id: "", event: "", data: JSON.stringify(value) }));
  let closed = false;
  async function* sseMessages() {
    try {
      yield* messages;
      yield { id: "", event: "", data: "[DONE]" };
      yield { id: "", event: "", data: "not JSON, never parsed" };
    } finally {
      closed = true;
    }
  }
  const { updates, error } = await collect(chatChunks(sseMessages()), { integration: openAIChatCompletions });
  assert.equal(error, undefined);
  assert.deepEqual(completions(updates), [["call_azure", paris]]);
  assert.equal(closed, true);
});

// Cloudflare Workers AI: `env.AI.run(model, { stream: true })` returns SSE in
// one of three formats. Reconstructed from the parsers that read them, not
// captured: workers-ai-provider@4.0.1 src/streaming.ts:166-257 (native and
// OpenAI-style deltas) and agents@0.34.1 src/models/core/chat-completions/stream.ts:5-10,206-250
// and anthropic-stream.ts:5-16,79-128 (hybrid tail and Anthropic events).
const workersAIUsage = { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 };
const workersAI = {
  native: [
    { response: "", tool_calls: [{ name: "weather", arguments: { city: "Paris" } }] },
    { response: "", usage: workersAIUsage },
  ],
  hybrid: [
    chunk([toolChoice([{ index: 0, id: "call_1", type: "function", function: { name: "weather", arguments: "" } }])], { usage: workersAIUsage }),
    chunk([toolChoice([{ index: 0, function: { arguments: '{"city":"Paris"}' } }])]),
    // The finalizer has no index (agents src/models/core/wires/chat-completions.ts:681-690).
    chunk([toolChoice([{ id: null, type: null, function: { name: null } }])]),
    { choices: [] },
    { response: "", usage: workersAIUsage },
  ],
  anthropic: [
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-example", content: [], stop_reason: null, usage: { input_tokens: 12, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "weather", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"city":"Paris"}' } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 8 } },
    { type: "message_stop" },
  ],
};

test("Workers AI: raw env.AI.run frames aren't Chat Completions chunks", async () => {
  for (const [format, expected] of [
    ["native", { diagnostics: ["NO_TOOL_EVENTS"] }],
    ["hybrid", { code: "INTEGRATION_ERROR", message: /ended before finish_reason/ }],
    ["anthropic", { diagnostics: ["NO_TOOL_EVENTS"] }],
  ]) {
    const diagnostics = [];
    const { updates, error } = await collect(workersAI[format], {
      integration: openAIChatCompletions,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic.code),
    });
    assert.deepEqual(completions(updates), [], format);
    if (expected.code) {
      assert.equal(error?.code, expected.code, format);
      assert.match(error.message, expected.message, format);
    } else {
      // No error and no tool input: the frames have no `choices` to read.
      assert.equal(error, undefined, format);
      assert.deepEqual(updates, [], format);
      assert.deepEqual(diagnostics, expected.diagnostics, format);
    }
  }
});

// LanguageModelV4 stream parts, as workers-ai-provider@4.0.1 emits them for a
// streamed call: tool-input-start, tool-input-delta, then tool-input-end and
// tool-call on close (src/streaming.ts:338-352,399-425). It rewrites each id as
// `${id}::cf-wai-tool-call::${generateId()}` (src/utils.ts:392-397). agents@0.34.1
// `createAI` keeps the upstream id instead (dist/ai-sdk-BuwDnpOI.js:1006).
test("Workers AI through an AI SDK provider: vercelAI reads streamText().fullStream with the provider's id", async () => {
  const id = "call_1::cf-wai-tool-call::k3Jd9QfA";
  const parts = [
    { type: "stream-start", warnings: [] },
    { type: "tool-input-start", id, toolName: "weather" },
    { type: "tool-input-delta", id, delta: '{"city":' },
    { type: "tool-input-delta", id, delta: '"Paris"}' },
    { type: "tool-input-end", id },
    { type: "tool-call", toolCallId: id, toolName: "weather", input: '{"city":"Paris"}' },
    {
      type: "finish",
      finishReason: { unified: "tool-calls", raw: "tool_calls" },
      usage: { inputTokens: { total: 12, noCache: 12, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 8, text: 8, reasoning: 0 } },
    },
  ];
  const model = new MockLanguageModelV4({
    doStream: async () => ({
      stream: new ReadableStream({
        start(sink) {
          for (const part of parts) sink.enqueue(part);
          sink.close();
        },
      }),
    }),
  });
  const result = streamText({
    model,
    prompt: "Weather in Paris?",
    tools: { weather: tool({ inputSchema: jsonSchema({ type: "object", properties: { city: { type: "string" } } }) }) },
  });
  const { updates, error } = await collect(result.fullStream, { integration: vercelAI });
  assert.equal(error, undefined);
  assert.deepEqual(completions(updates), [[id, paris]]);
});

// Pydantic AI's Vercel AI adapter (pydantic/pydantic-ai@435f94ca8864c5d7dea257b130b10744a64bf3ab,
// v2.77.0, pydantic_ai_slim/pydantic_ai/ui/vercel_ai/): `data: {json}` frames
// with camelCase keys and no null fields (_models.py#L9-L12,
// response_types.py#L28-L29, #L89-L132), `[DONE]` last (response_types.py#L262-L268),
// and the `x-vercel-ai-ui-message-stream: v1` header (_event_stream.py#L106).
// The AI SDK's own `DefaultChatTransport` parses and validates the frames.
const pydanticAIStream = async (frames) => {
  const { body, isCancelled } = sseBody([
    ...frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`),
    "data: [DONE]\n\n",
  ]);
  const transport = new DefaultChatTransport({
    api: "http://localhost/chat",
    fetch: async () =>
      new Response(body, {
        headers: { "Content-Type": "text/event-stream", "x-vercel-ai-ui-message-stream": "v1" },
      }),
  });
  const source = await transport.sendMessages({
    trigger: "submit-message",
    chatId: "chat",
    messageId: undefined,
    messages: [],
    abortSignal: undefined,
  });
  return { source, isCancelled };
};
const pydanticToolStart = [
  { type: "start" },
  { type: "start-step" },
  { type: "tool-input-start", toolCallId: "call_1", toolName: "weather" },
  { type: "tool-input-delta", toolCallId: "call_1", inputTextDelta: '{"city":' },
];

test("Pydantic AI Vercel AI protocol: vercelAI reads the UI message stream", async () => {
  const { source } = await pydanticAIStream([
    ...pydanticToolStart,
    { type: "tool-input-delta", toolCallId: "call_1", inputTextDelta: '"Paris"}' },
    // Sent once Pydantic AI validated the arguments (_event_stream.py#L381-L405).
    { type: "tool-input-available", toolCallId: "call_1", toolName: "weather", input: paris, providerMetadata: { pydantic_ai: { provider_name: "openai" } } },
    { type: "finish-step" },
    { type: "finish", finishReason: "tool-calls" },
  ]);
  const { updates, error } = await collect(source, { integration: vercelAI });
  assert.equal(error, undefined);
  assert.deepEqual(completions(updates), [["call_1", paris]]);
});

test("Pydantic AI Vercel AI protocol: error and tool-input-error frames fail the read", async () => {
  for (const [name, frame, message] of [
    // _event_stream.py#L205-L218
    ["error", { type: "error", errorText: "Model request failed" }, /Model request failed/],
    // sdk_version 6 or 7, invalid arguments (_event_stream.py#L401-L403)
    ["tool-input-error", { type: "tool-input-error", toolCallId: "call_1", toolName: "weather", input: { city: 12 }, errorText: "city: Input should be a valid string" }, /valid string/],
  ]) {
    const { source } = await pydanticAIStream([...pydanticToolStart, frame]);
    const { updates, error } = await collect(source, { integration: vercelAI });
    assert.deepEqual(completions(updates), [], name);
    assert.match(error?.message ?? "", message, name);
  }
});

// node-llama-cpp@3.22.4 has no stream of events. It calls
// `onFunctionCallParamsChunk({ callIndex, functionName, paramsChunk, done })`
// during generation (dist/evaluator/LlamaChat/LlamaChat.d.ts:73-100). Calls are
// sequential, so `callIndex` names one call per prompt (LlamaChat.js:1773-1822).
// Callback errors are only logged (dist/utils/safeEventCallback.js:8-24), so the
// snippet keeps the first one and throws it after the prompt. Mirrors
// examples/README.md.
const llamaFunctionParams = defineAdapter(({ chunk, first }) => {
  const id = `call-${chunk.callIndex}`;
  return [
    ...(first ? [{ type: "start", id }] : []),
    { type: "delta", id, text: chunk.paramsChunk },
    ...(chunk.done ? [{ type: "end", id }] : []),
  ];
});

async function promptWithToolInputs(prompt, onUpdate) {
  const stream = llamaFunctionParams({ snapshots: "immutable" });
  const started = new Set();
  let failure;
  try {
    await prompt({
      onFunctionCallParamsChunk(chunk) {
        if (failure) return;
        try {
          const first = !started.has(chunk.callIndex);
          started.add(chunk.callIndex);
          for (const update of stream.pushAll({ chunk, first })) onUpdate(update);
        } catch (error) {
          failure = error;
        }
      },
    });
    if (failure) throw failure;
    for (const update of stream.finish()) onUpdate(update);
  } finally {
    stream.dispose();
  }
}

// Calls `onFunctionCallParamsChunk` the way LlamaChat does: in order, one call
// at a time. The trailing newlines are an inference from the params grammar's
// stop trigger (utils/FunctionCallParamsGrammar.js:16,43); JSON allows them.
const fakeLlamaPrompt = (calls) => async ({ onFunctionCallParamsChunk }) => {
  calls.forEach(([functionName, pieces], callIndex) => {
    pieces.forEach((paramsChunk, index) =>
      onFunctionCallParamsChunk({ callIndex, functionName, paramsChunk, done: index === pieces.length - 1 }));
  });
};

test("node-llama-cpp: defineAdapter reads onFunctionCallParamsChunk calls", async () => {
  const updates = [];
  await promptWithToolInputs(
    fakeLlamaPrompt([
      ["weather", ['{"city":', '"Paris"}', "\n\n\n\n"]],
      ["weather", ['{"city":"Addis Ababa"}']],
    ]),
    (update) => updates.push(update),
  );
  assert.deepEqual(completions(updates), [["call-0", paris], ["call-1", { city: "Addis Ababa" }]]);
  assert.deepEqual(updates.find(({ type, id }) => type === "update" && id === "call-0").partialValue, {});
});

test("node-llama-cpp: an invalid chunk is kept and thrown after the prompt", async () => {
  const updates = [];
  await assert.rejects(
    promptWithToolInputs(
      fakeLlamaPrompt([["weather", ['{"city": nope', '"}']], ["weather", ['{"city":"Paris"}']]]),
      (update) => updates.push(update),
    ),
    (error) => error.code === "INVALID_JSON" && error.id === "call-0",
  );
  assert.deepEqual(completions(updates), []);
});

test("node-llama-cpp: a prompt that stops mid-call fails at finish", async () => {
  // Abort or maxTokens returns before a `done: true` chunk (LlamaChat.js:1807-1813).
  const stopped = async ({ onFunctionCallParamsChunk }) => {
    onFunctionCallParamsChunk({ callIndex: 0, functionName: "weather", paramsChunk: '{"city":"Par', done: false });
  };
  const updates = [];
  await assert.rejects(
    promptWithToolInputs(stopped, (update) => updates.push(update)),
    (error) => error.code === "INCOMPLETE_JSON" && error.id === "call-0" && error.operation === "finish",
  );
  assert.deepEqual(updates.at(-1).partialValue, { city: "Par" });
});
