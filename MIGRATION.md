# Migration guide

Use Streamfold after your provider has decoded its HTTP or SSE response and
before partial tool input enters application state:

```text
decoded tool-call events → Streamfold → store/runtime/UI
```

Pass JSON argument deltas, not raw response bodies or SSE frames.

## 1. Install

```bash
pnpm add streamfold
```

Streamfold is ESM-only. Its Rust/Wasm engine is bundled, so projects do not
need Rust, native build tools, or provider SDK dependencies.

## 2. Choose an entry point

| Project shape | Use |
| --- | --- |
| One isolated JSON stream | `createStructuredStream()` |
| Interleaved tool calls | `createStructuredStreamPool()` |
| Decoded SDK events | `readStructured(events, { integration })` |
| Unsupported event protocol | `defineAdapter(mapEvent)` with `readStructured` |

## 3. Replace repeated parsing

Many implementations append each delta and reparse the complete prefix:

```ts
let text = "";

function append(delta: string) {
  text += delta;
  return parsePartialJson(text);
}
```

Replace that accumulator with one retained parser:

```ts
import { createStructuredStream } from "streamfold";

const input = createStructuredStream();

function append(delta: string) {
  return input.push(delta).partialValue;
}

function finish() {
  const final = input.finish().partialValue;
  input.dispose();
  return final;
}
```

Feed only new deltas. `partialValue` is a live value updated in place by default.
Use `createStructuredStream({ snapshots: "immutable" })` for stable, frozen
snapshots that work with reference-equality-based stores. Reactive stores can
also apply `changes` to consume compact `set`, `append`, and `complete` patches.

## 4. Handle concurrent calls

Use one pool when tool-call deltas can be interleaved:

```ts
import { createStructuredStreamPool } from "streamfold";

const inputs = createStructuredStreamPool();

function onToolEvent(event: ToolEvent) {
  if (event.type === "start") {
    return inputs.start(event.id);
  }
  if (event.type === "delta") {
    return inputs.push(event.id, event.delta);
  }
  if (event.type === "end") {
    return inputs.finish(event.id);
  }
  if (event.type === "abort") {
    inputs.abort(event.id);
  }
}
```

Create one pool per upstream response or session. Call `finish(id)` on normal
completion and `abort(id)` when a call is cancelled.

## 5. Use an SDK integration

Import the adapter matching your decoded event stream:

| Event source | Import |
| --- | --- |
| assistant-stream / assistant-ui | `streamfold/assistant-ui` |
| Vercel AI SDK | `streamfold/vercel-ai` |
| OpenAI Responses | `openAI` from `streamfold/openai` |
| OpenAI Chat Completions (since 0.1.20) | `openAIChatCompletions` from `streamfold/openai` |
| OpenAI Agents Runner (since 0.1.22) | `streamfold/openai-agents` |
| OpenRouter chat (since 0.1.22) | `streamfold/openrouter` |
| Mistral `chat.stream` (since 0.1.22) | `mistralChat` from `streamfold/mistral` |
| Mistral Conversations (since 0.1.22) | `mistralConversations` from `streamfold/mistral` |
| Anthropic Messages | `streamfold/anthropic` |
| Cohere v2 Chat (since 0.1.15) | `streamfold/cohere` |
| Amazon Bedrock ConverseStream (since 0.1.15) | `streamfold/bedrock` |
| Gemini Interactions | `streamfold/gemini` |
| LangChain message chunks | `streamfold/langchain` |
| LangChain stream events (since 0.1.22) | `langchainStreamEvents` from `streamfold/langchain` |
| Pi native events (since 0.1.22) | `streamfold/pi` |
| Strands Agents (since 0.1.22) | `streamfold/strands` |
| AG-UI events | `streamfold/ag-ui` |

Chat Completions requires its named `openAIChatCompletions` factory. The
`createStructuredStream` alias in `streamfold/openai` remains Responses-only.
Unlike adapters that finalize pending calls at EOF, Chat Completions requires a
successful choice `finish_reason`; a truncated stream fails even if its current
argument text is valid JSON. Anthropic, Gemini, Bedrock, Cohere, AG-UI, and
Vercel also fail at EOF when a call has started but received no argument text
and its closing event (`content_block_stop`, `step.stop`, `contentBlockStop`,
`tool-call-end`, `TOOL_CALL_END`, or Vercel's `tool-input-end`, `tool-call`, or
`tool-input-available`) never arrived.

Every adapter follows the same pool and lifecycle pattern:

```ts
import { createStructuredStreamPool } from "streamfold";
import { createStructuredStream } from "streamfold/assistant-ui";

const toolInputs = createStructuredStream(
  createStructuredStreamPool({ snapshots: "immutable" }),
  { onDiagnostic: (diagnostic) => console.warn(diagnostic) },
);

for await (const event of decodedEvents) {
  for (const update of toolInputs.pushAll(event)) {
    updateToolInput(update.id, update.partialValue, update.changes);
  }
}

const completedCalls = toolInputs.finish();
```

`pushAll` preserves every call update in a multi-call event. Check
`update.type === "complete"` for finalized arguments, not `update.complete`,
which describes JSON syntax only. The final `finish()` result includes calls
already completed during the loop, plus any remaining calls.
Existing `push(event)` consumers continue to work; replace the singular return
handling with a loop to adopt batch updates. Do not call both for one event.

Initialize Streamfold in the transport or runtime layer. UI components should
receive partial values or patches rather than create parsers during render.

### assistant-stream / assistant-ui internals

The adapter translates assistant-stream events into one pool entry per tool
call. It uses `path` to associate later deltas with the `toolCallId` announced
at the start:

| Decoded event | Streamfold action |
| --- | --- |
| `part-start` with a `tool-call` part | Start `toolCallId` and remember its `path` |
| `text-delta` | Push `textDelta` to the call at that `path` |
| `tool-call-args-text-finish` | Finish that call and remove its path mapping |
| Response completion | Finish any calls still active |

When migrating assistant-stream itself, replace the internal hot path that
appends a delta and reparses the full accumulated argument text. Keep its
public events, final validation, tool execution, error handling, and UI state
contract unchanged. The parser belongs in the stream reader or runtime, not in
a React component.

To cancel one call, create the adapter with your own pool and call
`pool.abort(toolCallId)`. The adapter ignores that call's later `text-delta`
and `tool-call-args-text-finish` events, and the other calls continue. Through
0.1.22, the next delta failed the read instead. An adapter error aborts every
active call.

The `streamfold/assistant-ui` adapter itself depends only on the event shape
above and loads no assistant-stream or assistant-ui runtime code.
`initializeAssistantStream()` is the exception: it loads `assistant-stream`
with a dynamic import, so install it when you opt into the shared parser.
`assistant-stream` is an optional peer dependency; this repository also keeps
it as a development dependency so the conformance suite can compare behavior
with its existing partial parser.

## 6. Add an unsupported protocol

Map decoded events to ordered operations. `defineAdapter` owns the pool and
`readStructured` owns iteration, EOF finalization, and cleanup. Depend only on
the event fields you need; provider SDKs are not runtime dependencies.

```ts
import { defineAdapter, readStructured } from "streamfold";

type MyEvent =
  | { type: "tool-start" | "tool-end" | "tool-abort"; id: string }
  | { type: "tool-delta"; id: string; delta: string }
  | { type: "text-delta"; delta: string };

const adapter = defineAdapter((event: MyEvent) => {
  switch (event.type) {
    case "tool-start": return [{ type: "start", id: event.id }];
    case "tool-delta": return [{ type: "delta", id: event.id, text: event.delta }];
    case "tool-end": return [{ type: "end", id: event.id }];
    case "tool-abort": return [{ type: "abort", id: event.id }];
    // Text and any other event carry no tool input.
    default: return [];
  }
});

for await (const update of readStructured(decodedEvents, {
  adapter,
  limits: { snapshots: "immutable" },
  signal: controller.signal,
})) {
  updateToolInput(update.id, update.partialValue);
  if (update.type === "complete") validateArguments(update.value);
}
```

`decodedEvents`, `controller`, and the update/validation callbacks belong to your
application. Pass the same signal to the transport to cancel network activity.
Use the [runnable examples](examples/README.md) for complete, credential-free
programs and `streamfold/testing` contract tests for a custom protocol. The
signal option and test kit require 0.1.6 or later.

## 7. Roll out safely

1. Run Streamfold beside the current parser in shadow mode.
2. Compare every final value with `JSON.parse(finalText)`.
3. Test nested input, Unicode splits, escapes, malformed JSON, interleaved
   calls, cancellation, and configured limits.
4. Measure with production-like payload and chunk sizes.
5. Switch the store or UI reader after mismatches stay at zero.
6. Remove the previous prefix parser.

Keep schema validation, authorization, and tool execution checks outside
Streamfold. For one-shot JSON or very large chunks, plain `JSON.parse` can be
simpler and faster.

See the [API reference](API.md) for limits and return types and the
[benchmark report](benchmarks/SDK_ADAPTER_REPORT.md) for measured crossover
points.
