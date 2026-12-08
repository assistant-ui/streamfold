# Runnable integrations

From the repository root:

```bash
pnpm install --frozen-lockfile
pnpm examples
node --test examples/integrations.test.mjs
```

The commands above replay decoded event fixtures, not live model requests. They
require no API keys and use public `streamfold` imports. The assistant-ui and
Vercel fixtures are typechecked against the development SDK versions in this
repository. Runtime adapters do not import either SDK.

| File | Input |
| --- | --- |
| `assistant-ui.mjs` | assistant-stream `AssistantStreamChunk` events |
| `vercel-ai.mjs` | AI SDK `UIMessageChunk` events |
| `custom.mjs` | A custom begin/piece/done/cancel protocol |
| `run.mjs` | Runs all three and demonstrates cancellation |
| `integrations.test.mjs` | Examples plus the custom-adapter contract suite |

Each reader in the table accepts a synchronous or
asynchronous event source. Replace its default fixture with your already-decoded
stream. Do not pass raw SSE frames or response-body bytes. Do not iterate a
single-use source twice; place parsing in its existing transport/runtime loop.

```js
import { readToolInputs } from "./assistant-ui.mjs";

for await (const update of readToolInputs(decodedEvents, { signal })) {
  updateStore(update.id, update.partialValue);
  if (update.type === "complete") validateArguments(update.value);
}
```

`decodedEvents`, `signal`, `updateStore`, and `validateArguments` above belong to
your application. Partial values use immutable snapshots, so earlier values
stay unchanged. Lifecycle completion means arguments ended, not that a tool ran.
Keep schema validation, authorization, and tool execution in your application.

Managed consumption finalizes pending calls at normal EOF and disposes on early
exit or failure. Pass the same abort signal to your SDK/transport to cancel the
network request too. The explicit signal and testing subpath require Streamfold
0.1.6 or newer; the three normal-consumption examples also work with 0.1.5.

The assistant-ui adapter is an event translator. This example does not replace
assistant-ui's internal parser or claim an end-to-end performance improvement.
For the separate optional shared-parser backend, pair initialization with cleanup
in the owning application:

```ts
import { initializeAssistantStream, disableAssistantStream } from "streamfold/assistant-ui";

const enabled = await initializeAssistantStream();
// Consume assistant-stream parsers here; false leaves native parsing enabled.
// During application shutdown or hot-module disposal:
disableAssistantStream();
```

Disabling is synchronous and idempotent, prevents pending initialization from
registering later, and leaves existing parsers and other registrations intact.
A cancelled initialization resolves to `false`; a later call can re-enable it.

## OpenAI Agents Runner

The [Runner example](./openai-agents.mjs) streams immutable argument previews
and prints the Runner's final output. It requires `streamfold/openai-agents`
from Streamfold 0.1.22 or newer; 0.1.21 and earlier lack it. Its local weather
tool returns an example forecast. With `OPENAI_API_KEY` and `OPENAI_MODEL` set, run
`node examples/openai-agents.mjs`. Ctrl+C cancels both the request and the reader.

Run `node --test examples/openai-agents.test.mjs` for the credential-free version.
It runs the example with real Chat Completions and Responses models over local
SSE fixtures. Both use the public entry in this checkout.

## LangGraph parallel nodes

Nodes in the same LangGraph step call their models at the same time, and each
call numbers its tool calls from index 0. One `langchain()` reader routes
id-less fragments by index, so starting the second call closes the first one
early and sends the first call's next fragment to the second. With a
no-argument tool, the two calls swap values and nothing fails.
[`langgraph.mjs`](./langgraph.mjs) gives each model call its own reader and pool.

With LangGraph 1.3.0 or newer, use `graph.streamEvents(input, { version: "v3" })`.
Its `run.messages` already yields one handle per model call, and each tool call
ends with its own `content-block-finish`, so arguments complete when the model
finishes them instead of when the graph ends. `readRunToolInputs` reads every
handle at the same time with `langchainStreamEvents`, which requires Streamfold
0.1.22 or newer.

```js
import { readRunToolInputs } from "./langgraph.mjs";

const controller = new AbortController();
const run = await graph.streamEvents(input, {
  version: "v3",
  signal: controller.signal,
});
try {
  for await (const update of readRunToolInputs(run, { signal: controller.signal })) {
    console.log(update.node, update.id, update.partialValue);
  }
} finally {
  // Stops the graph if the loop ends early. LangGraph 1.7.5's run.abort() doesn't.
  controller.abort();
}
```

Updates add the handle's `node` and `namespace`. An `invalid_tool_call`, an
`error` event, a call cut off before its `content-block-finish`, or a snapshot
that rewrites arguments already shown fails the read and stops the other
readers, but not the graph. A model that throws rejects the read with its
error. Core finishes a no-argument call as `invalid_tool_call` and leaves it
out of `tool_calls`, so the read fails for it too. A model that doesn't stream
yields its `tool_call` content blocks whole; calls kept only in `tool_calls`
yield nothing. The root `run.messages` holds model calls made directly by the
graph's nodes; read a subgraph's calls from its own `messages` in
`run.subgraphs`.

On older LangGraph versions, or with `graph.stream`, read
`streamMode: "messages"` instead:

```js
import { readToolInputs } from "./langgraph.mjs";

const controller = new AbortController();
const stream = await graph.stream(input, {
  streamMode: "messages",
  signal: controller.signal,
});

for await (const update of readToolInputs(stream, { signal: controller.signal })) {
  console.log(update.node, update.id, update.partialValue);
}
```

Each `[message, metadata]` tuple is routed by its message ID. LangGraph gives
later chunks of a chat model run the ID of its first chunk when they arrive
without one, and uses `run-<run ID>` when the provider sends none. `langgraph_node` and
`checkpoint_ns` name the node's task, not the model call: a node that calls two
models at once has one of each. The key also includes `checkpoint_ns`, because
providers can supply their own message IDs and some repeat them across
requests. Two calls made at once by one node with the same provider ID can't be
told apart.

Updates add `messageId` and `node` to the usual lifecycle fields; `update.id`
is still the tool call ID. The messages stream mode has no per-call end event,
so arguments complete when the graph stream ends. A failed node, an abort, or
leaving the loop early discards pending arguments and cancels the graph run.
Pass the same signal to `graph.stream` so an abort before reading starts also
stops the run. Models that don't stream emit one whole `AIMessage` without tool
call chunks, which yields nothing.

With several stream modes, pass the `"messages"` payloads to one
`langGraphMessages()` instance yourself. With `subgraphs: true`, each item
also starts with its namespace.

```js
import { langGraphMessages } from "./langgraph.mjs";

const inputs = langGraphMessages({ snapshots: "immutable" });
try {
  const stream = await graph.stream(input, { streamMode: ["messages", "updates"] });
  for await (const [mode, payload] of stream) {
    if (mode === "messages") for (const update of inputs.pushAll(payload)) render(update);
  }
  for (const update of inputs.finish()) render(update);
} finally {
  inputs.dispose();
}
```

`langGraphMessages()` follows the custom adapter contract in
[API.md](../API.md#custom-adapters). Invalid options such as `{ maxBytes: 0 }`
throw `INVALID_OPTIONS` when you call it, even if the stream turns out to be
text-only. After `finish()`, a second `finish()` returns `[]`; after
`finish()` or `dispose()`, `pushAll` throws.

Run `node --test examples/langgraph.test.mjs` without credentials. The tests
build real `@langchain/langgraph` 1.7.5 graphs whose nodes call a scripted
`BaseChatModel`, not a provider integration. It streams `AIMessageChunk` tool
call chunks in a fixed interleaving. The tests cover interleaved index-0 calls
from parallel nodes, two tool calls in one message, a repeated provider message
ID, two model calls in one node, a node that fails mid-call, abort, early exit,
and a multi-mode stream, and check that no parser stays active. Others check
invalid options and a finished or disposed reader. `pnpm
typecheck` checks the example against LangGraph's stream types. The
messages-mode helpers use only published APIs, and their split tests also pass
against `streamfold@0.1.21`. No live model request was made.

The v3 tests read the same scripted chunks after core converts them to
`tool-call-delta` slices. A second scripted model emits `ChatModelStreamEvent`s
itself, for `block-delta` snapshots and `error` events. They cover one call in
fragments, two calls in one model call, parallel nodes, snapshots,
`invalid_tool_call`, an `error` event, a model that throws, a model that
doesn't stream, abort, and early exit.

## LangGraph server runs

`client.runs.stream()` from `@langchain/langgraph-sdk` streams a run from a
LangGraph server. With `streamMode: "messages-tuple"`, its `messages` parts hold
the same `[message, metadata]` tuples as a local `streamMode: "messages"`
stream, so the reader above keeps parallel nodes' tool calls apart here too.
`readRemoteToolInputs` in [`langgraph.mjs`](./langgraph.mjs) passes those
tuples to it. Pass a function that starts the run with the signal it gives you:

```js
import { Client } from "@langchain/langgraph-sdk";
import { readRemoteToolInputs } from "./langgraph.mjs";

const client = new Client({ apiUrl: "http://localhost:2024" });
const controller = new AbortController();

for await (const update of readRemoteToolInputs(
  (signal) =>
    client.runs.stream(threadId, assistantId, {
      input: { messages: [{ role: "user", content: "Plan the trip." }] },
      streamMode: "messages-tuple",
      signal,
    }),
  { signal: controller.signal },
)) {
  console.log(update.node, update.id, update.partialValue);
}
```

Updates carry the same `messageId` and `node` as `readToolInputs`, and
arguments still complete when the stream ends. A remote run needs handling
that a local graph doesn't:

- The SDK yields a failed run's `error` part like any other part, and the
  run's last part, `end`, carries its final status. The reader fails on an
  `error` part, and on an `end` part whose status is `error`, `timeout`,
  `rollback`, or `interrupted`, before any open call completes. The error
  names the status and the run ID. If you pass only the `messages` parts to
  `readToolInputs`, a call still open when the run fails completes anyway: as
  `{}` if it has no arguments yet.
- `interrupted` doesn't mean a human-in-the-loop interrupt. A run that pauses
  at `interrupt()` ends with `success`. In SDK 1.17.0, `dist/ui/channels.js`
  and `dist/ui/orchestrator.js` read `interrupted` and `rollback` alike, as a
  run that was stopped.
- An `end` part with `data: null` resolves, so it is a limit of this check.
  Older servers may send it on every run, and failing on it would break runs
  that succeeded. A run that fails still sends an `error` part, which fails the
  read. The SDK's own lifecycle mapping in `channels.js` reads an `end`
  without a status as a failure.
- Returning from the SDK's stream releases its reader but leaves the response
  body open. Leaving the loop early, an abort, or a failed read aborts the
  signal the reader gave your function, which closes the request. What the
  server then does with the run is up to it; see `onDisconnect` in the SDK's
  run options.

With `streamSubgraphs: true`, subgraph parts are named `messages|<namespace>`
and are read too. Other modes in a `streamMode` array are skipped. The
deprecated `streamMode: "messages"` sends `messages/partial` parts without
tuples, and the reader throws a `TypeError` that names `messages-tuple`.

In `@langchain/langgraph-sdk` 1.17.0, the message manager behind `useStream`
re-parses a message's accumulated tool call arguments at most once every
50 ms rather than on every chunk (`TOOL_CALL_REFRESH_MS` in
`dist/ui/messages.js`). `client.runs.stream` parses no arguments; this reader
parses each fragment as it arrives. No timing comparison was made.

Run `node --test examples/langgraph-remote.test.mjs` without credentials. The
tests run the real `Client` from `@langchain/langgraph-sdk` 1.17.0 with a
mocked `fetch` that answers with a fixed SSE body. Its tuples were recorded
from a real LangGraph 1.7.5 graph whose parallel nodes each stream a call at
index 0, with each message written as the SDK's `toMessageDict` writes it.
They cover those calls, a shared `langchain()` reader that fails on them,
subgraph parts, an `error` part, each `end` status and `data: null`, the
deprecated `messages` mode, early exit, and abort. `pnpm typecheck` checks the example against the SDK's `runs.stream`
types. No LangGraph server was run.

## Pi native events

This requires Streamfold 0.1.22 or newer; 0.1.21 and earlier lack
`streamfold/pi`. With the pinned Pi AI 1.6.0 SDK, pass a function that opens one assistant
message stream. The example shares an abort signal with the provider and
closes the request when you leave the loop early.

```js
import { stream } from "@earendil-works/pi-ai/compat";
import { readToolInputs } from "./pi.mjs";

for await (const update of readToolInputs(signal => stream(model, context, { signal }))) {
  console.log(update.id, update.partialValue);
}
```

Use your configured Pi model and conversation context. To exercise the OpenAI
Chat, Anthropic Messages, and Google Gemini decoders with local SSE fixtures, run
`node --test benchmarks/pi-conformance.test.mjs` from the repository root.

## OpenAI Responses

[`openai.mjs`](./openai.mjs) makes a live OpenAI Responses request and prints
immutable tool-argument previews followed by completed JSON values. It does not
execute the requested tool. From the repository root, set `OPENAI_API_KEY` and
`OPENAI_MODEL` in your environment, then run:

```bash
node examples/openai.mjs
```

Choose a Responses API model that supports function calling. The example forces
the `weather` function so the request produces tool arguments. Press Ctrl+C to
abort; the same signal reaches the SDK request and Streamfold's reader.

To reuse the reader, copy `openai.mjs` alongside your application and install
`openai` and `streamfold`. Importing it makes no request:

```js
import OpenAI from "openai";
import { readToolInputs } from "./openai.mjs";

const client = new OpenAI();
const controller = new AbortController();
const events = await client.responses.create({
  model: process.env.OPENAI_MODEL,
  input: "What is the weather in Paris?",
  tools, // Use your application's function definitions.
  stream: true,
}, { signal: controller.signal });

for await (const update of readToolInputs(events, { signal: controller.signal })) {
  console.log(update.id, update.partialValue);
  if (update.type === "complete") console.log("Final arguments:", update.value);
}
```

`update.id` is the output item ID, not the function's `call_id`. Keep the mapping
to `call_id` in your application's existing response handler if you send tool
results back. Consume the SDK stream once; wrap that same event loop if you also
need text, tool names, or response metadata. The reader ignores non-tool output,
surfaces failed and terminal incomplete responses, and cancels its SDK iterator
on failure or early exit. A complete value has passed JSON parsing; validate its
schema and authorize any tool execution in your application.

If the request also lists a remote MCP server (`{ type: "mcp", ... }` in
`tools`), the same reader previews each `mcp_call` item's arguments while the
model writes them. `update.id` is the `mcp_call` item ID. OpenAI runs that tool,
so a `complete` update means the arguments are final, not that the call
succeeded. A failed remote call keeps its completed arguments and the reader
continues. Read `status`, `output`, and `error` from the final `mcp_call` item
in your own response handler. This needs Streamfold 0.1.22 or newer; 0.1.21
and earlier ignore `mcp_call` items.

Run `node --test examples/openai.test.mjs` without credentials for fragmented SSE
decoding, concurrent calls, remote MCP calls mixed with function calls,
immutable previews, final arguments, errors, cancellation, and the executable
against a local HTTP fixture. `pnpm typecheck` checks the example against
`openai@7.71.0`. These checks do not make live model requests or establish a
performance improvement. The example uses the public
`streamfold/openai` adapter; it does not replace the SDK's own parser.

## OpenAI Chat Completions

[`openai-chat-completions.mjs`](./openai-chat-completions.mjs) reads function tool
arguments from `client.chat.completions.create()`. It requires the
`openAIChatCompletions` export from Streamfold 0.1.20 or newer. From this
checkout, run `node --test examples/openai-chat-completions.test.mjs` for the
credential-free example through the real OpenAI SDK and a local HTTP server.

For your own request, supply a model supporting Chat Completions function tools:

```js
import OpenAI from "openai";
import { readToolInputs } from "./openai-chat-completions.mjs";

const client = new OpenAI();
const controller = new AbortController();
const chunks = await client.chat.completions.create({
  model: process.env.OPENAI_MODEL,
  messages: [{ role: "user", content: "Weather in Paris?" }],
  tools: [{
    type: "function",
    function: {
      name: "weather",
      parameters: {
        type: "object",
        properties: { city: { type: "string" } },
        required: ["city"],
        additionalProperties: false,
      },
    },
  }],
  stream: true,
}, { signal: controller.signal });

for await (const update of readToolInputs(chunks, { signal: controller.signal })) {
  console.log(update.id, update.partialValue);
}
```

Set `OPENAI_API_KEY` and `OPENAI_MODEL` in your application's environment. The
example never executes tools. Validate completed arguments against your schema
before execution. It ignores text, usage, and non-function tools; successful
choice endings complete arguments, while truncation, provider errors, malformed
JSON, or unfinished EOF fail the reader. Pass the same signal to the SDK and
reader to cancel pending network reads. Tests cover OpenAI SDK 7.71.0, local
SSE decoding, interleaved tools, immutable previews, cancellation, and failures.
They do not call a live provider or establish a performance improvement.

Protocol reference: [OpenAI Chat Completions streaming events](https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events).

## OpenRouter chat

From this checkout, run `node --test examples/openrouter.test.mjs` to feed
offline SSE responses through the native SDK and [readToolInputs](./openrouter.mjs).
The example uses the `streamfold/openrouter` subpath, which requires Streamfold
0.1.22 or newer.

For an application request, set `OPENROUTER_API_KEY` and `OPENROUTER_MODEL`
to your key and a model that supports function tools.

```js
import { OpenRouter } from "@openrouter/sdk";
import { readToolInputs } from "./openrouter.mjs";

const sdk = new OpenRouter({ apiKey: process.env.OPENROUTER_API_KEY });
const controller = new AbortController();
const chunks = await sdk.chat.send({
  chatRequest: {
    stream: true,
    model: process.env.OPENROUTER_MODEL,
    messages: [{ role: "user", content: "Weather in Paris?" }],
    tools: [{
      type: "function",
      function: {
        name: "weather",
        parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
      },
    }],
  },
}, { signal: controller.signal });

for await (const update of readToolInputs(chunks, { signal: controller.signal })) {
  console.log(update.type, update.id, update.partialValue);
}
```

## Ollama and Groq

[`openai-compatible.mjs`](./openai-compatible.mjs) makes a streaming weather-tool
request with the OpenAI client and the same Chat Completions reader above. This
also requires Streamfold 0.1.20 or newer.

```bash
# Use an already installed Ollama model that supports streaming function tools.
node examples/openai-compatible.mjs ollama "$OLLAMA_MODEL"

# Set GROQ_API_KEY and choose a Groq model with streaming function-tool support.
node examples/openai-compatible.mjs groq "$GROQ_MODEL"

# Credential-free protocol verification:
node --test examples/openai-compatible.test.mjs
```

The Ollama command uses `http://localhost:11434/v1` with the placeholder key
`ollama`. It requires your local server to be running and does not download a
model. The Groq command uses `https://api.groq.com/openai/v1` and requires
`GROQ_API_KEY`; it never falls back to `OPENAI_API_KEY`. Both providers ignore
`OPENAI_ORG_ID`, `OPENAI_PROJECT_ID`, and `OPENAI_ADMIN_KEY`. Unset
`OPENAI_CUSTOM_HEADERS` before using either provider: the example refuses
nonblank custom headers before sending a request, since the SDK otherwise
forwards them and can replace provider authorization. This also applies to
Groq/Ollama manual smoke checks. Model names are explicit
because availability and tool support vary. Both commands print argument
updates, never execute tools, and cancel on Ctrl+C.

For an existing application, pass your own configured OpenAI client:

```js
import { streamWeather } from "./openai-compatible.mjs";

for await (const update of streamWeather(client, model, { signal })) {
  renderInput(update.id, update.partialValue);
}
```

The tests use **synthetic protocol fixtures**, not captured provider responses:
whole-argument tool chunks with a `tool_calls` ending for Ollama, and interleaved
argument fragments with a `tool_calls` ending and usage metadata for Groq.
Both run through OpenAI SDK 7.71.0's real SSE decoder and verify request routing,
immutable values, failed endings, provider errors, early return, and abort.
The Ollama shape follows its [OpenAI conversion code](https://github.com/ollama/ollama/blob/508d8be9c8a43d6b9f98d6abca099f51320bff2b/openai/openai.go).
No live Ollama or Groq model was tested. This establishes example wiring and
fixture compatibility, not compatibility with every model or provider version.
Ollama's native `/api/chat` object arguments are outside this example's scope.

Provider references: [Ollama OpenAI compatibility](https://docs.ollama.com/api/openai-compatibility),
[Groq OpenAI compatibility](https://console.groq.com/docs/openai), and
[Groq local tool calling](https://console.groq.com/docs/tool-use/local-tool-calling).

## Compatible SDKs and servers

These SDKs and servers work through readers that already ship. The list, the
current limits, and the source of each fixture are in
[INTEGRATIONS.md](../INTEGRATIONS.md#compatible-sdks-and-servers). From this
checkout, run `node --test examples/compatible-providers.test.mjs` for the
offline fixtures. No provider is called.

### Chat Completions SDKs and servers

Groq, Together, and Cerebras SDK streams use the OpenAI method name; Writer's
is `client.chat.chat`. Pass the chunks to the Chat Completions reader above:

```js
import Groq from "groq-sdk";
import { readToolInputs } from "./openai-chat-completions.mjs";

const client = new Groq();
const controller = new AbortController();
const chunks = await client.chat.completions.create(
  { model, messages, tools, stream: true },
  { signal: controller.signal },
);

for await (const update of readToolInputs(chunks, { signal: controller.signal })) {
  console.log(update.id, update.partialValue);
}
```

For vLLM, SGLang, llama.cpp `llama-server`, Ollama, LiteLLM, DeepSeek,
Moonshot/Kimi, Qwen/DashScope, LM Studio, and Azure OpenAI, use the `openai`
SDK with the server's `baseURL` and the same loop. SGLang, vLLM's `pythonic`
parser, Qwen's `id: ""` chunks, Qwen-Omni's `arguments: null`, and LM Studio's
`id: null` chunks need Streamfold 0.1.22 or newer.

`@azure-rest/ai-inference` doesn't decode streams. Parse its SSE messages until
`[DONE]` and pass the chunks on:

```js
import ModelClient from "@azure-rest/ai-inference";
import { AzureKeyCredential } from "@azure/core-auth";
import { createSseStream } from "@azure/core-sse";
import { readToolInputs } from "./openai-chat-completions.mjs";

async function* chatChunks(events) {
  for await (const event of events) {
    if (event.data === "[DONE]") return;
    yield JSON.parse(event.data);
  }
}

const client = ModelClient(endpoint, new AzureKeyCredential(key));
const controller = new AbortController();
const response = await client
  .path("/chat/completions")
  .post({ body: { messages, tools, stream: true }, abortSignal: controller.signal })
  .asNodeStream();
if (response.status !== "200") {
  response.body?.destroy();
  throw new Error(`Azure AI Inference returned ${response.status}.`);
}

const chunks = chatChunks(createSseStream(response.body));
for await (const update of readToolInputs(chunks, { signal: controller.signal })) {
  console.log(update.id, update.partialValue);
}
```

### Anthropic on Bedrock and Vertex AI

`@anthropic-ai/bedrock-sdk` and `@anthropic-ai/vertex-sdk` return the same
Messages events as `@anthropic-ai/sdk`, so `anthropic` reads them directly:

```js
import { AnthropicBedrock } from "@anthropic-ai/bedrock-sdk";
import { readStructured } from "streamfold";
import { anthropic } from "streamfold/anthropic";

const client = new AnthropicBedrock({ awsRegion: "us-east-1" });
const controller = new AbortController();
const events = await client.messages.create(
  { model, max_tokens: 1024, messages, tools, stream: true },
  { signal: controller.signal },
);

for await (const update of readStructured(events, { integration: anthropic, signal: controller.signal })) {
  console.log(update.id, update.partialValue);
}
```

For Vertex AI, create `new AnthropicVertex({ region, projectId })` from
`@anthropic-ai/vertex-sdk` instead.

### Anthropic fine-grained tool streaming

With `eager_input_streaming: true`, invalid or cut-off tool input fails the
read with a `SyntaxError` whose `error.id` names the call. Its `code` says what
was wrong: `INCOMPLETE_JSON` for input cut off, `INVALID_JSON`,
`TRAILING_DATA`, `MISMATCHED_CLOSING`, `UNEXPECTED_TOKEN`, or `EMPTY_INPUT`.
The error doesn't carry the raw text Anthropic suggests sending back, so keep
it as the events pass:

```js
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

const rawInputs = new Map();
try {
  for await (const update of readStructured(keepRawInputs(events, rawInputs), { integration: anthropic })) {
    console.log(update.id, update.partialValue);
  }
} catch (error) {
  // An error without a call id, such as one the SDK throws, isn't about one call's input.
  if (!(error instanceof SyntaxError) || error.id === undefined) throw error;
  // Send this back in the next user message.
  const toolResult = {
    type: "tool_result",
    tool_use_id: error.id,
    is_error: true,
    content: JSON.stringify({ INVALID_JSON: rawInputs.get(error.id) }),
  };
}
```

One bad call ends the read, so other calls in the same message don't complete.
A response body that stops in the middle of a call without an SDK error also
fails with `INCOMPLETE_JSON` and the call's `id`, but with no `error.eventType`.
A `max_tokens` cut-off has `error.eventType === "message_delta"`, so check it
if you'd rather retry a dropped stream than send its text back.

### Cloudflare Workers AI

Raw `env.AI.run(model, { stream: true })` output isn't Chat Completions chunks.
Use the AI SDK provider from `agents/models/ai-sdk` and read `fullStream` with
the [AI SDK reader](./vercel-ai.mjs):

```js
import { createAI } from "agents/models/ai-sdk";
import { streamText } from "ai";
import { readToolInputs } from "./vercel-ai.mjs";

const ai = createAI({ binding: env.AI });
const controller = new AbortController();
const result = streamText({ model: ai(modelId), prompt, tools, abortSignal: controller.signal });

for await (const update of readToolInputs(result.fullStream, { signal: controller.signal })) {
  console.log(update.id, update.partialValue);
}
```

`createWorkersAI` from `workers-ai-provider` works the same way, but it is
deprecated in 4.0.1 and rewrites each call id as
`<id>::cf-wai-tool-call::<random>`.

### Pydantic AI

Pydantic AI's `VercelAIAdapter` streams AI SDK UI message chunks. Read them
with the same reader, for example from the AI SDK's `DefaultChatTransport`:

```js
import { DefaultChatTransport } from "ai";
import { readToolInputs } from "./vercel-ai.mjs";

const transport = new DefaultChatTransport({ api: "/api/chat" });
const controller = new AbortController();
const chunks = await transport.sendMessages({
  trigger: "submit-message",
  chatId,
  messageId: undefined,
  messages,
  abortSignal: controller.signal,
});

for await (const update of readToolInputs(chunks, { signal: controller.signal })) {
  console.log(update.id, update.partialValue);
}
```

### node-llama-cpp

node-llama-cpp reports function-call arguments through a callback, so map its
chunks with `defineAdapter` and push them into one session per prompt. Chunks
carry no id, and calls run one at a time, so the call index is the id:

```js
import { defineAdapter } from "streamfold";

const llamaFunctionParams = defineAdapter(({ chunk, first }) => {
  const id = `call-${chunk.callIndex}`;
  return [
    ...(first ? [{ type: "start", id }] : []),
    { type: "delta", id, text: chunk.paramsChunk },
    ...(chunk.done ? [{ type: "end", id }] : []),
  ];
});

const stream = llamaFunctionParams({ snapshots: "immutable" });
const started = new Set();
let failure;
try {
  await session.prompt("Weather in Paris?", {
    functions,
    onFunctionCallParamsChunk(chunk) {
      if (failure) return;
      try {
        const first = !started.has(chunk.callIndex);
        started.add(chunk.callIndex);
        for (const update of stream.pushAll({ chunk, first })) {
          console.log(update.id, update.partialValue);
        }
      } catch (error) {
        // node-llama-cpp logs callback errors and keeps generating.
        failure = error;
      }
    },
  });
  if (failure) throw failure;
  stream.finish();
} finally {
  stream.dispose();
}
```

A prompt that stops mid-call never sends `done: true`, so `finish()` fails with
`INCOMPLETE_JSON`.

## Manual provider smoke checks

[`live-smoke.mjs`](./live-smoke.mjs) checks one synthetic weather-tool response
through the real SDK and Streamfold. Run a provider separately, using a model
that supports streaming function tools:

```bash
node examples/live-smoke.mjs openai "$OPENAI_MODEL"
node examples/live-smoke.mjs anthropic "$ANTHROPIC_MODEL"
node examples/live-smoke.mjs groq "$GROQ_MODEL"
node examples/live-smoke.mjs ollama "$OLLAMA_MODEL"
```

These commands only print a plan. After reviewing it, append `--apply` to send
one request; `--plan` explicitly selects the default behavior. For example:

```bash
node examples/live-smoke.mjs openai "$OPENAI_MODEL" --apply
```

| Provider | Endpoint | Credential for `--apply` |
| --- | --- | --- |
| OpenAI | `https://api.openai.com/v1/responses` | `OPENAI_API_KEY` |
| Anthropic | `https://api.anthropic.com/v1/messages` | `ANTHROPIC_API_KEY` |
| Groq | `https://api.groq.com/openai/v1/chat/completions` | `GROQ_API_KEY` |
| Ollama | `http://localhost:11434/v1/chat/completions` | None; choose an already installed local model |

The plan includes the exact prompt, expected `{ "city": "Paris" }` input,
endpoint, credential variable name, 256-token output limit, 30-second deadline,
and zero retries. The command does not read credential files or use base-URL
environment overrides. `--apply` is refused when `CI` is set. SIGINT cancels the
request. No tool is executed and no trace is uploaded.

A pass requires exactly one completed input with that value and a successful
terminal event after consuming the response. Text-only output, different
arguments, missing endings, provider failures, and token exhaustion fail the
check. OpenAI/Anthropic force the weather tool; Groq/Ollama receive the same
instruction with a tool definition. Models that need a larger reasoning budget
can exhaust this deliberately small limit; the command does not retry or raise
it automatically.

Stdout contains JSON lines with `schemaVersion: 1`: a `mode: "plan"` record,
then a `mode: "passed"` summary after a successful live run. The summary reports
`completedInputs` and `partialUpdates`, without response contents. SDK logs and
Anthropic tracing are disabled. Errors print a stable code and corrective
message, without raw provider error bodies or credentials. Exit codes are 0
for a plan/pass, 1 for a failed run, 2 for usage/credential errors, and 3 for a
CI refusal.

Run `node --test examples/live-smoke.test.mjs` for offline coverage through the
real SDKs and local HTTP/SSE fixtures, including deadlines and cancellation.
Those tests make no live provider requests and do not establish model
availability, network latency, or live compatibility. The manual command is
not part of the test or release scripts.

## Mistral chat

The `streamfold/mistral` entry accepts the stream returned by
`client.chat.stream`. It requires Streamfold 0.1.22 or newer.
The following example runs alongside [mistral-chat.mjs](./mistral-chat.mjs)
with `@mistralai/mistralai@3.4.0`, a tool-capable `MISTRAL_MODEL`, and
`MISTRAL_API_KEY`.

```js
import { Mistral } from "@mistralai/mistralai";
import { readToolInputs } from "./mistral-chat.mjs";

const client = new Mistral({ apiKey: process.env.MISTRAL_API_KEY });
const controller = new AbortController();
const source = await client.chat.stream({
  model: process.env.MISTRAL_MODEL,
  messages: [{ role: "user", content: "What's the weather in Paris?" }],
  tools: [{ type: "function", function: {
    name: "weather",
    parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  } }],
  toolChoice: "any",
}, { signal: controller.signal });

for await (const update of readToolInputs(source, { signal: controller.signal })) {
  console.log(update.id, update.type, update.partialValue);
}
```

Run `node --test examples/mistral-chat.test.mjs` for an offline example using
the SDK decoder, including a stalled body read cancelled by the caller.

## Mistral conversations

The `mistralConversations` export from `streamfold/mistral` (since 0.1.22) reads
the streams returned by `client.beta.conversations.startStream`,
`appendStream`, and `restartStream`. `mistralChat` gives no updates for these
frames. The following example runs alongside
[mistral-conversations.mjs](./mistral-conversations.mjs) with
`@mistralai/mistralai@3.4.0`, a tool-capable `MISTRAL_MODEL`, and
`MISTRAL_API_KEY`.

```js
import { Mistral } from "@mistralai/mistralai";
import { readToolInputs } from "./mistral-conversations.mjs";

const client = new Mistral({ apiKey: process.env.MISTRAL_API_KEY });
const controller = new AbortController();
const events = await client.beta.conversations.startStream({
  model: process.env.MISTRAL_MODEL,
  inputs: "What's the weather in Paris and Rome?",
  tools: [{ type: "function", function: {
    name: "weather",
    parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  } }],
}, { signal: controller.signal });

for await (const update of readToolInputs(events, { signal: controller.signal })) {
  console.log(update.id, update.type, update.partialValue);
}
```

Each update's `id` is the call's `toolCallId`; answer it with a
`function.result` entry through `appendStream`, and read that stream with a
new `readToolInputs` call. Parallel calls stream side by side, keyed by output
index, and all complete at `conversation.response.done`. A stream that ends
before that event, a `conversation.response.error`, and a delta that can't be
routed to one call reject the read and discard pending inputs. The example
does not run tools or validate their schema.

Run `node --test examples/mistral-conversations.test.mjs` for an offline check
through the SDK's own SSE decoder for all three stream methods. It covers
interleaved parallel calls, a delta the SDK can't decode, an error event, EOF
before `conversation.response.done`, an omitted `output_index`, and a stalled
body read cancelled by the caller. `pnpm typecheck` checks the SDK's stream
types against the example and `mistralConversations`. No live model request
was made.

## Mistral Responses

[`mistral.mjs`](./mistral.mjs) accepts the asynchronous stream returned by
`@mistralai/mistralai`'s Responses API. Copy it into your application alongside
the SDK and `streamfold`. It reuses `streamfold/openai`: Mistral emits compatible
tool-argument events, but the SDK wraps them in `frame.data` and converts
`item_id` to `itemId`. It also converts `incomplete_details` to
`incompleteDetails`. The example normalizes these differences before parsing.

```js
import { Mistral } from "@mistralai/mistralai";
import { readToolInputs } from "./mistral.mjs";

const client = new Mistral({ apiKey: process.env.MISTRAL_API_KEY });
const controller = new AbortController();
const events = await client.responses.create({
  model: process.env.MISTRAL_MODEL,
  input: "What is the weather in Paris?",
  tools: [{
    type: "function",
    name: "weather",
    parameters: {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
      additionalProperties: false,
    },
  }],
  stream: true,
}, { signal: controller.signal });

for await (const update of readToolInputs(events, { signal: controller.signal })) {
  console.log(update.id, update.partialValue);
}
```

Set `MISTRAL_MODEL` to a model supported by the
[Mistral Responses API](https://docs.mistral.ai/studio/conversations/responses).
The example yields immutable tool-argument previews keyed by output item ID,
not `callId`. Failed responses, incomplete responses, and error events reject
iteration and discard pending inputs. Incomplete reasons such as
`max_output_tokens` and `content_filter` appear in the error message and `cause`.
The reused adapter reports `code: "INTEGRATION_ERROR"` and `adapter: "openai"`.
A completed tool input does not guarantee that the overall response succeeded;
continue consuming the stream to observe a later failure. The example does not
execute tools or validate their schema. Breaking the loop cancels the response body. Aborting
`readToolInputs` during a pending read releases the SDK stream lock and cancels
the body with the abort reason. Pass the same signal to `client.responses.create`
to cover the initial request as well.

Run `node --test examples/mistral.test.mjs` for a credential-free check through
the real SDK's SSE decoder. `pnpm typecheck` also checks an actual
`client.responses.create()` stream against this example. These checks use
`@mistralai/mistralai@3.4.0`; they do not make live model requests or establish
an end-to-end performance improvement.

## Bedrock InvokeModel with Claude

`streamfold/bedrock` reads `ConverseStreamCommand` events.
`InvokeModelWithResponseStreamCommand` returns a different stream: each
`chunk.bytes` is one Anthropic Messages stream event as JSON, and the Converse
adapter reads no tool input from it. [`bedrock-invoke-claude.mjs`](./bedrock-invoke-claude.mjs)
decodes those bytes and passes each event to `streamfold/anthropic`, so a
partial input such as `{ city: "San Fran" }` appears before the JSON closes.
It adds no Streamfold subpath.

| Your request | Reader |
| --- | --- |
| `ConverseStreamCommand` | `bedrock` from `streamfold/bedrock` |
| `InvokeModelWithResponseStreamCommand` with a Claude model and an Anthropic Messages body | `readToolInputs` from this example |
| `messages.create({ stream: true })` from `@anthropic-ai/bedrock-sdk` | `anthropic` from `streamfold/anthropic`, [directly](#anthropic-on-bedrock-and-vertex-ai) |

Other models send their own InvokeModel payload formats; this example reads
Claude's only. Copy it alongside your application with
`@aws-sdk/client-bedrock-runtime` and `streamfold`:

```js
import { BedrockRuntimeClient, InvokeModelWithResponseStreamCommand } from "@aws-sdk/client-bedrock-runtime";
import { readToolInputs } from "./bedrock-invoke-claude.mjs";

const client = new BedrockRuntimeClient({ region: process.env.AWS_REGION });
const controller = new AbortController();
try {
  const { body } = await client.send(new InvokeModelWithResponseStreamCommand({
    modelId: process.env.BEDROCK_MODEL_ID,
    contentType: "application/json",
    body: JSON.stringify({
      anthropic_version: "bedrock-2023-05-31",
      max_tokens: 1024,
      tools: [{
        name: "weather",
        input_schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
      }],
      tool_choice: { type: "tool", name: "weather" },
      messages: [{ role: "user", content: "What's the weather in San Francisco?" }],
    }),
  }), { abortSignal: controller.signal });

  for await (const update of readToolInputs(body, { signal: controller.signal })) {
    console.log(update.type, update.id, update.partialValue);
  }
} finally {
  // Leaving the loop early does not close the SDK's response body; aborting does.
  controller.abort();
}
```

`update.id` is Claude's `tool_use` ID. Previews are immutable snapshots, and
calls complete at the event after their `content_block_stop` under the
Anthropic rules in [API.md](../API.md#built-in-sdk-adapters); a `message_delta`
with `stop_reason: "refusal"` fails the read. Text blocks and the
`amazon-bedrock-invocationMetrics` key on the final `message_stop` event are
ignored. Consume the SDK stream once: if you also need text or metrics, decode
`chunk.bytes` in your own loop and push each event to `streamfold/anthropic`.

The SDK throws mid-stream exceptions from its iterator as its own classes, such
as `ThrottlingException` and `ModelStreamErrorException`. The reader rethrows
them unchanged and discards pending inputs; completed inputs are not retracted.
A chunk without `bytes`, or whose bytes aren't UTF-8 JSON, fails the
integration like an Anthropic `error` event: the read rejects with
`code: "INTEGRATION_ERROR"`, `adapter: "anthropic"`, and `eventType: "error"`,
`onDiagnostic` receives `STREAM_ERROR`, and pending inputs are discarded. The
decoding `TypeError` or `SyntaxError` is the error's `cause`. A manual
`bedrockInvokeClaude` stream then rethrows that error from every later call.

Pass the same signal to `client.send` and the reader. Aborting during a pending
read rejects with the signal's reason and aborts the request. Breaking out of
the loop discards pending inputs, but the SDK's event-stream iterator does not
forward `return()` to the response body, so abort the request as the `finally`
block above does.

Run `node --test examples/bedrock-invoke-claude.test.mjs` without credentials.
It sends requests through `@aws-sdk/client-bedrock-runtime` 3.1161.0 with an
offline request handler that returns event-stream bytes, so the SDK's own
deserializer runs. It covers one call in fragments, text before a call, two
calls, mid-stream `throttlingException` and `modelStreamErrorException`, the
final metrics chunk, chunks without bytes or with bytes that aren't UTF-8 JSON,
aborting a pending read, and leaving early; each ends with no streams left in
the pool. `pnpm typecheck` checks the
example against the SDK's `ResponseStream` type. No live Bedrock request was
made.

## Anthropic tool runner

`client.beta.messages.toolRunner({ ...params, stream: true })` from
`@anthropic-ai/sdk` calls your tools until the model stops asking for them. It
yields one `BetaMessageStream` per request, and each of those yields the
Messages events that `streamfold/anthropic` reads.
[`anthropic-tool-runner.mjs`](./anthropic-tool-runner.mjs) gives each turn its
own reader:

```js
import Anthropic from "@anthropic-ai/sdk";
import { betaTool } from "@anthropic-ai/sdk/helpers/beta/json-schema";
import { readToolInputs } from "./anthropic-tool-runner.mjs";

const client = new Anthropic();
const controller = new AbortController();
const weather = betaTool({
  name: "weather",
  description: "Return the forecast for a city.",
  inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  run: async ({ city }) => `Sunny in ${city}`,
});
const runner = client.beta.messages.toolRunner({
  model: process.env.ANTHROPIC_MODEL,
  max_tokens: 1024,
  messages: [{ role: "user", content: "What's the weather in Paris?" }],
  tools: [weather],
  stream: true,
}, { signal: controller.signal });

for await (const update of readToolInputs(runner, { signal: controller.signal })) {
  console.log(update.turn, update.type, update.id, update.partialValue);
}
```

**Don't pass the runner itself to one reader.** `readStructured(runner, {
integration: anthropic })` reads no tool input and doesn't fail: the runner's
items are message streams, not events, so nothing matches. The only sign is a
`NO_TOOL_EVENTS` diagnostic, and the runner still calls your tools.

Updates add the 1-based `turn`; `update.id` is the `tool_use` ID. Without
`runToolsEagerly`, the runner calls a turn's tools after that turn's reader has
finished, then sends their results in the next request. A turn with no tool
call yields nothing. Leaving the loop early, a failed read, or an abort during
a read aborts the request in flight, and no tool from that turn runs. Pass the
same signal to `toolRunner` so an abort also reaches a tool that is running.

Run `node --test examples/anthropic-tool-runner.test.mjs` without credentials.
The tests drive the real runner from `@anthropic-ai/sdk` 1.14.0 with a mocked
`fetch` that answers each request with the next turn as SSE: turn 1 streams a
`weather` call in fragments, and turn 2 answers in text. They check that the
tool runs once and its result goes out in the second request, and cover the
runner passed to one reader, early exit, abort, and a mid-turn `error` event.
`runToolsEagerly` was not tested. `pnpm typecheck` checks the example against
the runner's types. No live model request was made.

## Mastra agents

A Mastra agent's `fullStream` keeps tool input under `payload`:
`tool-call-input-streaming-start`, `tool-call-delta` with
`payload.argsTextDelta`, and `tool-call` with `payload.args`. `vercelAI` reads
none of it. It yields no updates and reports `UNMATCHED_TOOL_EVENT`.
`toAISdkStream(output, { from: "agent" })` from `@mastra/ai-sdk` converts the
chunks to AI SDK UI message chunks, which `vercelAI` reads.
[`mastra.mjs`](./mastra.mjs) does that conversion and covers the two cases the
conversion leaves to you: retried steps and cancellation.

```js
import { Agent } from "@mastra/core/agent";
import { readToolInputs } from "./mastra.mjs";

const agent = new Agent({ id: "weather", name: "Weather", instructions, model, tools });
const controller = new AbortController();

for await (const update of readToolInputs(
  (signal) => agent.stream("What's the weather in San Francisco?", { abortSignal: signal }),
  { signal: controller.signal },
)) {
  console.log(update.type, update.id, update.partialValue);
}
```

| Your stream | Reader |
| --- | --- |
| `agent.stream()` | `readToolInputs` from this example |
| `toAISdkStream(output, { from: "agent" })` | `mastraAgent` from this example, with `readStructured` |
| `output.fullStream` | None; convert it with `toAISdkStream` first |

`update.id` is the model's tool call ID, and previews are immutable snapshots.
A call completes at `tool-input-available` with the arguments from Mastra's
`tool-call` chunk. That is the model's JSON as parsed: Mastra applies the
tool's input schema, with its defaults and transforms, only when it runs the
tool.

The conversion keeps the call ID, the argument text, and the final input, so
the example reads it rather than mapping native chunks. It drops three things:

- `tool-call-input-streaming-end` is not forwarded as `tool-input-end`. Calls
  complete at `tool-input-available` instead.
- `finish-step` loses its finish reason. A call cut off by `length` stays open
  until `finish`, which fails the read with `INCOMPLETE_JSON`.
- The `error` chunk carries only text, and by default that text is the whole
  error as JSON, stack included. The example sends the error's message, so the
  read rejects with an `INTEGRATION_ERROR` whose message is Mastra's. For the
  original error object, pass `onError` to `agent.stream()` or read
  `output.error`.

When a model stream fails mid-call, Mastra can try again in a new step. Its
default error processors retry the model after transient failures such as a
connection reset (`ECONNRESET`), and a `model: [...]` list falls back to the
next model. Nothing closes the call the failed attempt left open.
`vercelAI` alone then fails at `finish` with `INCOMPLETE_JSON`, or with
`DUPLICATE_STREAM` if the new attempt reuses the call ID, while the run itself
succeeds. `mastraAgent` discards calls that are still open when a step starts.
A discarded call gets no further update, so treat a call without a `complete`
update when the loop ends as abandoned. Native chunks have no retry marker
either; only a new `step-start` shows it.

Cancelling the UI message stream does not stop the agent run. Leave a loop
over `toAISdkStream` output early and the model keeps streaming and the tools
keep running. `readToolInputs` passes your function a signal and aborts it
when the loop ends, so pass that signal to `agent.stream()` as `abortSignal`.
Leaving the loop early, a failed read, or aborting your `signal` aborts the
run and cancels the model stream. An abort during a pending read rejects with
the signal's reason. Aborting after a run has finished changes nothing.

Run `node --test examples/mastra.test.mjs` without credentials. The tests run
real `@mastra/core` 1.86.0 agents converted by `@mastra/ai-sdk` 1.12.1, with
a scripted `MockLanguageModelV4` from `ai` 7.0.186 as the model. They cover
native chunks, one call in fragments, two interleaved calls followed by a call
in the next step, a failed run, a model fallback with a new and a reused call
ID, a retry after a connection reset, a call cut off by `length`, aborting a
pending read, leaving early, a failed read, and an already aborted signal.
They check that reads leave no parser in the pool and that cancellation
reaches the model stream. `pnpm typecheck` checks the example against
Mastra's types. No provider model integration was tested and no live model
request was made.

## AI SDK `useChat` transport

`useChat` from `@ai-sdk/react` creates a `Chat`, which extends `AbstractChat`
from `ai`. For each request, `AbstractChat` calls `transport.sendMessages()` and
consumes the `ReadableStream<UIMessageChunk>` it returns, so your app gets
assembled messages, not the chunks. `DefaultChatTransport.sendMessages()` posts
`{ id, messages, trigger, messageId }` to your route and parses the response's
UI message stream into those chunks, which `vercelAI` reads.
[`vercel-ai-chat-transport.mjs`](./vercel-ai-chat-transport.mjs) sends the
request and reads the chunks:

```js
import { DefaultChatTransport } from "ai";
import { readToolInputs } from "./vercel-ai-chat-transport.mjs";

const transport = new DefaultChatTransport({ api: "https://example.com/api/chat" });
const controller = new AbortController();
const messages = [
  { id: "msg_1", role: "user", parts: [{ type: "text", text: "What's the weather in Paris?" }] },
];

for await (const update of readToolInputs(
  transport,
  { chatId: "chat_1", messageId: undefined, trigger: "submit-message", messages },
  { signal: controller.signal },
)) {
  console.log(update.type, update.id, update.partialValue);
}
```

| You have | Reader |
| --- | --- |
| A transport and the request `useChat` would send | `readToolInputs` from this example |
| The stream from `transport.sendMessages()` or `transport.reconnectToStream()` | `vercelAI` with `readStructured` |
| `readUIMessageStream({ stream })` output | None; read the chunks you passed to it instead |

**Don't pass `readUIMessageStream` output to `vercelAI`.** It yields whole
`UIMessage` objects, each a snapshot of the message so far, not chunks. The read
finds no tool input and doesn't fail; the only sign is a `NO_TOOL_EVENTS`
diagnostic. TypeScript rejects the call.

The route can build its response with `streamText(...).toUIMessageStreamResponse()`
or `createAgentUIStreamResponse({ agent, uiMessages })`; the tests use both.
`update.id` is the tool call ID, and previews are immutable snapshots. A call
completes at `tool-input-available` with the input the server parsed. Chunks
for a dynamic tool carry `dynamic: true` and read like any other.

`toUIMessageStreamResponse()` replaces a server error's text with
`An error occurred.` unless the route passes `onError`. The read rejects with
`INTEGRATION_ERROR` and that text.

`readToolInputs` passes your signal to the request and to the read. Leaving the
loop early or aborting cancels the response body. To stop the model too, the
route has to pass its request's signal to `streamText` as `abortSignal`; the
tests model a closed connection as that signal aborting. An already aborted
signal sends no request.

This reads the stream instead of `useChat`, not alongside it. Showing previews
while `useChat` renders the same response needs a transport that tees each
stream; this example doesn't include or test one.

Run `node --test examples/vercel-ai-chat-transport.test.mjs` without
credentials. The tests drive the real `DefaultChatTransport` from `ai` 7.0.186
with a mocked `fetch`. Each request runs a real
`streamText(...).toUIMessageStreamResponse()`, or a `ToolLoopAgent` through
`createAgentUIStreamResponse`, over a scripted `MockLanguageModelV4`. Cancelling
the response body aborts the route's signal, as a closed connection would.
They cover one call in fragments, two interleaved calls, a dynamic tool across
two agent steps, `readUIMessageStream`, a provider error mid-call, leaving
early, an abort during a pending read, and an already aborted signal. Every
tool takes JSON input. `pnpm typecheck` checks the example against the
transport's types. No live model request was made.

A separate run, not checked in, read the same transport with `ai` 5.0.295 and
6.0.340: `streamText` with a tool and with a dynamic tool, an agent
(`Experimental_Agent.respond()` on 5, `ToolLoopAgent` on 6), and
`readUIMessageStream`. All matched 7.0.166, the version pinned then.

## Effect AI

Effect's AI modules ship in the `effect` package as `effect/ai`. Its `AgUi`
module is marked experimental and needs 4.1.0 or newer.
`AgUi.fromStreamParts` converts the parts `LanguageModel.streamText()` streams
into AG-UI events, with `TOOL_CALL_START`, `TOOL_CALL_ARGS`, and
`TOOL_CALL_END` for each call, which `agUI` from `streamfold/ag-ui` reads.
[`effect-ai.mjs`](./effect-ai.mjs) converts the stream and reads it:

```js
import { Effect, Layer, Schema, Stream } from "effect";
import { LanguageModel, Tool, Toolkit } from "effect/ai";
import { readToolInputs } from "./effect-ai.mjs";

const Weather = Tool.make("Weather", {
  parameters: Schema.Struct({ city: Schema.String }),
  success: Schema.String,
});
const WeatherToolkit = Toolkit.make(Weather);
const WeatherHandlers = WeatherToolkit.toLayer({
  Weather: ({ city }) => Effect.succeed(`Sunny in ${city}`),
});

const parts = LanguageModel.streamText({ prompt: "What's the weather in Paris?", toolkit: WeatherToolkit }).pipe(
  Stream.provide(Layer.mergeAll(ModelLayer, WeatherHandlers)),
);
const controller = new AbortController();

for await (const update of readToolInputs(parts, { signal: controller.signal })) {
  console.log(update.type, update.id, update.partialValue);
}
```

`ModelLayer` is your provider's `LanguageModel` layer. Provide every service
the stream needs before you pass it in: the example runs it with
`Stream.toAsyncIterable`, which supplies none, and TypeScript rejects a stream
that still needs one.

| Your stream | Reader |
| --- | --- |
| `LanguageModel.streamText()` parts, services provided | `readToolInputs` from this example |
| `AgUi.fromStreamParts` events, with or without `withRunLifecycle` | `agUI` with `readStructured(Stream.toAsyncIterable(events))` |

`update.id` is the model's tool call ID, and previews are immutable snapshots.
A provider that sends a call whole, without streamed parameters, yields one
update and then `complete`. A call completes at `TOOL_CALL_END`, before Effect
decodes the parameters with the tool's schema. Input that fails the schema
still completes; then the stream fails with an `AiError` whose reason is
`ToolParameterValidationError`, and the read rejects with it. Validate inputs
before you act on them.

How failures reach the read:

- A failed stream, such as a provider error, rejects the read with the original
  `AiError`.
- An `error` part becomes a `RUN_ERROR` event with the fixed message
  `The model reported an error.`, so the read rejects with
  `INTEGRATION_ERROR` and that message. The provider's error goes only to
  Effect's logger.
- `fromStreamParts` drops the finish reason. A call cut off by `length` stays
  open until the stream ends, and the read fails with `INCOMPLETE_JSON`.
- `withRunLifecycle`, which wraps the events for AG-UI clients, turns a failed
  stream into a `RUN_ERROR` with the fixed message `The agent run failed.` and
  logs the cause. Read the events before it to keep the error.

Leaving the loop early, a failed read, or an abort interrupts the stream and
runs its finalizers, including the model stream's. An abort rejects with the
signal's reason, and an already aborted signal never starts the stream.

Run `node --test examples/effect-ai.test.mjs` without credentials. The tests
run the real `LanguageModel.streamText()` from `effect` 4.1.7 with a toolkit
and handler. The model is built with `LanguageModel.make`, the constructor
provider packages use, and streams scripted parts. They cover one call in
fragments, the AG-UI events `fromStreamParts` produces, two interleaved calls,
a whole call, a failed stream, an `error` part, a `length` cut, input that
fails the tool's schema, `withRunLifecycle` events, leaving early, an abort
during a pending read, and an already aborted signal. `pnpm typecheck` checks
the example against Effect's types. No provider package such as
`@effect/ai-openai` was tested, and no live model request was made.

## Interactive assistant-ui demo

The [standalone React demo](./assistant-ui-demo/README.md) consumes the published
Streamfold package through real assistant-ui runtime and tool-rendering
primitives and the existing WeatherWidget, Chart, Timeline, and DataTable UI.
It includes a with/without comparison, a complex trip planner, a live event
inspector, cancellation, concurrent tool calls, and malformed-JSON handling.
All model events and weather data are
fixtures; no API key is required.
