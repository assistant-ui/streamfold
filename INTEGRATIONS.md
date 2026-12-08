# Integration compatibility

Streamfold parses incremental JSON tool arguments. An event adapter reads
already decoded SDK events; it does not replace the provider SDK's own parser,
validate a tool schema, or execute tools. A host parser hook is a separate
integration point.

This matrix records the pinned SDK versions and local evidence checked on
2026-11-18, with Mistral chat, the Agents Runner, and OpenRouter checked on 2026-11-25,
Strands Agents on 2026-11-29, and Mistral Conversations on 2026-11-30. No live
model request was made for this review.
Fixture compatibility does not guarantee support for every model or future SDK
version.

## Event adapters

Nine adapter subpaths shipped by Streamfold 0.1.19. The additional Chat
Completions export requires 0.1.20 or newer. The seven new entries (Pi, OpenAI
Agents, OpenRouter, Mistral chat, Mistral Conversations, LangChain stream
events, and Strands Agents) require 0.1.22 or newer; 0.1.21 and earlier lack
them. SDKs remain application dependencies.

| Event source | Import | SDK tested | Evidence |
| --- | --- | --- | --- |
| assistant-stream chunks | `streamfold/assistant-ui` | `assistant-stream` 0.3.59 | Partial-value and field-state conformance; event/lifecycle fixtures; production demo |
| Vercel AI SDK `fullStream` and UI messages | `streamfold/vercel-ai` | `ai` 7.0.186 | Real `streamText`/UI conversion with a mocked model; transformed final inputs, no-argument tools, skipped text-encoded inputs (also through `DefaultChatTransport`), and failure tests |
| Mistral `chat.stream` | `streamfold/mistral` (`mistralChat`, since 0.1.22) | `@mistralai/mistralai` 3.4.0 | Real SSE decoder, interleaved IDs, whole argument objects, truncation, stalled reader cancellation |
| Mistral Conversations `startStream`, `appendStream`, `restartStream` | `streamfold/mistral` (`mistralConversations`, since 0.1.22) | `@mistralai/mistralai` 3.4.0 | Real SSE decoder for all three methods, interleaved parallel calls, the SDK's `UNKNOWN` fallback, error events, EOF before `conversation.response.done`, stalled reader cancellation, SDK types |
| OpenAI Responses | `streamfold/openai` (`openAI`) | `openai` 7.71.0 | Real SDK SSE decoder with synthetic responses, remote MCP calls, failures, and incomplete endings |
| OpenAI Chat Completions | `streamfold/openai` (`openAIChatCompletions`, since 0.1.20) | `openai` 7.71.0 | 48 protocol tests, 20 SDK tests (also against a packed candidate), Chrome smoke |
| Hugging Face `chatCompletionStream` | `streamfold/openai` (`openAIChatCompletions`; `id: null` continuation chunks need 0.1.22 or newer, #234) | `@huggingface/inference` 4.13.33 source read, not installed or run | Chat Completions handler tests for `id: null` and `id: ""` continuation chunks; no Hugging Face SDK, router, or provider test |
| OpenAI Agents Runner | `streamfold/openai-agents` (`openAIAgents`, since 0.1.22) | `@openai/agents` 0.22.0, `openai` 7.71.0 | Offline Runner and HTTP SSE decoders, handoff across turns, failure, cancellation and final output |
| OpenRouter chat | `streamfold/openrouter` (`openRouter`, since 0.1.22) | `@openrouter/sdk` 1.5.151 (pinned), 1.5.141 (separate fixture run) | Native `chat.send` SSE decoder, interleaved calls, error chunks, length truncation, pending-read cancellation |
| Anthropic Messages and beta Messages | `streamfold/anthropic` | `@anthropic-ai/sdk` 1.14.0 | Real SDK stream decoding, initial inputs, JSON deltas, server tools, beta MCP tool inputs, and `toolRunner` turns |
| Cohere v2 Chat | `streamfold/cohere` | `cohere-ai` 8.3.1 | Real SDK SSE decoder, camelCase conversion, interleaved calls, no-argument calls, terminal failures |
| Amazon Bedrock ConverseStream | `streamfold/bedrock` | `@aws-sdk/client-bedrock-runtime` 3.1161.0 | Real SDK event-stream serialization/deserialization through an injected request handler, including tool blocks without input deltas |
| Gemini Interactions | `streamfold/gemini` | `@google/genai` 3.6.1 (pinned) | Real SDK Interactions SSE decoder, streamed arguments and terminal outcomes, automatic continuation across two synthetic hops |
| LangChain message chunks | `streamfold/langchain` | `@langchain/core` 1.4.1 | Real `AIMessageChunk`/`convertToChunk` objects, indexed and unindexed arguments |
| LangChain stream events (`ChatModelStreamEvent`) | `streamfold/langchain` (`langchainStreamEvents`, since 0.1.22) | `@langchain/core` 1.4.1 (pinned), 1.5.1 (separate run); `@langchain/langgraph` 1.7.5 | Real v3 graphs with scripted chat models: core-converted slices, native snapshot and `error` events, `invalid_tool_call`, parallel handles, a model that throws, whole messages, abort, early exit |
| Pi native `AssistantMessageEvent` | `streamfold/pi` (since 0.1.22) | `@earendil-works/pi-ai` 1.6.0 (pinned) | Offline OpenAI Chat, Anthropic Messages, and Google Gemini GenerateContent decoders, SDK types, split and complete inputs, cancellation |
| Strands Agents `agent.stream()` and model streams | `streamfold/strands` (`strands`, since 0.1.22) | `@strands-agents/sdk` 1.27.0 (pinned) | Offline `Agent` with a scripted model: sequential calls, text, retried and failed model calls, length stops, overlapping blocks, early return and abort, SDK types |
| AG-UI tool argument events | `streamfold/ag-ui` | `@ag-ui/client` and `@ag-ui/core` 1.0.5 | Real client SSE decoding, compact chunk normalization, interleaved and no-argument calls, terminal errors, local HTTP cancellation, and SDK types |

With Pi AI 1.6.0, Gemini's native `google-generative-ai` decoder turns each
complete `functionCall.args` object into one JSON `toolcall_delta`. Offline SSE
fixtures verify multiple calls with supplied and generated IDs, including a
response with no text parts. After a completed call, `MAX_TOKENS`, `SAFETY`,
and EOF without a finish reason each fail the read. Cancelling a pending read
aborts the SDK fetch.

A separate local run on 2026-11-25 checked the native types and the OpenAI
Chat and Anthropic Messages decoders with Pi AI 1.6.1.

The Strands Agents evidence runs a real `Agent` from `@strands-agents/sdk`
1.27.0 with a scripted `Model` subclass, so no Strands provider decoder
(Bedrock, Anthropic, OpenAI, Gemini) was exercised. In that version, the
OpenAI Chat Completions path (`api: "chat"`) starts a second tool block before
the first one stops when the model makes parallel calls. Strands then runs only
the last call, and `streamfold/strands` fails the read instead of guessing.
Leaving the loop early closes the agent stream but does not cancel the provider
request; pass the same signal as the agent's `cancelSignal`.

Mistral Conversations streams send no per-call end event in
`@mistralai/mistralai` 3.4.0: the SDK's `SSETypes` lists `function.call.delta`
but no function-call `done`. `mistralConversations` therefore completes every
call at `conversation.response.done` and fails the read when the stream ends
first. The SDK turns an event that fails its schema into an `UNKNOWN` object,
and defaults an omitted `output_index` to 0, so parallel calls without one
collide at index 0. The adapter fails the read in both cases rather than drop
or misroute argument text. The fixtures follow the SDK's schemas, not a
recorded Mistral response.

Mistral Responses also works through the maintained
[`examples/mistral.mjs`](examples/mistral.mjs) normalization layer, tested with
`@mistralai/mistralai` 3.4.0's real decoder. It unwraps `frame.data` and converts
`itemId` to the existing OpenAI adapter's `item_id`. It also normalizes
incomplete-response details so the existing adapter
rejects failed, incomplete, and error events with their failure details intact.
The example discards pending inputs on failure; completed tool arguments do not
establish success of the entire response. Aborting a pending read releases the
SDK stream lock and cancels the response body.

Claude on Amazon Bedrock `InvokeModelWithResponseStream` works through the
maintained [`examples/bedrock-invoke-claude.mjs`](examples/bedrock-invoke-claude.mjs)
decoder, checked on 2026-11-28 with `@aws-sdk/client-bedrock-runtime` 3.1161.0's
real event-stream deserializer and an offline request handler. Each
`chunk.bytes` is one Anthropic Messages stream event; the example parses it and
reuses `streamfold/anthropic`. `streamfold/bedrock` reads ConverseStream only
and yields no tool input from these bodies. The SDK throws mid-stream
exceptions such as `ThrottlingException` from its iterator, and the reader
rethrows them after discarding pending inputs. Leaving the loop early does not
close the SDK's response body, so abort the request signal on exit.

LangGraph's `streamMode: "messages"` works through
[`examples/langgraph.mjs`](examples/langgraph.mjs), checked on 2026-11-28 with
`@langchain/langgraph` 1.7.5 and `@langchain/core` 1.4.1. It gives each model
call, keyed by checkpoint namespace and message ID, its own `langchain()`
reader. Real graphs with a scripted streaming chat model cover parallel nodes
that interleave index-0 calls, a node that fails mid-call, abort, and early
exit. No provider chat model integration was tested.

LangGraph's `graph.streamEvents(input, { version: "v3" })` works through
`langchainStreamEvents`, checked on 2026-11-29 with the same pins and in a
separate run with `@langchain/core` 1.5.1. Each `run.messages` handle is one
model call, so the example's `readRunToolInputs` gives each its own reader and
reads them at the same time. A call completes at its `content-block-finish`,
not at the end of the run. From the published packages' types and source:

- `@langchain/langgraph` 1.3.0 is the first release with v3 and `run.messages`;
  1.2.9 has neither. 1.3.0 accepts `@langchain/core` ^1.1.44.
- `@langchain/core` added the `tool-call-delta` type in 1.2.19, and its chunk
  conversion sends it from 1.3.0. Earlier releases send each tool call's
  arguments as `block-delta` snapshots, which the reader also accepts.
- Core 1.5.1 deprecates calling a chat model's own `streamEvents()` without a
  `version`. LangGraph's v3 doesn't use that method, and the tests pass with
  1.5.1, so no pinned dependency changed.
- Every core release checked, a sample from 1.1.43 through 1.5.1, finishes a
  tool call with no argument text as `invalid_tool_call`. With 1.4.1 and 1.5.1
  the graph's message leaves it out of `tool_calls`, and the read fails for a
  no-argument tool.
- In LangGraph 1.7.5, `run.abort()` does not stop the graph; aborting the
  `signal` passed to `streamEvents` does.

Only core 1.4.1 and 1.5.1 with LangGraph 1.7.5 were run. Real graphs with
scripted chat models cover one call in fragments, two calls in one model call,
parallel nodes, snapshot deltas, `invalid_tool_call`, an `error` event, a model
that throws, a model that doesn't stream, abort, and early exit. No provider
chat model integration was tested.

Runs on a LangGraph server work through `readRemoteToolInputs` in
[`examples/langgraph.mjs`](examples/langgraph.mjs), checked on 2026-11-30 with
`@langchain/langgraph-sdk` 1.17.0, now pinned, and its `@langchain/core` 1.4.1
peer. `client.runs.stream(threadId, assistantId, { streamMode: "messages-tuple" })`
yields `messages` parts holding the same `[message, metadata]` tuples as the
local messages stream mode, so one `langchain()` reader per model call keeps
parallel nodes' calls apart. From the SDK's source and tests:

- It yields a failed run's `error` part instead of throwing, and the final
  `end` part carries the run's status. The example fails the read on an
  `error` part and on an `end` status of `error`, `timeout`, `rollback`, or
  `interrupted`; passing only `messages` parts on would complete arguments for
  a failed run. A human-in-the-loop interrupt ends with `success`, and
  `dist/ui/channels.js` and `dist/ui/orchestrator.js` read `interrupted` and
  `rollback` as a stopped run.
- An `end` part with `data: null` still resolves, since older servers may send
  it on every run; a failed run still sends an `error` part. The SDK's own
  lifecycle mapping in `channels.js` reads it as a failure.
- Returning from its stream releases the reader but leaves the response body
  open, so the example aborts the request when the loop ends.
- `useStream`'s message manager re-parses a message's accumulated tool call
  arguments at most once every 50 ms (`TOOL_CALL_REFRESH_MS` in
  `dist/ui/messages.js`). `client.runs.stream` parses no arguments.

The real `Client` ran against a mocked `fetch` whose tuples were recorded from
a real LangGraph 1.7.5 graph's messages stream. No LangGraph server was run,
and the server's own serialization was not checked.

Anthropic's `client.beta.messages.toolRunner({ ...params, stream: true })` works
through [`examples/anthropic-tool-runner.mjs`](examples/anthropic-tool-runner.mjs),
checked on 2026-11-30 with `@anthropic-ai/sdk` 1.14.0. The runner yields one
`BetaMessageStream` per request, and the example gives each its own `anthropic`
reader. Passing the runner itself to one reader reads no tool input and
doesn't fail; it reports only `NO_TOOL_EVENTS`, and the runner still calls the
tools. The real runner ran against a mocked `fetch`: turn 1 previews the tool
input, turn 2 has no tool call, and the tool runs once. Early exit, abort, and
a mid-turn `error` event abort the request before the tool runs.
`runToolsEagerly` was not tested.

Hugging Face's `chatCompletionStream` works through `openAIChatCompletions`. From
`@huggingface/inference` 4.13.33's source, read on 2026-11-30 without
installing it, the SDK parses each SSE `data` line and yields it unchanged,
stops at `[DONE]`, and throws on a chunk with an `error` field. Its types
(`@huggingface/tasks` 0.22.32) declare each tool call delta's `id` as a string,
but a provider's `id: null` reaches the reader as sent. Since 0.1.22 (#234),
SGLang's `id: null` continuation chunks keep the call's first ID; 0.1.21 and
earlier reject them. A call whose chunks all carry `id: ""` still fails closed
with `INTEGRATION_ERROR` at its first chunk; no provider is known to send that.
Returning from the SDK's stream releases its reader without closing the
response body, so pass `signal` in the request options and abort it on exit.
No Hugging Face SDK, router, or provider was run.

Mastra agents work through [`examples/mastra.mjs`](examples/mastra.mjs),
checked on 2026-11-29 with `@mastra/core` 1.86.0 and `@mastra/ai-sdk` 1.12.1.
Neither package peers on `ai`; `@mastra/core` reaches it through `chat`'s
optional `ai` peer (`^6.0.182 || ^7.0.0`), which the pinned `ai` 7.0.186
satisfies. An agent's native `fullStream` yields no tool input to
`streamfold/vercel-ai`; the example converts it with `toAISdkStream(output,
{ from: "agent" })` and reads the UI message chunks with `vercelAI`. It
discards calls left open when Mastra retries a model or falls back to the next
one mid-call, and aborts the run on early exit, because cancelling the UI
message stream does not stop it. Real agents with a scripted
`MockLanguageModelV4` cover one and two calls, a failed run, retries and
fallbacks, a call cut off by `length`, abort, and early exit. No provider
model integration was tested.

With `@google/genai` 3.6.1, a streamed `interactions.create()` that stops at
the per-request decode limit continues automatically: the SDK sends the next
request with the hop's `continuation_token` and `previous_interaction_id`, and
yields both hops' events, each with its own `interaction.created` and
`interaction.completed`, unchanged. A mocked `fetch` returns two synthetic hops
in which a function call cut off in the first hop resumes at a restarted index
in the second. Whether the Gemini API restarts indices or repeats `step.start`
for a cut-off call was not checked against the live API; the SDK doesn't
document either.

Gemini's adapter targets **Interactions**, not native GenerateContent object
arguments. The Ollama example below targets its OpenAI-compatible endpoint,
not native `/api/chat` object arguments. Completed argument objects do not need
incremental string parsing.

## OpenAI-compatible tool calls without an index

Checked on 2026-12-08 with offline fixtures through `openai` 7.71.0's
`chat.completions.create({ stream: true })` decoder. No server was called, and
no fixture is a recorded response; each one names its source. Streamfold 0.1.22
and newer read these shapes; 0.1.21 and earlier do not. The
[API reference](API.md#built-in-sdk-adapters) lists the rules.

| Server | Shape | Source | Result |
| --- | --- | --- | --- |
| Gemini OpenAI-compatible endpoint | Whole calls with no `index`, `id: "0"`, `finish_reason: "stop"` | Bug reports quoting gemini-2.0-flash-exp and gemini-1.5-pro-latest output ([59886](https://discuss.ai.google.dev/t/59886), [58174](https://discuss.ai.google.dev/t/58174)); vercel/ai's openai-compatible chunk schema notes "google does not send index" | Reads each call by its ID; fails if a later call repeats `"0"` |
| Gemini 2.5 | `id: ""` and no `index` | A non-streaming report for gemini-2.5-pro-exp-03-25 ([77073](https://discuss.ai.google.dev/t/77073)) | Fails: the call has no usable ID |
| Fireworks | No `index`; continuations with `id: null` | Its API reference's `DeltaMessage` schema. Low confidence: its function-calling guide reads `tool_call.index` | Reads it |
| Cerebras | `index: null`, `id: null` on continuations | `@cerebras/cerebras_cloud_sdk` 1.92.0 types only | Reads it |
| LiteLLM proxy | Each chunk's calls numbered from 0, so one whole call per chunk arrives at index 0 with a new ID | `litellm/types/utils.py` lines 1709-1727 at `5da7b23` | Reads it when each earlier call is complete; fails otherwise |

Each SDK decoder handles a missing `index` differently:

- `openai` 7.71.0's `create({ stream: true })` passes chunks through unchanged.
  Its `chat.completions.stream()` helper throws `invalid tool call index:
  undefined`, so pass the `create` stream to `openAIChatCompletions`.
- `@openrouter/sdk` 1.5.151 requires `index` and throws a `ZodError`.
- `@mistralai/mistralai` 3.4.0 fills a missing `index` with 0, like LiteLLM.
- `@openai/agents` 0.22.0 keys calls by `index` in its own accumulator. Given two
  calls without one, its Runner returns a single call under the first ID with
  both argument strings joined. `openAIAgents` reports the two calls
  separately, so its updates no longer match the call the Runner executes.

Without an index, Streamfold can tell calls apart only by ID. It fails when a
chunk has neither and more than one open call could take its arguments.

## AG-UI client boundary

The AG-UI checks added on 2026-11-19 use the real `HttpAgent` client with
synthetic responses and a local HTTP server. The client expands `TOOL_CALL_CHUNK`
into `TOOL_CALL_START`, `TOOL_CALL_ARGS`, and `TOOL_CALL_END` before invoking
subscribers. Feed those normalized events to `agUI`; raw compact chunks are not
part of Streamfold's adapter contract.

`HttpAgent` logs subscriber exceptions instead of rejecting `runAgent()` for
them. Capture Streamfold errors inside `onEvent`, abort the request, and rethrow
after the run. Dispose pending pool entries on every exit, including caller
cancellation. For example (also type-checked in `tests/ag-ui-sdk.ts`):

```ts
const pool = createStructuredStreamPool({ snapshots: "immutable" });
const stream = agUI(pool);
const errors: unknown[] = [];
try {
  await agent.runAgent({}, {
    onEvent({ event, agent }) {
      if (errors.length) return;
      try {
        for (const update of stream.pushAll(event)) consume(update);
      } catch (error) {
        errors.push(error);
        agent.abortRun();
      }
    },
  });
  if (errors.length) throw errors[0];
} finally {
  for (const id of pool.activeIds) pool.abort(id);
}
```

Here `agent` is your `HttpAgent` and `consume` handles previews and completed
inputs; act only on `complete` updates. Pending calls are discarded on exit.
Import `createStructuredStreamPool` from `streamfold` and `agUI` from
`streamfold/ag-ui`. These checks do not contact a live AG-UI backend.

## Compatible SDKs and servers

These SDKs and servers need no adapter of their own; their streams already fit
a shipped reader. Checked on 2026-12-01 on main (86ad240) with the offline
fixtures in [`examples/compatible-providers.test.mjs`](examples/compatible-providers.test.mjs).
Each fixture names the file and line, at a pinned version or commit, or the doc
URL its shape comes from. None is a recorded response, and no provider or
server was called. Snippets are in
[examples/README.md](examples/README.md#compatible-sdks-and-servers).

### Chat Completions-compatible SDKs and servers

Read these with `openAIChatCompletions` from `streamfold/openai`. Servers are
reached through the `openai` SDK with a `baseURL`, and each fixture runs through
`openai` 7.71.0's real decoder. Rows marked **0.1.22** need Streamfold 0.1.22 or
newer; 0.1.21 and earlier fail with `INTEGRATION_ERROR` ("tool id changed" or
"tool type changed") or `INVALID_CHUNK`.

| Provider or server | Stream detail the fixture covers | Result |
| --- | --- | --- |
| Groq (`groq-sdk`) | `x_groq` metadata on chunks | Works |
| Together (`together-ai`) | id, type, and name repeated on every chunk | Works |
| Cerebras (`@cerebras/cerebras_cloud_sdk`) | Tool calls that carry `index` | Works. Through 0.1.22, TypeScript rejects the SDK's chunk type, whose `choices`, `delta`, and tool `index` are optional and nullable |
| Writer (`writer-sdk`, `client.chat.chat`) | Writer fields such as `graph_data` in the delta | Works |
| vLLM `qwen3_coder`, `qwen3_xml`, `granite`, `mistral`, `kimi_k2`, `llama3_json`, `hermes`, `deepseek_v3`, gpt-oss (`openai`) | Name first, then arguments. `llama3_json` puts the whole arguments in the finish chunk; `hermes` and `deepseek_v3` can send the name and the first arguments as two entries in one chunk | Works |
| vLLM with `tool_choice: "required"` or a named tool | `name: null` continuations; a named tool finishes with `stop` | Works |
| vLLM `pythonic` | `id: null` continuations | **0.1.22** |
| SGLang | `id: null` and `name: null` continuations, then a separate finish frame | **0.1.22** |
| llama.cpp `llama-server` | id and name repeated when the parsed name grows; usage chunk | Works |
| Ollama `/v1` | Each call whole in one chunk | Works |
| LiteLLM proxy | `type` on every chunk | Works |
| DeepSeek | id, type, and name on the first chunk only | Works |
| Moonshot/Kimi | `weather:0` ids; a `builtin_function` call sent in one chunk is skipped | Works |
| Qwen/DashScope compatible mode | `id: ""` continuations | **0.1.22** |
| Qwen-Omni | Audio chunks and the same id on every chunk. Its docs show `arguments=None` on the first chunk, which can't be told apart from an omitted field | Works when omitted; `null` needs **0.1.22** |
| LM Studio | A raw capture with `type` on continuations | Works |
| LM Studio | `id: null` and `type: null` continuations, as its docs print them | **0.1.22** |
| Azure OpenAI | A prompt-filter chunk with empty `choices`; annotation chunks after the finish | Works |
| Azure AI Inference (`@azure-rest/ai-inference`) | The SDK doesn't decode streams; parse its `createSseStream` messages until `[DONE]` | Works |

The Groq, Together, and Writer fixtures also passed through `groq-sdk` 1.6.0,
`together-ai` 1.3.0, and `writer-sdk` 3.0.0's own decoders in a scratch install.
They aren't devDependencies here.

Streams whose tool calls have no `index`, from Cerebras, Fireworks, or
Gemini's OpenAI-compatible endpoint, are covered in
[OpenAI-compatible tool calls without an index](#openai-compatible-tool-calls-without-an-index);
they also need 0.1.22 or newer.

Current limits:

- A `finish_reason` other than `stop` or `tool_calls` fails the read. That
  includes Together's `eos` and DeepSeek's `insufficient_system_resource`.
- Azure's asynchronous content filter can send `finish_reason:
  "content_filter"` after a call completed. The read fails, but the call's
  `complete` update was already yielded.
- A Kimi `builtin_function` call split across chunks fails with
  `INTEGRATION_ERROR`: a later fragment has no `type`, so it can't be told
  apart from a function call that lost its first chunk.

### Anthropic on Bedrock and Vertex AI

`@anthropic-ai/bedrock-sdk` 1.2.0 and `@anthropic-ai/vertex-sdk` 1.1.4 build
`messages` and `beta.messages` from the base SDK, so `create({ stream: true })`
returns the base SDK's `Stream` of Messages events. Pass it to `anthropic`
unchanged. The Bedrock client turns the AWS event stream back into SSE before
the base SDK decodes it (`src/core/streaming.ts:45-95`); the Vertex client
re-exports the base SDK's streaming module (`src/core/streaming.ts:1`). With the
real clients, fixed credentials, and an injected `fetch`, both completed a
tool call through `anthropic` on `messages` and `beta.messages` in a scratch
install. Bedrock 1.2.0 needs `@anthropic-ai/sdk` 1.16.0 or newer, and this
repository pins 1.14.0, so neither is a devDependency. The
[InvokeModel example](examples/README.md#bedrock-invokemodel-with-claude) is
for `@aws-sdk/client-bedrock-runtime`; users of the Bedrock SDK don't need it.

### Anthropic fine-grained tool streaming

With `eager_input_streaming: true` on a tool, the API streams its input
without validating it, so a block can close with cut-off or invalid JSON
([Anthropic docs](https://platform.claude.com/docs/en/agents-and-tools/tool-use/fine-grained-tool-streaming)).
Through `@anthropic-ai/sdk` 1.14.0's decoder:

- Input cut off at `max_tokens` fails the read with `INCOMPLETE_JSON` at
  the `message_delta` after its `content_block_stop`. Invalid input fails at
  the `content_block_delta` that broke it, with `INVALID_JSON`,
  `TRAILING_DATA`, `MISMATCHED_CLOSING`, or `UNEXPECTED_TOKEN` depending on
  what was wrong; whitespace-only input fails with `EMPTY_INPUT`. Each is a
  `SyntaxError`, and `error.id` is the call's id.
- A response body that ends in the middle of a call ends the SDK's iteration
  without an error. The read then fails with `INCOMPLETE_JSON` and the call's
  id at EOF, so `error.eventType` is `undefined`.
- The error doesn't carry the raw text, which Anthropic suggests sending back
  as `{"INVALID_JSON": "<raw text>"}` in an `is_error` tool result. Keep it
  yourself as the events pass; the example shows how.
- One bad call ends the read. Other calls in the same message, including ones
  already streaming, don't complete.

### Cloudflare Workers AI

Raw `env.AI.run(model, { stream: true })` output isn't Chat Completions chunks.
Of its three formats, the native `response`/`tool_calls` frames and the
Anthropic events from Claude models give `openAIChatCompletions` no error, no
tool input, and a `NO_TOOL_EVENTS` diagnostic. The OpenAI-style frames fail
with `INTEGRATION_ERROR`, because they never send a `finish_reason`; 0.1.21 and
earlier fail one chunk earlier, on a final tool call with no `index`.

Use an AI SDK provider instead and read `streamText().fullStream` with
`vercelAI`:

- `createAI` from `agents/models/ai-sdk` (`agents` 0.34.1) reads all three
  formats and keeps the upstream ids, such as `toolu_1` and `call_1`. It
  generates one only when a frame has none, as native frames don't.
- `workers-ai-provider` 4.0.1 reads the native and OpenAI-style formats, not
  Anthropic events, and rewrites every id as `<id>::cf-wai-tool-call::<random>`.
  Key your UI by the rewritten id; the provider strips the suffix when it sends
  results back. This version deprecates its `createWorkersAI` in favor of
  `createAI`.

Both packages ran in a scratch install against a fake `binding.run`. The
frames were rebuilt from the two packages' parsers, not captured from Workers
AI. In the repository, a `MockLanguageModelV4` that emits the provider's parts
covers the `vercelAI` side.

### Pydantic AI

Pydantic AI's `VercelAIAdapter` (2.77.0) writes the AI SDK UI message stream,
so read its chunks with `vercelAI`. A call completes at `tool-input-available`,
which Pydantic AI sends after it validates the arguments. An `error` frame
fails the read, and so does the `tool-input-error` it sends for invalid
arguments with `sdk_version` 6 or 7. The fixture runs through `ai` 7.0.186's
`DefaultChatTransport`, which parses and validates each frame; Pydantic AI
itself wasn't run.

### node-llama-cpp

node-llama-cpp 3.22.4 reports function-call arguments through the
`onFunctionCallParamsChunk` callback, not a stream, so map its chunks with
`defineAdapter`. Chunks carry no id; calls run one at a time, so
`call-${callIndex}` is unique within one `prompt()`. node-llama-cpp logs an
error thrown in the callback and keeps generating, so keep the first error and
throw it after the prompt. A function without parameters sends no chunks. A
prompt that stops mid-call, from an abort or `maxTokens`, never sends
`done: true`, and `finish()` fails with `INCOMPLETE_JSON`. The tests call the
callback directly; node-llama-cpp wasn't installed.

## AI SDK `useChat` transports

`DefaultChatTransport` responses work with `vercelAI` as it is.
[`examples/vercel-ai-chat-transport.mjs`](examples/vercel-ai-chat-transport.mjs)
shows how, checked on 2026-12-08 with `ai` 7.0.186. `useChat` from `@ai-sdk/react` creates
a `Chat`, which extends `AbstractChat` from `ai` (read in `@ai-sdk/react`
4.0.192's source, not installed). `AbstractChat` passes the
`ReadableStream<UIMessageChunk>` from `transport.sendMessages()`, or
`reconnectToStream()` on resume, to `processUIMessageStream` and exposes only
assembled messages. The example calls `sendMessages()` itself and reads those
chunks; it doesn't read them alongside `useChat`.

`readUIMessageStream` doesn't work here: it yields whole `UIMessage`
snapshots, not chunks, so `vercelAI` reads no tool input, doesn't fail, and
reports only `NO_TOOL_EVENTS`.

The real transport ran against a mocked `fetch` whose routes run real
`streamText(...).toUIMessageStreamResponse()` and `ToolLoopAgent` with
`createAgentUIStreamResponse` over a scripted `MockLanguageModelV4`. That
covers one call in fragments, interleaved calls, a dynamic tool across agent
steps, a provider error (the route masks its text as `An error occurred.` by
default), early exit, and abort. Every tool takes JSON input. A separate run,
not checked in, repeated the tool, dynamic tool, agent, and
`readUIMessageStream` checks with `ai` 5.0.295 (`Experimental_Agent`) and
6.0.340 (`ToolLoopAgent`). No route was served over HTTP.

## Effect AI

Effect AI response streams work with `agUI` as it is.
[`examples/effect-ai.mjs`](examples/effect-ai.mjs) shows how, checked on
2026-12-01 with `effect` 4.1.7, where the AI modules are `effect/ai`. `AgUi.fromStreamParts`
converts the parts `LanguageModel.streamText()` streams into AG-UI events; its
source marks it experimental and since 4.1.0. Streamed parameters become
`TOOL_CALL_START`, `TOOL_CALL_ARGS`, and `TOOL_CALL_END`, and a call that
arrives whole becomes the same three events with its parameters as one JSON
fragment. From the tests and 4.1.7's source:

- A call completes at `TOOL_CALL_END`, before Effect decodes its parameters
  with the tool's schema. Input that fails the schema completes, then the read
  rejects with `ToolParameterValidationError`.
- A failed stream rejects the read with the original `AiError`. An `error`
  part becomes `RUN_ERROR` with the fixed message `The model reported an
  error.`; the part's error goes only to Effect's logger.
- The finish reason is dropped, so a call cut off by `length` fails with
  `INCOMPLETE_JSON` when the stream ends.
- `AgUi.withRunLifecycle` turns a failed stream into `RUN_ERROR` with the fixed
  message `The agent run failed.` and logs the cause. It closes calls left open
  only when the stream ends normally.
- Leaving the loop early or aborting interrupts the stream through
  `Stream.toAsyncIterable`, which runs the model stream's finalizers.

The tests run the real `LanguageModel.streamText()` with a toolkit over a model
built with `LanguageModel.make` that streams scripted parts. No provider
package, such as `@effect/ai-openai` 4.1.7, was run, and neither was
`AgUiServer`.

`effect` 4.1.7 is an exact root dev dependency. It has no dependencies or
install scripts and takes 69 MiB in 3,243 files once installed. pnpm also
links it into the optional `effect` peer of two packages Mastra installs:
`@standard-community/standard-json`, whose `^3.20.0 || ^4.0.0` it meets, and
`@standard-community/standard-openapi`, whose `^3.20.0` it doesn't. That one
is a peer warning; the Mastra example tests still pass.

## Examples and version requirements

The following changes are merged. Chat Completions and the compatible-provider
examples require Streamfold 0.1.20 or newer; they are absent from 0.1.19.

| Example | Evidence | Version boundary |
| --- | --- | --- |
| [Chat Completions](examples/openai-chat-completions.mjs) | Real OpenAI 7.71.0 SDK decoder, interleaved tools, immutable previews, cancellation and failures | Uses `openAIChatCompletions` from `streamfold/openai`, since 0.1.20 |
| [Ollama/Groq](examples/openai-compatible.mjs) | 15 fixture/CLI tests also pass against a packed candidate using OpenAI 7.71.0; no live providers | Requires 0.1.20; one shared parser and explicit endpoint configuration |
| [OpenAI Responses](examples/openai.mjs) | 9 example tests, including real SDK/local HTTP and cancellation | Uses the existing Responses adapter |
| [Assistant-ui demo](examples/assistant-ui-demo) | 24 unit tests, production build, 7 browser tests | Published-release pin is recorded in its manifest and lockfile |

The opt-in [manual provider smoke command](examples/README.md#manual-provider-smoke-checks)
checks OpenAI, Anthropic, Groq, and Ollama one at a time. It prints a plan until
`--apply` is supplied. Its SDK/local HTTP tests are offline evidence; no live
provider result is claimed here.

## Host parser hooks and upstream work

| Host | What ships in Streamfold | Upstream status and limit |
| --- | --- | --- |
| assistant-stream / assistant-ui | `initializeAssistantStream()` optionally registers a parser backend; `disableAssistantStream()` removes its registration or cancels pending setup; the event adapter is independent | [assistant-ui #10700](https://github.com/assistant-ui/assistant-ui/pull/10700) documents setup. Earlier release verification exercised npm `assistant-stream` 0.3.57 with Streamfold 0.1.19. The initializer returns `false` when the host registration API is unavailable; check its result. The demo's comparison uses event adapters, not this replacement hook. |
| Vercel AI SDK | `createToolInputParser` from `streamfold/vercel-ai` | [Vercel #24197](https://github.com/vercel/ai/pull/24197) proposes the host hook. A Streamfold adapter export does not mean the upstream hook is released. |
| Harness AI SDK, LangGraph, and Mastra transports | The same `createToolInputParser` factory | [Harness #527](https://github.com/assistant-ui/harness-sdk/pull/527) remains a draft for API review. It currently needs a version-scoped `ai@7.0.149` patch. Local tests: 510 passed, one cloud timeout also reproduced on main. |
| Anthropic SDK | Released event adapter | [Anthropic #1291](https://github.com/anthropics/anthropic-sdk-typescript/pull/1291) is an integration example; it does not replace the SDK's default parser. |

Upstream PR status is a dated snapshot. Follow each PR for its current outcome;
do not infer release availability from a passing local test or an open proposal.

## Verification and limits

Run the checked-in SDK fixtures and type boundaries without credentials:

```bash
pnpm install --frozen-lockfile
pnpm typecheck
node --test benchmarks/*conformance.test.mjs benchmarks/sdk-cases.test.mjs benchmarks/ag-ui-sdk.test.mjs examples/mistral*.test.mjs examples/bedrock-invoke-claude.test.mjs examples/mastra.test.mjs examples/langgraph-remote.test.mjs examples/anthropic-tool-runner.test.mjs examples/compatible-providers.test.mjs
pnpm check
pnpm pack:check
```

All 32 published 0.1.19 runtime/declaration files were also compared byte-for-byte
with the source used by these repository checks; they match.

The repository's SDK fixture tests cover protocol conversion and parser
lifecycle. They do not measure network/model latency or guarantee end-to-end
application speedups. See the [published performance report](benchmarks/SDK_ADAPTER_REPORT.md)
for exact payloads, snapshot modes, noise controls, and rendering scope.
