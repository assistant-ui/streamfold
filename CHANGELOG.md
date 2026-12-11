# Changelog

## Unreleased

- Keep a long string compact while it streams in small deltas. JavaScript
  engines store `a + b` as a node that points at both strings, so every append
  kept a node and the delta: on Node 24, an open 1 MiB string streamed in
  4-character deltas, each a new string as SDK events deliver them, held 14.8
  bytes of heap per character in a scanner and 24 in a pool, which also kept
  every delta for `finish()`. Streamfold now joins every 1,024 appends to one
  string into a flat block, and a pool joins its stored deltas the same way.
  The same string holds 1.2 bytes per character in a scanner and 2.3 in a
  pool. Streaming 1 MiB through a pool takes 12–14% less time, and at 8 MiB a
  pool's `finish()` takes 11 ms instead of 74. Values, `partialValue`
  identity, and `changes` are unchanged in both snapshot modes.
- Build scanner, pool and built-in integration updates as object literals
  instead of spreading the parser state into each one, so pool pushes and
  `readStructured` spend less time per update. Updates keep the same keys in
  the same order in both snapshot modes. Typed updates from a pool from another
  copy of the package, a subclass that overrides `push`, the caller's own pool,
  or a `push` wrapped on the pool or on `StructuredStreamPool.prototype`, such
  as by tracing, still carry every key that `push` returns.
- **Behavior change:** Malformed input reports the same error `code` and
  `byteOffset` however it is split into pushes. The scanner checks a chunk's
  brackets and limits before the parser reads any of it, but it skips most
  syntax, so a whole-document push reported a later bracket error than the same
  text in smaller chunks. `{"a":1x}}` failed with `TRAILING_DATA` at 8 when
  pushed whole and with `INVALID_JSON` at 6, the `x`, when split before the
  `}}`. `[x,[[[` with `maxDepth: 3` failed with `MAX_DEPTH_EXCEEDED`, which
  points at the limit, instead of `INVALID_JSON` at 1. A whole push now reports
  what split pushes already did: the first byte the parser rejects, or
  `MAX_DEPTH_EXCEEDED` only when the bracket that exceeds the limit is that
  byte or an earlier one. A bracket or separator after a top-level number or
  literal and whitespace, such as `1 }`, now fails with `TRAILING_DATA` in
  every split; it reported `UNEXPECTED_TOKEN` unless a push ended at the
  whitespace. `MAX_BYTES_EXCEEDED` still rejects a whole push and reports the
  bytes accepted before it. Valid input is unchanged.
- Add new object keys and array items to live and immutable snapshots by
  assignment instead of `Object.defineProperty`, so no property descriptor is
  built for each one. Streaming 16 KB of records in 256-character chunks took
  13–20% less median time in both modes (Node 24, Apple M1). A key found
  anywhere on the prototype chain, such as `__proto__`, `constructor`,
  `toString`, or one added to `Object.prototype`, is still defined, so it stays
  an own data property and doesn't run an inherited setter while the root
  object or array is open. A push that opens and closes the root, including
  complete initial input passed to `start` and a `finish(id, finalText)`
  replacement, still runs a setter added to `Object.prototype`, as in 0.1.22.
  No API changes.
- Speed up pushes of short deltas, such as 2–8 character model tokens. Each
  push created a `DataView` and a `Uint8Array` over Wasm memory, encoded the
  chunk with `TextEncoder`, and called into Wasm twice for `bytesSeen`. The
  views are now kept until Wasm memory grows, chunks of up to 64 ASCII
  characters are copied without `TextEncoder`, and `bytesSeen` is counted in
  JavaScript. On Node 24 (Apple M1), a 16 KB tool call streamed in 2–8
  character deltas takes 16–21% less time, and 256-character deltas are
  unchanged. Values, patches, `bytesSeen` and errors are unchanged.
- Spend less CPU on each streamed event. `readStructured` without a `signal`
  now creates two fewer promises per event, a `defineAdapter` adapter builds
  ordinary pool updates without spreading them, per-event bookkeeping skips array writes
  that change nothing, and `getFieldState` no longer looks up the value it
  already knows is partial. Updates, field states, cleanup, and errors are
  unchanged. On Node 24 (Apple M1), `benchmarks/managed-reads.mjs` at load
  5–6 measured 15–22% less median time reading 1,000 ignored events without
  a `signal`, and 12–15% less for a 191-event tool call, over six runs with
  an independent A/A within 3%. On a more loaded machine (load 7–106), one
  streamed tool call read through `readStructured` used 7–20% less median
  main-thread CPU across the OpenAI Responses, Chat Completions, Anthropic,
  Vercel AI, and Gemini adapters, against an A/A spread of up to 5%. A repeat at load 5–16 measured
  10% less for Anthropic and 5% for OpenAI Responses, against A/A spreads of
  7% and 6%. Reads with a `signal`, and `getFieldState` on a 2,000-key
  object, showed no change beyond noise.
- Name the SDK versions the integration tests run against: `openai` 7.71.0,
  `ai` 7.0.186, `@openrouter/sdk` 1.5.151, and `assistant-stream` 0.3.59. The
  docs still named the versions from before the development dependencies were
  updated. The behavior they describe holds at the new versions:
  `@openrouter/sdk` still throws a `ZodError` on a tool call without an
  `index`, and `openai`'s `chat.completions.stream()` helper still rejects one.
  No library code changed.
- Fix `OpenAiChatCompletionsEvent` rejecting Chat Completions chunks that
  `openAIChatCompletions` reads and API.md documents. The type required
  `choices`, `delta`, and a tool call's `index`, and rejected `null` in those
  and in `delta.tool_calls`, `error.message`, and a tool call's `id`, `type`,
  `function.name`, and `function.arguments`. A `@cerebras/cerebras_cloud_sdk`
  1.92.0 stream, whose types declare these fields optional and nullable,
  failed to type-check when passed to `readStructured` with
  `openAIChatCompletions`, as did typed chunks in the shapes SGLang, vLLM,
  LM Studio, Fireworks, and Gemini's OpenAI-compatible endpoint send. The type
  now accepts them. A choice still needs a numeric `index`, and Responses
  events are still rejected. Runtime behavior is unchanged.
- **Behavior change:** TypeScript code that reads `OpenAiChatCompletionsEvent`
  needs null checks. `choices`, a choice's `delta`, and a tool call's `index`
  are now optional, and they, `delta.tool_calls`, `error.message`, and a tool
  call's `id`, `type`, `function.name`, and `function.arguments` accept
  `null`. A function that compiled against 0.1.22 and reads
  `event.choices.flatMap(...)` now fails with `TS18049: 'event.choices' is
  possibly 'null' or 'undefined'`. Default each field where you read it, such
  as `event.choices ?? []` and `choice.delta?.tool_calls ?? []`; MIGRATION.md
  has an example. Code that only passes events to `openAIChatCompletions` or
  `readStructured` still compiles.
- Fix one tool call whose arguments never close crashing the whole process.
  Each finished item in an open array or object kept a field-state node of
  about 90 bytes, so `[0,0,0,…` sent in small deltas by a malicious or broken
  OpenAI-compatible server retained 207 MiB of heap at 4 MiB of input, where
  `JSON.parse` retains 20 MiB. With `--max-old-space-size=512`, V8 aborted the
  process at about 8 MiB, inside the default 16 MiB `maxBytes`, and that ends
  every stream, not just the one call. Field states now keep one entry per
  open container on the path being written: the same input retains about
  23 MiB and the read fails with `MAX_BYTES_EXCEEDED` at 16 MiB. Field states
  of values you don't edit are unchanged.
- Fix a partial number just over 800 characters failing every stream with
  `WASM_TRAP` when Wasm memory runs out, instead of failing its own stream with
  `WASM_OUT_OF_MEMORY` as 0.1.22 documents. Past 800 characters, a partial
  number's patch is rewritten as `0.<800 digits>e<exponent>`, which can be up
  to 6 bytes longer than the prefix it replaces, but only the prefix's length
  was reserved. The extra bytes grew the patch buffer with an allocation that
  aborts on failure, so near the 4 GiB wasm32 limit the shared instance
  trapped. The reservation now covers the longest rewritten patch. Values were
  never wrong.
- **Behavior change:** in live mode, `getFieldState` reads an open object's
  finished keys from `partialValue`, so after you edit that object, a key you
  removed reads as `"partial"` and a key you added reads as `"complete"`.
  0.1.22 reported the reverse. Array items, immutable snapshots, and values
  you don't edit are unchanged.
- **Behavior change:** OpenAI Responses fails the read with `UNKNOWN_STREAM`
  when a delta for a call arrives after its `.done` event, as the Vercel AI
  adapter already did for a delta after completion. 0.1.22 started a second
  call with the same ID, so `finish()` returned two completions for one call
  and an app could run the tool twice. `openAIAgents` reads Responses events
  the same way. In `langchain`, a chunk that repeats a completed call's ID no
  longer starts the call again either: without argument text it is ignored,
  and with argument text the read fails with `UNKNOWN_STREAM`. `langchain`
  accepts the ID again after `finish()`.
- Fix the custom adapter example in MIGRATION.md failing on the first event
  that isn't a tool event. Its mapper had no `default` case, so a text or ping
  event returned `undefined` and the read failed with `INTEGRATION_ERROR` ("An
  adapter mapper must return an array"). The example now returns `[]` for
  other events, as the API.md example does.
- Fix the Anthropic fine-grained tool streaming recovery example. It caught
  only `INVALID_JSON` and `INCOMPLETE_JSON`, so input such as `{"a":1}}`
  (`TRAILING_DATA`), `{"a":1]` (`MISMATCHED_CLOSING`), a leading `}`
  (`UNEXPECTED_TOKEN`) or whitespace (`EMPTY_INPUT`) was rethrown and the raw
  text was never sent back. Every one of these is a `SyntaxError` with the
  call's `id`, and the example now checks for that. It also says how to tell
  a `max_tokens` cut-off from a body that stopped mid-call, which fails the
  same way at EOF with no `error.eventType`. No library code changed.
- **Behavior change:** `readStructured` rejects with `signal.reason` when its
  signal is aborted during the final `finish()`, as API.md documents, for
  example by an `onDiagnostic` that aborts on `NO_TOOL_EVENTS` for a
  text-only stream. 0.1.22 resolved normally: the signal was only checked
  before each yielded update, and a finish with nothing left to yield had
  none.
- Fix `pushAll()` returning `undefined` when an `onDiagnostic` callback pushes
  into the same built-in integration stream. The nested call replaced the
  stream's shared update batch and cleared it on return, so the outer event's
  updates were lost, and `readStructured` then threw an uncoded
  `TypeError: updates is not iterable`. Each call now keeps its own batch and
  restores the outer event type for later diagnostics.
- **Behavior change:** when a `push` or `pushAll` that an `onDiagnostic`
  callback makes fails a built-in integration stream, the outer `push` or
  `pushAll` throws the same error. 0.1.22 returned from the outer call
  (`pushAll` with `undefined`, `push` with its update), and only the next call
  threw.
- Fix `pool.abort(id)` failing the whole read when it cancels one call of a
  built-in adapter. MIGRATION.md documents it as the way to cancel a call, but
  the call's next delta threw `UNKNOWN_STREAM` from the adapter, which then
  aborted every other call. Adapters that start a call on its first delta
  (OpenAI Responses, Mistral, and `langchain` for chunks without an index)
  restarted it mid-document instead, and a completion that carries the final
  input completed it anyway. The adapter now drops a cancelled call's
  remaining deltas and its completion, and the other calls finish. That
  includes a second completion event for the call, such as Vercel AI's
  `tool-call` after `tool-input-end`, or `response.output_item.done` after an
  OpenAI Responses MCP call's `.done`. A new start event with the same ID still
  begins a new call, so retries that reuse an ID keep working with adapters
  that have start events. With the Vercel AI adapter, so does a completion for
  that ID after a later `start-step`, which a Mastra retry can send without a
  start. `langchain` has no start event: the chunk that carries an ID starts
  the call, so chunks that repeat a cancelled call's ID are dropped, even at a
  new index, until `finish()`. Cancelling still fails the whole read in two
  cases: a Chat Completions stream that reuses a tool index for the next call
  (LiteLLM) or sends no index, where the adapter needs the cancelled call's
  complete arguments to tell where the next call starts, and a Gemini call
  cancelled in a hop that cuts it off, which the next hop's `step.start`
  resumes as a new call that starts mid-document.
- Fix the Vercel AI adapter dropping a call in a later step that reuses the ID
  of a call an earlier step completed and sends only its `tool-call` or
  `tool-input-available`. A provider that reuses IDs across steps without
  streaming the input, or a retry of a completed call, lost the new call with
  no update and no diagnostic, as 0.1.22 did. After a `start-step`, that
  completion now starts and completes a new call. A repeated completion in the
  same step, or in a stream without step events, is still ignored, and a call
  cancelled with `pool.abort(id)` stays closed until the next `start-step`.

## 0.1.22

- Add a tested example for AI SDK `useChat` transports.
  `examples/vercel-ai-chat-transport.mjs` sends a request through
  `DefaultChatTransport.sendMessages()`, the call `useChat` makes, and reads
  the UI message chunks it returns with `vercelAI`, so input such as
  `{ city: "San Fran" }` appears before the JSON closes. Static tools, dynamic
  tools, and `ToolLoopAgent` responses all read this way. Passing
  `readUIMessageStream` output to `vercelAI` instead reads no tool input and
  doesn't fail; it yields whole messages, and the only sign is a
  `NO_TOOL_EVENTS` diagnostic. No adapter changed.
- Add a tested Effect AI example. `examples/effect-ai.mjs` converts a
  `LanguageModel.streamText()` stream from `effect/ai` with
  `AgUi.fromStreamParts` and reads the AG-UI events with `agUI`. A failed
  stream rejects the read with the original `AiError`, and leaving the loop
  early or aborting interrupts the model stream. `effect` 4.1.7 is a new
  exact dev dependency. No adapter changed.
- **Behavior change:** Every built-in integration factory checks its arguments
  when called and throws one `INVALID_OPTIONS` `TypeError` that lists every
  problem and sets `adapter`. Options or limits passed where the pool goes,
  such as `anthropic({ maxBytes: 1024 })` or
  `openAIChatCompletions({ onDiagnostic })`, used to be accepted and then fail
  on the first tool event or at `finish()` with an uncoded `TypeError`,
  `pool.activeIds is not iterable`. The error now names the argument and shows
  the call:
  `anthropic(createStructuredStreamPool(limits), { onDiagnostic })`. An
  `options` that isn't an object or `undefined`, and an `onDiagnostic` that
  isn't a function or `undefined`, used to be ignored and now throw too,
  including an `onDiagnostic` passed to `readStructured` beside `integration`.
  Pools are still recognized by their methods, so one from another copy of
  Streamfold works, and other option keys are still ignored.
  `mistralConversations` already checked its arguments; it now shares this
  check, and its message adds the corrected call.
- **Behavior change:** `readStructured` checks its arguments before it creates
  a session and rejects the first `next()` with one `INVALID_OPTIONS` error that
  names every problem. Previously `signal: null` rejected with an uncoded
  `TypeError` and then crashed the process with an unhandled rejection from
  inside the reader. A `signal` that isn't an `AbortSignal`, such as `{}` or
  `{ aborted: false }`, a source that can't be iterated, such as `42`, `{}`, or
  `null`, and missing options all failed with uncoded `TypeError`s, and adapters
  and most integrations ignored an `onDiagnostic` that isn't a function. Omit
  `signal` and `onDiagnostic` or pass `undefined` instead of `null`. Missing or
  non-object options used to throw at the call and now reject from `next()`,
  like other invalid options.
- `vercelAI` skips tool calls whose input is text-encoded instead of failing
  the read. `ai` 7.0.142 and later mark OpenAI custom (free-form) tool input
  with `inputEncoding: "text"` on `tool-input-start`, and its deltas are raw
  text. The reader parsed them as JSON and failed with `INVALID_JSON`, losing
  every later call in the stream. It now ignores every event for that call,
  including an invalid final input, and emits a new `SKIPPED_TOOL_CALL`
  diagnostic. JSON calls in the same stream still stream and complete, from
  `fullStream`, `toUIMessageStream()`, and `DefaultChatTransport`.
- Give three errors a Streamfold `code`, so `isStructuredStreamError` accepts
  them and callers can switch on the code. Each message now says how to fix
  it, and no message or `cause` carries argument text.
  - `WASM_UNAVAILABLE`: the runtime has no `WebAssembly`, as in Node.js
    started with `--jitless`. Scanner creation, pool `start()`,
    `prepareStreamfold()`, and `readStructured` threw a plain
    `Error("Streamfold requires WebAssembly support")`.
  - `LIVE_SNAPSHOT_MODIFIED`: the next push could not update a live
    `partialValue` because the caller froze, sealed, or made part of it
    non-extensible (Immer's auto-freeze and a deep `Object.freeze` both do),
    or deleted a property still receiving updates. The frozen case threw the
    engine's `TypeError`, such as `Cannot redefine property: city`, which named
    the key; the deleted case threw a `TypeError` with no code. Both are still
    `TypeError`s.
  - `UNSAFE_KEY`: `createToolInputParser` from `streamfold/vercel-ai` found a
    `__proto__` key or a `constructor.prototype` path. It is still a
    `SyntaxError`.
- Keep a push that leaves a deep document open from running Node out of
  memory. Every patch copied its whole path, so a push's heap grew with its
  values times their depth: on Node 24, 0.19 MiB of numbers nested 128 deep
  retained 226 MiB, and 1.9 MiB ran out of memory under
  `--max-old-space-size=512`, far below the 16 MiB `maxBytes` default.
  Patches under the same prefix now share a path deeper than eight segments
  and build its array when `path` is first read. The 0.19 MiB push retains
  30 MiB, as it does at depth 1, and the 1.9 MiB push completes in a 404 MiB
  heap. Patch shapes, values, and order are unchanged. A deep `path` is an
  own getter, so `console.log` shows it as `[Getter/Setter]`; see `API.md`.
- Free a long string's buffers once its patch is read, so unfinished streams
  no longer use up the Wasm memory that every stream in a process shares. A
  push of string text kept its UTF-8 copy and UTF-16 text until the string
  closed, and its UTF-16 patch until the next push. On Node 24, twelve pool
  streams each fed `{"a":"`, nearly 16 MiB of text, and one more byte grew Wasm
  memory to 657 MiB, about 48 MiB more per stream, so default limits could
  reach the 4 GiB wasm32 ceiling before 256 streams. They now hold 97 MiB, the
  peak of one push, which later pushes reuse. Oversized buffers are freed whole
  rather than shrunk, because a shrunk buffer split the freed memory so the
  next stream's buffers didn't fit.
- **Behavior change:** a stream that runs out of Wasm memory throws
  `WASM_OUT_OF_MEMORY`, a `RangeError` with `byteOffset`, and other streams
  continue. Previously the failed allocation trapped the shared instance: that
  stream and every other open stream threw `WASM_TRAP`, and the message asked
  for the input to be reported. Creating a stream without room for its parser
  throws the same code instead of an uncoded `Error`.
- Fix pushes failing with an uncoded `RangeError` ("Start offset … is outside
  the bounds of the buffer") once their input buffer was placed above 2 GiB of
  Wasm memory.
- **Behavior change:** Anthropic drops tool calls that a refusal cut off before
  a fallback model took over, and fails the read on a refusal with no
  fallback. With server-side `fallbacks` or the SDK's
  `betaRefusalFallbackMiddleware`, the refused model's open blocks close and a
  `fallback` content block starts before the fallback model's events.
  Previously the closed call completed, as `{}` when no input had arrived, and
  a call the middleware closed mid-JSON failed the read with
  `INCOMPLETE_JSON` even though the fallback model went on to answer.
  Anthropic's guide leaves those calls out of the turn. A call now completes
  when the stream moves on from it: at the next `content_block_start` other
  than `fallback`, at the `message_delta` that ends the message, or at the end
  of the source, as the SDK's eager tool runner does. Completions arrive one
  event later than at `content_block_stop`. A `fallback` block discards open
  and waiting calls without an update or a diagnostic. A `message_delta` with
  `stop_reason: "refusal"` fails the read with `INTEGRATION_ERROR`, aborts
  waiting calls, and keeps the event as `cause`; previously the calls stayed
  completed. A call completed before the refusal is not retracted.
- Read Chat Completions tool calls that have no `index`, or `index: null`, as
  Gemini's OpenAI-compatible endpoint, Fireworks, and Cerebras can send. These
  failed with "tool.index must be a nonnegative integer". A chunk with a new
  nonempty ID starts a call, and a chunk with neither index nor ID continues
  the latest open call. Rather than guess, the read fails with
  `INTEGRATION_ERROR` when such a chunk could belong to another call: another
  open call is still incomplete, the chunk names a function but has no ID, or
  it adds argument text to a call that is already complete.
  `openAIAgents`, `openRouter`, and `mistralChat` share this handler.
- **Behavior change:** a new tool call ID at an index whose call already holds
  complete JSON now completes that call and starts the new one. LiteLLM numbers
  each chunk's calls from 0 when the upstream sends no index, and the Mistral
  SDK fills a missing index with 0, so separate calls arrive at index 0. These
  failed with "tool id changed". When the earlier call's JSON is incomplete, or
  is a number or a bare literal such as `true`, the read still fails.
- **Behavior change:** `gemini` keeps function calls open across the
  continuation hops of `@google/genai`'s `automatic_continuation`, which is on
  by default. The SDK yields an intermediate `interaction.completed` with
  status `requires_continuation` when a hop stops at the per-request decode
  limit. The adapter completed every call there, so a call cut off mid-arguments
  failed with `INCOMPLETE_JSON` before the next hop arrived. Now
  `requires_continuation` and `in_progress` end only the hop. Calls finalize at
  `completed`, `requires_action`, `idle`, or no status. Step indices route
  events only within their hop, so a restarted index can't reach an earlier
  hop's call. A cut-off call continues when a later hop starts a function call
  with the same `id`. These now fail with `INTEGRATION_ERROR`: a cut-off call
  that is never resumed, a resuming `step.start` with argument text, EOF after
  a continuation status (the `cause` carries the `continuation_token`), and an
  `interaction.completed` with status `queued` or an unrecognized status,
  which previously completed pending calls.
- Skip Anthropic server tool input, such as a web search, in `langchain()`.
  `@langchain/anthropic` sends it as tool call chunks with an index and no
  `id`, marked only by a `server_tool_use` content block at that index. Each
  chunk was reported as `UNMATCHED_TOOL_EVENT`. When one reader read several
  model calls, the input went to the call an earlier model call left at the
  same index: the read failed with `TRAILING_DATA` against that call, or a
  call with no arguments completed with the server tool's input. Complete and
  cut-off server input are both skipped now. With `outputVersion: "v1"` the
  chunks are still reported as unmatched.
- Add a tested example for LangGraph server runs. `readRemoteToolInputs` in
  `examples/langgraph.mjs` reads `client.runs.stream(threadId, assistantId,
  { streamMode: "messages-tuple" })` from `@langchain/langgraph-sdk` with one
  `langchain()` reader per model call, so parallel nodes' calls stay apart. The
  SDK yields a failed run's `error` part instead of throwing, and passing only
  its `messages` parts on completes arguments for a failed run; the example
  fails the read instead. It also fails on an `end` part whose status is
  `error`, `timeout`, `rollback`, or `interrupted`, before an open call
  completes, and names the status and run ID. An `end` with `data: null`
  resolves. Returning from the SDK's stream leaves the response body open, so
  the example aborts the request when the loop ends. Subgraph parts are read,
  and the deprecated `messages` stream mode throws a `TypeError` that names
  `messages-tuple`.
- Add a tested example for Anthropic's `client.beta.messages.toolRunner({
  stream: true })`. It gives each turn's message stream its own `anthropic`
  reader and adds the `turn` to each update. Passing the runner itself to one
  reader reads no tool input and doesn't fail; the only sign is a
  `NO_TOOL_EVENTS` diagnostic.
- Document Hugging Face `chatCompletionStream` compatibility with
  `openAIChatCompletions`, from the SDK's source. No Hugging Face SDK or
  server was run.
- Document SDKs and servers that work through existing readers, with offline
  fixtures in `examples/compatible-providers.test.mjs` that name each shape's
  source. Groq, Together, Cerebras, Writer, vLLM, llama.cpp, Ollama, LiteLLM,
  DeepSeek, Moonshot/Kimi, Azure OpenAI, and Azure AI Inference work with
  `openAIChatCompletions`; SGLang, vLLM's `pythonic` parser, Qwen's `id: ""`
  chunks, Qwen-Omni's `arguments: null`, and LM Studio's `id: null` chunks
  need 0.1.22. `@anthropic-ai/bedrock-sdk` and
  `@anthropic-ai/vertex-sdk` work with `anthropic`. Workers AI through an AI
  SDK provider, and Pydantic AI, work with `vercelAI`; node-llama-cpp works
  through `defineAdapter`. Also document the
  current limits: other finish reasons such as Together's `eos`, Azure's late
  `content_filter`, and Anthropic fine-grained tool streaming errors that don't
  carry the raw input. The Pi snippet in `examples/README.md` now imports
  `stream` from `@earendil-works/pi-ai/compat`, where Pi AI 1.6.0 exports it.
- Add `mistralConversations` from `streamfold/mistral` for Mistral
  Conversations streams: `client.beta.conversations.startStream`,
  `appendStream`, and `restartStream`. `mistralChat` gave no updates for
  these frames, only a `NO_TOOL_EVENTS` diagnostic. Function arguments now
  stream as partial values, such as `{ city: "Pa" }`, keyed by `toolCallId`,
  with parallel calls routed by output index. The stream has no per-call end
  event, so calls complete at `conversation.response.done`; EOF before it
  fails even when the JSON is complete. A `conversation.response.error`, and a
  delta that can't be routed to one call, including one the SDK could not
  decode, fail the read and discard pending calls. Invalid arguments throw
  `INVALID_OPTIONS` at creation, and `pushAll` throws after `finish()` or
  disposal.
- Treat `type: null` on a Chat Completions tool call like an omitted type in
  `openAIChatCompletions`, so the call streams as a function. Previously a null
  type counted as a non-function tool: null on every chunk dropped the call
  with only a `NO_TOOL_EVENTS` diagnostic, and null on the first chunk or a
  later one failed with `INTEGRATION_ERROR` ("tool is missing its id" or "tool
  type changed").
  Custom tools and any other non-function type are still skipped.
  `openAIAgents`, `openRouter`, and `mistralChat` share this handler.
- **Behavior change:** Anthropic and Bedrock fail with `INTEGRATION_ERROR`
  when a tool block starts at an index whose block is still open: an Anthropic
  `content_block_start` before that index's `content_block_stop`, or a Bedrock
  `contentBlockStart` before its `contentBlockStop`. The error names the index,
  the open call's ID, and the fix, and nothing is emitted for the new call.
  Previously the new call replaced the open one, so the open call's argument
  deltas completed the new call's ID and the read then failed with
  `EMPTY_INPUT` (Anthropic) or `INTEGRATION_ERROR` (Bedrock). In Anthropic,
  when those deltas arrived before the second start, the new call completed as
  `{}` from its initial `input` with no error at all. Cohere and Gemini already
  reject this shape.
- **Behavior change:** assistant-ui places every `part-start` at the next index
  in arrival order and ignores its own path, as assistant-stream's
  `AssistantMessageAccumulator` does. Previously an explicit path naming a part
  that was still open replaced it, so the second call completed with the first
  call's arguments and the read then failed with `EMPTY_INPUT`, while the SDK
  kept both calls apart. A start that reuses a closed part's path also takes
  the next index now: deltas sent to that index reach the new call instead of
  failing with `EMPTY_INPUT`, and deltas still sent to the reused path no
  longer reach it, matching the SDK.
- Add `strands` from `streamfold/strands` for Strands Agents. Pass
  `agent.stream()` from `@strands-agents/sdk` directly, or a model's raw
  `stream()`. Tool input now streams as partial values, such as
  `{ city: "Pa" }`, and completes at the tool's block stop. Feeding these
  events to `streamfold/bedrock` produced no updates. Length stops, model
  errors that are not retried, an unclosed tool block, and a block that starts
  while a tool use is open fail the read. A retried model call discards the
  failed attempt's open call.
- Add a tested Mastra agent example. A Mastra agent's native `fullStream`
  yields no tool input to `streamfold/vercel-ai` and reports
  `UNMATCHED_TOOL_EVENT`; `examples/mastra.mjs` converts it with
  `toAISdkStream` from `@mastra/ai-sdk` and reads it with `vercelAI`, so
  partial input such as `{ city: "San Fran" }` appears before the JSON closes.
  The example also discards the call a failed attempt leaves open when Mastra
  retries a model or falls back to the next one, which fails a plain
  `vercelAI` read at `finish`, and aborts the agent run when you leave the
  loop early. No subpath was added.
- Read LangChain stream events with `langchainStreamEvents` from
  `streamfold/langchain`. It reads each `run.messages` handle from LangGraph's
  `graph.streamEvents(input, { version: "v3" })`, or one chat model's
  `streamEvents()`. Previously these events gave no updates and a
  `NO_TOOL_EVENTS` diagnostic. `tool-call-delta` slices append; `block-delta`
  snapshots append what they add and fail when they rewrite earlier text. A
  call completes at its `content-block-finish`. `invalid_tool_call`, an `error`
  event, and a call left open at `message-finish` or EOF fail the read. Server
  tool call blocks are skipped, including one that finishes as
  `invalid_tool_call` because its input was cut off at `max_tokens`. The
  LangGraph example adds `readRunToolInputs`, which reads every model call of a
  v3 run at the same time. Integration errors from these events now report
  their `eventType`.
- **Behavior change:** Cohere and Gemini fail with `INTEGRATION_ERROR` when a
  tool call starts at an index whose call is still open: a Cohere
  `tool-call-start` before that index's `tool-call-end`, or a Gemini
  function-call `step.start` before the interaction completes. Previously the
  new call replaced the open one, so the open call's remaining fragments went
  to the new call. That failed with a parse error such as `UNEXPECTED_TOKEN`,
  or, when the fragments happened to parse, completed the wrong call with no
  error. Pi already rejected this shape.
- A Cohere `tool-call-end` with no started call at its index now emits
  `UNMATCHED_TOOL_EVENT`, as AG-UI does for an unknown `TOOL_CALL_END`.
  Previously it was ignored without a diagnostic.
- Complete a Pi tool call whose ID arrives late, at `toolcall_end`, when that
  ID repeats one completed earlier in the same message. Previously the call
  was dropped without an error; it now completes as it does when the ID is
  known at `toolcall_start`.
- Accept continuation chunks from OpenAI-compatible servers in
  `openAIChatCompletions`. A later chunk for a started tool may send
  `id: null` or `id: ""`, and the tool keeps its first ID, as it does when the
  ID is omitted. `function.arguments: null` adds no argument text. Previously
  these chunks failed with `INTEGRATION_ERROR` and `INVALID_CHUNK`. A different
  nonempty ID, a first chunk without an ID, and a reused ID still fail.
  `openAIAgents`, `openRouter`, and `mistralChat` share this handler.
- Add a tested example for Claude on Amazon Bedrock
  `InvokeModelWithResponseStream`. Each `chunk.bytes` is an Anthropic Messages
  stream event, so `examples/bedrock-invoke-claude.mjs` decodes it and reuses
  `streamfold/anthropic`; partial tool input such as `{ city: "San Fran" }`
  appears before the JSON closes. A chunk without `bytes`, or whose bytes
  aren't UTF-8 JSON, fails the read with `INTEGRATION_ERROR` and a
  `STREAM_ERROR` diagnostic and discards pending inputs, like an Anthropic
  `error` event. `streamfold/bedrock` still reads ConverseStream only, and no
  subpath was added.
- Add a LangGraph example that reads `streamMode: "messages"` with one
  `langchain()` reader per model call. Parallel nodes that each start a tool
  call at index 0 no longer close or receive each other's arguments, as they
  do when one reader reads the whole stream. Its `langGraphMessages()` reader
  follows the custom adapter contract: invalid options throw when it is
  created, and `pushAll` throws after `finish()` or `dispose()`.
- Read OpenAI Responses remote MCP tool calls through `streamfold/openai`.
  `mcp_call` items now stream argument previews from
  `response.mcp_call_arguments.delta` and complete on
  `response.mcp_call_arguments.done`, like function calls. Previously they
  produced no updates. A failed remote call (`response.mcp_call.failed`) is
  the tool's outcome: its arguments stay complete and the stream continues. An
  MCP call still open at `response.output_item.done` completes from the item's
  final `arguments`. `mcp_list_tools` and `mcp_approval_request` items are
  ignored. `openAIAgents` reads hosted MCP calls from Responses events the same
  way.
- Add `mistralChat` from `streamfold/mistral` for decoded Mistral chat streams.
  It tracks interleaved function calls by choice and tool index, accepts whole
  argument objects, and rejects truncated calls.
- Read Pi native tool-call events through `streamfold/pi`. Streamfold exposes
  incremental argument previews and completes each call from Pi's final input.
- Aborting a pending read in the Mistral Responses example now releases the SDK
  stream lock and cancels the response body with the abort reason.
- Route assistant-ui tool arguments to the correct call when a stream mixes
  explicit part paths and root-path starts. Previously a later call could
  lose its arguments and fail with `EMPTY_INPUT`.
- Keep one large push from growing the shared Wasm memory for the life of the
  process. Patches are now built in batches of about 64 KiB, the input buffer
  is sized from the chunk's UTF-8 length rather than three bytes per
  character, and buffers larger than 64 KiB are returned to the allocator
  after each push. On Node 24, one 4 MB push of a number array grows Wasm
  memory by about 4 MiB instead of 140 MiB, a 16 MiB push by about 16 MiB
  instead of 529 MiB, and a 4 MB string by about 23 MiB instead of 39 MiB. A
  whole-document push still reports one root `set` and `complete` however many
  batches it spans. Wasm memory still never shrinks; see `API.md`. Patches,
  values, and errors are unchanged.
- Accept an explicit `undefined` for optional fields under TypeScript's
  `exactOptionalPropertyTypes`, matching what the runtime already does. This
  covers stream and pool options (`maxBytes`, `maxDepth`, `snapshots`,
  `maxActiveStreams`, `onDiagnostic`), `readStructured`'s `signal` and
  `limits` (plus the unused `adapter` or `integration` key), and optional
  fields on the LangChain, OpenAI Chat Completions, AG-UI, Anthropic, Cohere,
  Gemini, assistant-ui, and Vercel event types. `createStructuredStream(options)`
  now also accepts `StructuredStreamOptions | undefined`, so a wrapper can
  forward its own optional `options`. Runtime behavior is unchanged.
- **Behavior change:** A `push` that opens and closes the root object or array
  now reports `changes` as one `set` of the whole value at `[]` and one
  `complete` at `[]`. Previously it reported a `set` and a `complete` for every
  nested value, each with its own copy of the path, so one 1 MB push nested 127
  levels deep allocated about 1 GB of heap, and a 4 MB push ran Node out of
  memory. The same push now retains about 10 MB. This applies to whole documents
  pushed at once, initial input passed to `start`, and pool `finish(id,
  finalText)` replacements. Values, `partialValue`, and `getFieldState` are
  unchanged. Code that reads `changes` sees fewer patches, `set` values that
  are complete objects or arrays rather than `{}` or `[]`, no `append` for the
  strings inside, and no `complete` for nested paths. Pushes that leave the
  root open are unchanged. The embedded tool-input parser and the
  assistant-stream backend now also reject `__proto__` and
  `constructor.prototype` keys inside such a value.
- **Behavior change:** Explicit `null` for `maxBytes`, `maxDepth`, or
  `maxActiveStreams` now raises `INVALID_OPTIONS` wherever that limit applies.
  JavaScript and JSON configs that used `null` to select a default should omit
  the key. JavaScript callers can also pass `undefined`.
- **Behavior change:** `maxDepth` now accepts at most `65535`. Larger values
  used to be accepted, but the Rust parser encodes path lengths in 16 bits, so
  with `maxDepth: 1_000_000` a value nested 65,537 levels deep was reported at
  depth 65,535 with no error. Those values now fail with `INVALID_OPTIONS`.
- Report every invalid option in one `INVALID_OPTIONS` error. Scanners, pools,
  adapter sessions, `readStructured` limits, and `createToolInputParser` used to
  stop at the first problem; the message now names each invalid key, its
  allowed values, and the value received. A single invalid limit is still a
  `RangeError` and a single invalid `snapshots` mode is still a `TypeError`.
- **Behavior change:** options that are not an object or `undefined` now fail
  with `INVALID_OPTIONS`. `new IncrementalJsonScanner(null)` and
  `createStructuredStreamPool(null)` used to throw a `TypeError` without a code,
  and values such as `5` were silently treated as no options. Unknown keys are
  still ignored.
- **Behavior change:** `defineAdapter` sessions now fail with `INTEGRATION_ERROR`
  when the mapper returns a `start`, `delta`, `end`, or `abort` operation whose
  `id` is `undefined`, `null`, or `NaN`. Previously, `{ type: "start", id:
  undefined }` created a call keyed `undefined`, and the next one failed with a
  confusing `DUPLICATE_STREAM`. The message names the operation type. The
  adapter reads each ID once so dispatch and error context use the validated
  value even when the mapper supplies a getter. Strings, numbers, and other
  stable keys are unchanged. In TypeScript, a mapper whose
  `id` can be `undefined` or `null` no longer type-checks.
- **Behavior change:** Anthropic and Gemini streams that end right after a tool
  call starts now fail with `INTEGRATION_ERROR` instead of completing the call
  as `{}` (or as Anthropic's initial input). This covers a stream that ends after
  `content_block_start` without `content_block_stop`, or after a Gemini
  `step.start` without `step.stop`, when no argument text has arrived. Calls
  with no arguments that are properly closed still complete as `{}`. LangChain
  is unchanged because its chunks carry no closing event.
- **Behavior change:** Bedrock, Cohere, AG-UI, and Vercel streams that end
  before an empty tool call closes now fail with `INTEGRATION_ERROR` and the
  call's `id`, instead of completing it as `{}`. A call that only received
  `contentBlockStart`, `tool-call-start`, `TOOL_CALL_START`, or
  `tool-input-start` no longer looks like a valid call with no arguments. In
  Vercel, a `finish-step` or `finish` (including `length` and
  `content-filter`) that arrives before `tool-input-end`, `tool-call`, or
  `tool-input-available` fails the same way. Properly closed calls with no
  arguments still complete as `{}`.
- Stop the assistant-stream backend from publishing a value for a malformed
  number. With `initializeAssistantStream()`, a delta such as `"a":01` used to
  report `a: 0`, and that value survived later deltas. Numbers like `01`,
  `-01`, `00`, `-.`, and `1.e1` now fall back to native parsing as soon as they
  become invalid, so arguments and `partialPath` match assistant-stream's own
  `IncrementalJsonObjectParser`.
- Complete tool calls with no argument text as `{}` in the Bedrock, Cohere,
  AG-UI, and Vercel adapters, matching Anthropic, Gemini, LangChain, and the
  `ai` SDK. These calls previously failed with `EMPTY_INPUT`. Received argument
  text must still form valid JSON, and OpenAI Chat Completions still rejects
  empty arguments.
- Add `openAIAgents` from `streamfold/openai-agents` to read function arguments
  across Chat Completions and Responses turns in an OpenAI Agents Runner stream.
- Keep Wasm memory proportional to the input when a long object key sits above deep nesting or many values. The parser no longer copies key text into every nested frame and patch, so a 1 MB stream with one long key no longer traps after growing memory past 2 GiB. Patches and snapshots are unchanged.
- Parse numbers streamed in small chunks in linear time. Each chunk now extends
  the number instead of rescanning it. Partial values and patches are unchanged.
- Report WebAssembly traps as structured `WASM_TRAP` errors with the original
  `WebAssembly.RuntimeError` as `cause`. New streams use a fresh instance.
  **Behavior change:** the thrown error is now a plain `Error`, so
  `instanceof WebAssembly.RuntimeError` checks must test `error.cause`. Other
  open streams on the crashed instance now fail closed with `WASM_TRAP` on
  their next push or finish.
- Document the copy-on-write cost of immutable snapshots on long arrays, with
  a reproducible benchmark and measured live/immutable medians and p95s.
- Report runtimes that refuse to compile the embedded Wasm module as structured
  `WASM_COMPILE_BLOCKED` errors with the original error as `cause`, instead of
  a raw `CompileError` (or `INTEGRATION_ERROR` from `readStructured`). This
  covers edge isolates such as Cloudflare Workers and Vercel Edge Functions and
  pages whose Content-Security-Policy blocks Wasm, none of which can run
  Streamfold.
- Document what each adapter does at end of stream, with a table that a test
  checks against every adapter. A call whose argument text is already complete
  JSON completes without its closing event in every adapter except OpenAI Chat
  Completions. Correct the docs for whitespace-only Anthropic and Gemini
  arguments, which fail with `EMPTY_INPUT` rather than completing as `{}`, and
  list `WASM_COMPILE_BLOCKED` among the error codes. Behavior is unchanged.
- Fix `readStructured` acquisition of sync and async iterators whose factory
  shadows `Function.prototype.call`. Non-callable factories with a `call`
  method now reject with `TypeError`, matching native `for await`.
- Read streamed function arguments from the native OpenRouter SDK with
  `openRouter` from `streamfold/openrouter`. Interleaved calls retain their
  IDs, and a provider error or length limit aborts pending calls.

## 0.1.21

- Add `disableAssistantStream()` to unregister the optional shared parser backend, cancel pending initialization, and permit re-enabling without affecting existing parsers.
- Capture `getReader` once when acquiring managed readable sources, preserving accessor behavior and reader cleanup.
- Clear SDK call indexes and completion-deduplication records when managed streams dispose.
- Reject ambient OpenAI custom headers and exclude OpenAI tenant/admin settings in the Groq/Ollama examples and manual smoke checks.
- Verify the tested SDK integrations against `@anthropic-ai/sdk` 1.9.0, `cohere-ai` 8.3.1, `@google/genai` 3.5.0, and `@langchain/core` 1.4.1.
- Add an opt-in manual provider smoke command with request plans, bounded execution, and offline SDK/transport checks for OpenAI, Anthropic, Groq, and Ollama.
- Preserve Mistral incomplete-response reasons and error causes in the maintained Responses example.
- Verify AG-UI client event normalization, error handling, cancellation, and SDK types; document subscriber error propagation.
- Decode embedded Wasm with native byte-array or Buffer base64 support when
  available, retaining the `atob` fallback and existing initialization lifecycle.

## 0.1.20

- Refresh published-package performance evidence with snapshot-mode, startup, and noise controls, and document tested integration boundaries.
- Add a runnable Ollama/Groq Chat Completions example with credential-free SDK protocol fixtures.
- Add `openAIChatCompletions` for streamed Chat Completions function arguments, with interleaved tool calls, strict completion handling, and managed cleanup.
- Add a runnable OpenAI Responses tool-argument preview example with immutable
  snapshots, cancellation, and tests through the SDK's stream decoder.
- Use npm trusted publishing for releases without a stored-token fallback.
- Report the publishing client's version and npm OIDC exchange failures in the
  release log.

## 0.1.19

- Release retained Anthropic initial arguments on terminal failures and managed
  disposal, including failed finalization, cancellation, and early return.
- Capture iterator methods once and normalize read results without repeated
  protocol getter access, preserving native completion and promise behavior.
- Reject missing own paths in live snapshots so consumer-deleted properties
  cannot redirect later patches into inherited objects or getters.
- Match native iterator reads for callable result objects and synchronous
  thenable results, preserving promised events, cleanup, and cancellation.
- Collect Anthropic beta MCP tool inputs through the existing argument parser,
  including initial values, streamed deltas, limits, and block/EOF completion.
- Update existing live string properties directly during appends, reducing
  repeated property definitions while preserving safe keys and descriptor checks.
- Reject invalid iterator cleanup results and preserve native sync/async cleanup
  semantics, original failures, and prompt cancellation.
- Preserve complete Anthropic initial tool inputs when no argument text arrives,
  while retaining delta precedence, strict JSON validation, and parser limits.
- Await synchronous iterator cleanup values on early exit, propagating cleanup
  rejections while preserving original failures and prompt cancellation.
- Reuse one lifetime abort listener for managed reads, preserving cancellation,
  source cleanup and release of consumed payloads.
- Reuse a fulfilled scheduling promise for signalled managed reads, reducing
  allocations while preserving deferred pulls and cancellation ordering.
- Avoid temporary path-prefix arrays when applying immutable snapshot patches.
- Isolate rejected diagnostic callback promises without delaying parsing or
  cleanup, preserving the original stream failure.
- Reduce promise allocations in managed readers without an abort signal while
  preserving iterator cleanup and signalled cancellation.
- Avoid temporary per-field completion maps when a patch batch completes the
  document, while preserving partial field states and public patches.
- Skip immutable snapshot allocations for empty patch batches while preserving
  value identity and parser state.
- Reduce allocations when decoding long property names with bounded UTF-16
  batches while preserving escaped lone surrogates.
- Update existing properties directly on owned immutable snapshot copies,
  reducing repeated writes while preserving frozen history and safe key handling.
- Skip parser work for empty deltas while preserving pending tokens, buffered
  Unicode, completion state, and lifecycle errors.

## 0.1.18

- Export `createToolInputParser` from `streamfold/vercel-ai` for generic Vercel AI
  SDK and Harness parser hooks, with immutable values, limits, and safe key handling.
- Avoid copying numeric prefixes solely to compare them and decode large numeric
  patches natively while preserving JavaScript number rounding, partial values,
  and malformed-input rejection.
- Avoid retaining empty chunks in active parser pools while preserving their
  updates, byte limits, and final text.
- Surface decoded Anthropic stream errors and discard pending tool arguments,
  preserving the provider failure instead of completing calls at EOF.

## 0.1.17

- Add explicit `initializeAssistantStream()` to `streamfold/assistant-ui` for
  hosts exposing generic JSON parser registration, preserving the existing event
  adapter and native fallback when the host or WASM support is unavailable.
- Allocate completion child maps only for nodes with descendants and release
  them when a field completes, reducing memory retained by open streams.
- Decode large string append patches with the platform UTF-16 decoder, avoiding
  temporary code-unit arrays while preserving BOM characters, escaped lone
  surrogates, and runtimes without UTF-16 decoding support.
- Reject assistant-ui error finish reasons before pending tool arguments can
  complete at EOF, preserving the failed step or message event.
- Reject Vercel AI error finish reasons and defer pending arguments at UI step
  boundaries until the final stream status is available or the source ends.
- Reject failed Gemini interaction status updates before EOF can complete
  pending arguments, preserving provider status details.
- Complete LangChain calls with empty arguments as `{}`, preserving validation
  and parser limits for indexed and unindexed calls.
- Preserve Anthropic empty tool inputs when no argument text arrives, while
  continuing to reject incomplete or malformed streamed arguments.
- Reject Cohere error and timeout endings even without error text, discarding
  pending arguments and preserving the provider's failure details.
- Surface native assistant-ui stream errors and discard pending arguments,
  preserving the error event and its metadata.
- Reject malformed Bedrock generation endings and discard pending arguments,
  preserving the stop reason and provider details.
- Surface Gemini streaming error events and discard pending arguments instead
  of completing them at EOF, preserving provider error details.
- Reject Vercel AI abort events before finalizing pending arguments, preserving
  the cancellation reason even without a shared reader signal.

## 0.1.16

- Surface AG-UI run errors and release pending parsers instead of finalizing
  arguments from a failed run.
- Surface Vercel AI provider and tool-input errors instead of completing pending
  arguments normally, preserving upstream errors and releasing active parsers.
- Route native assistant-stream tool arguments by their part indexes, including
  calls after non-tool parts and merged streams, while retaining explicit paths.
- Release input buffers and unused patch capacity after scanner finalization,
  reducing Wasm allocation when completed scanners remain referenced.
- Use OpenAI final arguments when deltas are missing or incomplete and suppress
  repeated completion events while preserving explicit call ID reuse.
- Surface OpenAI failed and terminal incomplete responses, preserving failure
  details and aborting pending calls while leaving steering handoffs non-fatal.
- Reject unsuccessful Gemini terminal statuses before finalizing pending
  arguments, while preserving successful tool handoffs and legacy events.

## 0.1.15

- Add a Mistral Responses example that normalizes SDK frames and reuses the
  OpenAI adapter, with SDK decoding and cancellation coverage.
- Add a Cohere v2 adapter for SDK and decoded wire tool argument streams.
- Add a Bedrock ConverseStream adapter for streaming tool-use arguments.
- Accept Anthropic stable and beta SDK message event interfaces directly in
  the Anthropic adapter and managed reader.
- Accept OpenAI SDK response stream event types directly in the OpenAI adapter
  and managed reader, including non-tool events.
- Preserve Gemini Interactions tool arguments from `arguments_delta` events
  without treating the initial empty object as the completed input.
- Reuse the final frozen snapshot in immutable pool completions, avoiding a
  second JSON value tree while keeping live final values independently parsed.
- Release consumed completion payloads in managed SDK readers while preserving
  manual completion history and duplicate suppression.
- Preserve Vercel AI SDK schema defaults and transforms in completed tool inputs,
  including `fullStream` calls without argument deltas, with replacement patches
  when the final input differs from streamed arguments.
- Keep LangChain tool calls without indexes separate by their IDs and accept
  SDK message chunk types directly.
- Release descendant completion metadata when a JSON container completes,
  reducing retained memory while preserving field-state queries.

## 0.1.14

- Reuse string append buffers and borrow their paths between streamed chunks,
  avoiding repeated delta allocations and path copies.
- Decode streamed UTF-8 directly into the existing key and value buffers,
  avoiding temporary UTF-16 allocations.
- Avoid redundant parent-link writes within immutable snapshot batches while
  preserving frozen historical values and structural sharing.

## 0.1.13

- Report the accepted UTF-8 byte offset when a chunk exceeds the byte limit
  before entering the WASM parser.
- Preserve Vercel AI SDK tool inputs that arrive complete without argument deltas.
- Scan numeric prefixes once instead of repeatedly parsing them, avoiding
  quadratic work on malformed numeric chunks.
- Mark a replaced field partial as soon as a new negative number starts,
  preserving the previous partial value until the first digit arrives.

## 0.1.12

- Refresh development and assistant-ui demo dependencies, including security
  patches, and group React and React DOM updates to keep their versions aligned.
- Update CI and release setup tooling.

The published parser source and public API are unchanged from 0.1.11.

## 0.1.11

- Copy frozen arrays by iteration when producing immutable snapshots, reducing
  the cost of streaming dense arrays while retaining historical values.
- Process unescaped string runs in batches, reducing Rust token-state handling
  while preserving partial values, escapes, and invalid-input offsets.

## 0.1.10

- Reject form feeds outside JSON strings, keeping incremental acceptance consistent
  with JSON.parse across chunk boundaries.

## 0.1.9

- Keep one embedded WebAssembly payload in minified browser bundles when both
  synchronous startup and asynchronous preparation are used, reducing download
  size without changing parser behavior or public APIs.

## 0.1.8

- Enforce byte limits before allocating WebAssembly input memory, preventing
  oversized chunks from unnecessarily growing the parser's linear memory.
- Add `prepareStreamfold()` to compile and cache the WebAssembly module before
  first use.

## 0.1.7

- Close failing upstream iterators and support reader-only `ReadableStream`
  sources in `readStructured` whether or not an abort signal is supplied.
- Accept browser readable streams in the public types without requiring
  `DOM.AsyncIterable` in the consumer's TypeScript libraries.
- Reject raw unpaired UTF-16 surrogates with `INVALID_CHUNK` instead of silently
  producing different partial and final values. Split valid pairs and JSON
  Unicode escapes remain supported.
- Add the standalone assistant-ui weather, complex tools, and parser comparison
  demo, including visible timing, idle preparation, and repeatable benchmarks.
- Preserve the demo's selected scenario and speed when resetting a conversation,
  and check its production build and browser flows in CI.

## 0.1.6

- Add runnable, SDK-typechecked assistant-ui, Vercel AI, and custom-protocol
  examples, including cancellation and custom-adapter contract tests.
- Add Node-only `streamfold/testing` contract cases for custom adapter authors,
  compatible with Node-based test runners and batched or split event protocols.
- Add optional `AbortSignal` support to managed consumption, with immediate
  parser cleanup, stalled-read cancellation, and explicit upstream boundaries.

## 0.1.5

- Add `defineAdapter(mapEvent)` for custom streaming protocols, with ordered
  operations and a fresh parser pool for each adapter instance.
- Add `readStructured(source, options)` for managed consumption of iterable
  and readable streams, including backpressure and automatic cleanup.
- Add `pushAll(event)` to every built-in adapter, returning all ordered
  `start`, `update`, and `complete` lifecycle updates without changing `push()`.
- Use the same lifecycle tags for custom adapters and managed consumption.
  Add managed SDK integration support with cleanup and no duplicate completions.
- Add opt-in `snapshots: "immutable"` for deeply frozen partial and final
  values with structural sharing; default live mode remains unchanged.
- Add structured error codes, UTF-8 offsets, call/event context, and the
  `isStructuredStreamError` guard while preserving native error categories.
- Add opt-in SDK/custom adapter diagnostics and forward them through managed
  consumption; mapper failures remain terminal and release active parsers.

## 0.1.4

- Add a practical migration guide for adopting Streamfold with existing SDKs.
- Clarify installation, API usage, contribution guidelines, and benchmark context.
- Refresh development dependencies and the pinned Rust/Wasm build toolchain.
- Remove a duplicate development dependency and ignore local environment files,
  logs, and package archives.
- Mark beta GitHub releases as prereleases to match the npm beta channel.

The JavaScript API is unchanged from the v0.1.3 source tag. That version was
not published to npm; the previous npm release is 0.1.2.
