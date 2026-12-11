# API reference

Streamfold is ESM-only. Import the protocol-neutral API from `streamfold` or an
event adapter from an integration subpath.

## Core factories

| API | Returns | Purpose |
| --- | --- | --- |
| `createStructuredStream(options?)` | `IncrementalJsonScanner` | Parse one JSON stream |
| `createStructuredStream(integration)` | Adapter's stream type | Compose an event adapter |
| `createStructuredStreamPool(options?)` | `StructuredStreamPool` | Track interleaved streams by ID |
| `prepareStreamfold()` | `Promise<void>` | Compile and cache WebAssembly before first use |
| `defineAdapter(mapEvent)` | `StructuredStreamAdapter` | Build an adapter for custom decoded events |
| `readStructured(events, { adapter, limits? })` | `AsyncGenerator` | Consume events with automatic finalization and cleanup |

Call `prepareStreamfold()` during idle time to compile the embedded module
asynchronously. Scanner creation remains synchronous and uses the cached module.

Streamfold compiles its embedded Wasm bytes at runtime, so it needs a runtime
that allows that. CI tests it in Node.js, Chromium, Firefox, and WebKit.
Cloudflare Workers and Vercel Edge Functions only run Wasm modules bundled at
deploy time, and pages whose Content-Security-Policy `script-src` allows neither
`'wasm-unsafe-eval'` nor `'unsafe-eval'` refuse to compile Wasm. There, scanner creation, `prepareStreamfold()`, and
`readStructured` fail with
[`WASM_COMPILE_BLOCKED`](#errors-and-diagnostics). A runtime with no
WebAssembly at all, such as Node.js started with `--jitless`, fails them with
[`WASM_UNAVAILABLE`](#errors-and-diagnostics).

### Options

| Option | Default | Applies to |
| --- | ---: | --- |
| `maxBytes` | 16 MiB | One stream |
| `maxDepth` | 128 | One stream |
| `maxActiveStreams` | 256 | A pool |
| `snapshots` | `"live"` | A scanner or every stream in a pool |

`maxBytes` and `maxActiveStreams` accept integers from `1` to `4294967295`.
`maxDepth` accepts integers from `1` to `65535`, the deepest path the Rust
parser can encode. Omit a numeric limit or pass `undefined` in JavaScript to
use its default. An explicit `null` now fails with `INVALID_OPTIONS`. In JSON
configuration, remove the key to keep the previous default.

`snapshots` accepts `"live"` or `"immutable"`.

Invalid options throw one `INVALID_OPTIONS` error that lists every problem,
naming each key, its allowed values, and the value received:

```ts
createStructuredStreamPool({ maxBytes: NaN, maxDepth: -1, snapshots: "bad" });
// TypeError: maxBytes must be an integer between 1 and 4294967295 (received NaN);
// maxDepth must be an integer between 1 and 65535 (received -1);
// snapshots must be "live" or "immutable" (received "bad")
```

The error is a `RangeError` when every problem is a numeric limit, including a
value of the wrong type such as `"1024"`, `true`, `null`, or `{}`, and a
`TypeError` otherwise. Options must be an object or `undefined`; `null` and
other values fail the same way. Scanners check `maxBytes`, `maxDepth`, and
`snapshots`; pools and adapters also check `maxActiveStreams`. Other keys are
ignored, because adapter options also carry `onDiagnostic`. `readStructured`
reports `limits` problems in the same error as its other argument problems; see
[Managed consumption](#managed-consumption).

## `IncrementalJsonScanner`

| Member | Description |
| --- | --- |
| `push(chunk)` | Process the next JSON fragment and return its state |
| `finish()` | Validate and finalize the JSON document |
| `getFieldState(path)` | Return `"partial"` or `"complete"` for a path |
| `dispose()` | Release the Wasm parser |
| `value` | Current partial value, following the selected snapshot mode |
| `state` | Current state with an empty `changes` list |
| `backend` | Always `"rust-wasm"` |

A path is an array of object keys and array indexes. Use `[]` for the root.
Call `dispose()` when abandoning a scanner before completion.
Successful `finish()` releases the input buffer and unused patch capacity;
final values, state, and field queries remain available.

All scanners in a process share one Wasm instance, and Wasm memory never
shrinks. Releasing a buffer returns it to the instance's allocator for other
scanners to reuse; it does not return memory to the process. The memory a
process holds is the largest amount its scanners ever needed at once. Patches
are built in batches of about 64 KiB, so one push of a whole document does not
hold all of its patches at once. When a push returns, a scanner keeps at most
64 KiB each of input, patch, and string buffers. A push still needs its whole
input as UTF-8, plus the full text of any string value in it, which the parser
copies, decodes to UTF-16, and writes as one UTF-16 patch. A whole-document
push still reports one root `set` however many batches it takes. For example,
on Node 24, one push of a 4 MB array of 2,000,000 numbers grows Wasm memory by
about 4 MiB, and one push of a 4 MB string grows it by about 23 MiB.

That memory is one budget for every scanner and pool in the process: at most
4 GiB, the wasm32 limit, or less where the runtime caps Wasm memory. Between
pushes, an open scanner keeps the keys of its open objects, the key it is
reading, and the digits of an unfinished number: about 2 bytes per key
character and 1 per digit. It doesn't keep the text of an open string, which
its patches already returned. A push briefly needs more, and other scanners
reuse that memory afterward: on Node 24, a scanner fed `{"a":"` and then nearly
16 MiB of string text grows Wasm memory by 96 MiB, and eleven more open
scanners fed the same keep it at 97 MiB. With the default limits, 256 streams
each reading a 16 MiB key would need 8 GiB. When memory runs out, the call
that needed it throws `WASM_OUT_OF_MEMORY`; that stream stops, and every other
stream continues. Lower `maxBytes` or `maxActiveStreams` to stay within the
budget.

The JavaScript heap holds the partial value and field states. `getFieldState`
reports `"complete"` for a value the parser has finished and everything below
it, and `"partial"` for the values it is still writing and paths it hasn't
reached. Field states keep one entry per open container on the path being
written, not one per value, and read an open object's finished keys from
`partialValue`. In live mode, a key you remove from an open object therefore
reads as `"partial"`, and a key you add reads as `"complete"`; array items
don't depend on the value. On Node 24, a scanner fed 4 MiB of an array of
zeros that never closes retains about 23 MiB of heap, close to the 20 MiB
`JSON.parse` retains for the same array. Before, a field-state node per
finished value retained 207 MiB, and a process limited to a 512 MiB heap
aborted at about 8 MiB of input, inside the default `maxBytes`. Running out of
JavaScript heap ends every stream in the process, not just one.

String values are kept on the JavaScript heap, not in Wasm memory. JavaScript
engines store `a + b` as a node that points at both strings, so a string grown
one small append at a time would keep a node and a delta string for every
append: on Node 24, about 15 bytes per character for 4-character deltas.
Every 1,024 appends to one string, Streamfold joins the recent deltas into one
flat block. An open string then takes about 1 byte per character, or 2 for
text outside Latin-1, plus fewer than 1,024 recent deltas. A pool also keeps
the streamed text for `finish()` and joins it the same way, about 1 more byte
per character, or 2 more outside Latin-1. On Node 24, a 1 MiB string streamed
in 4-character deltas, each a new string as SDK events deliver them, holds 1.2
bytes per character in a scanner and 2.3 in a pool, down from 14.8 and 24.
Values, `partialValue` identity, and `changes` are the same as without
joining, in both snapshot modes.

Chunks contain Unicode text and are encoded as UTF-8. Valid surrogate pairs
can span pushes; raw unpaired UTF-16 code units throw `INVALID_CHUNK` rather
than being replaced with U+FFFD. Encode unpaired code units as JSON Unicode
escapes (for example, by using `JSON.stringify`) to preserve them losslessly.

## `StructuredStreamPool`

| Member | Description |
| --- | --- |
| `start(id, initialChunk?)` | Start a stream; duplicate IDs throw |
| `push(id, delta)` | Process a fragment for an active ID |
| `finish(id, finalText?)` | Finalize, optionally replacing the streamed JSON, return `{ id, text, value, ...state }`, and remove the stream |
| `getFieldState(id, path)` | Read completion state for a field |
| `abort(id)` | Dispose and remove a stream; returns whether it existed |
| `has(id)` | Test whether an ID is active |
| `activeIds` | Snapshot of active IDs |
| `size` | Number of active streams |

Syntax and limit failures are terminal. A failed pool entry is removed
automatically.

When a provider supplies authoritative final JSON, pass it as `finalText`.
If it differs from the streamed text, it replaces the partial value under the
same byte/depth limits and snapshot mode. The completion includes replacement
patches, and its text, value, and byte count describe that final JSON. Matching
text reuses the current parser and partial-value identity.

## Stream state

Every update includes:

| Field | Description |
| --- | --- |
| `partialValue` | Live partial JSON value by default; frozen snapshot in immutable mode |
| `changes` | Patches emitted by the latest operation |
| `bytesSeen` | UTF-8 bytes processed |
| `depth` | Current parser depth |
| `complete` | Whether the root value is complete |
| `inString` | Whether the parser is inside a string |

Patches have one of three shapes:

```ts
{ op: "set", path, value }
{ op: "append", path, value }
{ op: "complete", path }
```

`set` creates or replaces a value, `append` extends a string, and `complete`
marks a path as structurally complete.

When one `push` opens and closes the root object or array, `changes` holds a
single `set` of the whole value at `[]` followed by `complete` at `[]`, instead
of a patch for every nested value. This covers a whole document pushed at once,
the initial input some integrations pass to `start`, and authoritative
`finalText` replacements. A `complete` on a path also completes everything
below it, which `getFieldState` already reports. The `set` value is a separate
copy: changing it does not change `partialValue`. Pushes that leave the root
open, or close a root opened by an earlier push, still report one patch per
value, so their patch count grows with the values in that push.

A path up to eight segments deep is copied into each patch. A deeper path is
shared: patches under the same prefix hold it once, and each patch builds its
own array the first time `path` is read, then returns that same array. A push's
memory therefore grows with its values, not its values times their depth. On
Node 24, one push of 100,000 numbers nested 128 deep, left open, retains about
30 MiB, the same as at depth 1; before, it retained about 226 MiB. Reading
every `path` of such a push still builds every array. A deep `path` is an own,
enumerable getter, so property reads, spreads, `JSON.stringify`,
`structuredClone`, and deep equality see a plain array, but `util.inspect` and
`console.log` show `[Getter/Setter]`. A patch frozen before its first read
builds an equal array on each read.

Live values are shared with the scanner, which keeps writing to them in place.
Copy them before removing properties that may still receive updates, and before
freezing them: Immer's auto-freeze and a deep `Object.freeze` freeze the live
value itself. Later patches require existing path segments to be own properties
and their containers to accept writes. A deleted or replaced container or
string append target, or a frozen, sealed, or non-extensible container, throws
a `TypeError` with code `LIVE_SNAPSHOT_MODIFIED` and ends that stream, without
reading or writing inherited values. The message never names the path, so the
engine's own `TypeError`, which names the key, is not kept as `cause`.
This check does not isolate objects or accessors deliberately assigned into a
live value. Use immutable snapshots when consumers should not mutate or freeze
values.

## Event integrations

### Immutable snapshots

```ts
const stream = createStructuredStream({ snapshots: "immutable" });
const first = stream.push('{"city":"San').partialValue;
const second = stream.push(' Francisco"}').partialValue;
// first: { city: "San" }, second: { city: "San Francisco" }
stream.finish();
stream.dispose();
```

Objects and arrays in `partialValue`, `scanner.value`, and pool completion
`value` are deeply frozen in immutable mode. Earlier values never change.
Immutable pool completions share the final frozen snapshot between `value`
and `partialValue`. Live pools parse a separate final `value` from the JSON
text, independent of mutations to the live partial value.
Changed paths get new containers; unchanged branches retain identity. An
update containing only completion patches can retain the same root identity,
so use `changes` or lifecycle updates when observing completion.

Each affected container is copied at most once per parser operation, not once
per patch. Wide arrays/objects still cost more to copy as they grow. Prefer
default live mode plus `changes` when minimizing allocations matters. The
snapshot setting does not freeze the update envelope or the patch list.

This copy-on-write cost matters most for long arrays. A push that changes an
array copies it, along with every container above it on the changed path, so a
growing array is copied on almost every push. The work grows with the array
length times the number of pushes. Live mode updates in place and skips the
copy. Measured with `node benchmarks/snapshot-array-growth.mjs` on a
`{ items: [{ id, name }, ...] }` payload, with 5 warmups and 20 rotating
samples per mode (Node 24.21.0, macOS arm64, Apple M1):

| Items | Payload | Chunk | Pushes | Live median / p95 | Immutable median / p95 | Immutable / live |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 28.8 KB | 8 B | 3,599 | 4.7 / 6.0 ms | 7.1 / 8.8 ms | 1.51x |
| 4,000 | 121.8 KB | 8 B | 15,224 | 19.1 / 23.1 ms | 41.7 / 49.9 ms | 2.18x |
| 16,000 | 505.8 KB | 8 B | 63,224 | 80.6 / 95.1 ms | 477.4 / 623.5 ms | 5.92x |
| 1,000 | 28.8 KB | 256 B | 113 | 4.2 / 8.9 ms | 3.9 / 10.8 ms | 0.92x |
| 4,000 | 121.8 KB | 256 B | 476 | 11.6 / 17.9 ms | 13.8 / 20.3 ms | 1.19x |
| 16,000 | 505.8 KB | 256 B | 1,976 | 48.8 / 69.9 ms | 87.3 / 140.8 ms | 1.79x |

Two more runs measured 1.47–1.58x, 2.09–2.19x, and 5.75–6.45x for the 8-byte
rows. A repeated live run in the same rotation stayed within 4% of live, except
for the 1,000-item, 256-byte row above (0.86x), so treat that row as noise.
Short arrays and large chunks cost little. For long arrays streamed in small
deltas, use live mode and apply `changes` to your own store, or push larger
chunks when the source allows it.

### Custom adapters

`defineAdapter(mapEvent)` returns a factory. Calling that factory with optional
pool limits creates an independent session with `pushAll`, `finish`, and
`dispose`. `createStructuredStream(adapter)` also creates a session using the
default limits.

```ts
import { defineAdapter } from "streamfold";

type WeatherEvent =
  | { kind: "begin" | "done"; id: string }
  | { kind: "piece"; id: string; text: string }
  | { kind: "ping" };

const weatherAdapter = defineAdapter((event: WeatherEvent) => {
  switch (event.kind) {
    case "begin":
      return [{ type: "start", id: event.id }];
    case "piece":
      return [{ type: "delta", id: event.id, text: event.text }];
    case "done":
      return [{ type: "end", id: event.id }];
    default:
      return [];
  }
});

const stream = weatherAdapter({ maxActiveStreams: 8 });
try {
  for await (const event of events) {
    for (const update of stream.pushAll(event)) {
      renderToolInput(update.id, update.partialValue);
      if ("value" in update) console.log("Final:", update.value);
    }
  }
  for (const completed of stream.finish()) {
    renderToolInput(completed.id, completed.value);
  }
} finally {
  stream.dispose();
}
```

The mapper is synchronous and returns an array of operations in source order.
Return `[]` for ignored events, or multiple operations when an event contains
several calls or both a start and a fragment. IDs may be strings, numbers, or
another stable pool key. The adapter reads each operation's `id` once and uses
that value for validation, dispatch, and error context. An operation whose `id`
is `undefined`, `null`, or `NaN`, usually a mapper reading the wrong field,
fails with `INTEGRATION_ERROR`
that names the operation type. Keep mappers stateless: the factory isolates
parser state, not mutable variables captured by your function.

| Operation | Effect |
| --- | --- |
| `{ type: "start", id }` | Create a parser and emit its initial state |
| `{ type: "delta", id, text }` | Feed a JSON fragment and emit partial state |
| `{ type: "end", id }` | Validate JSON, emit a final `{ id, text, value, ...state }`, and release the parser |
| `{ type: "abort", id }` | Release an active parser without an update; unknown IDs are ignored |

`pushAll(event)` returns every update, in operation order, with a lifecycle
`type: "start" | "update" | "complete"`. Custom and SDK streams share this
update shape. Custom `finish()` results also have `type: "complete"`.
Start an ID before
sending deltas or ending it; duplicate starts and unknown delta/end IDs throw.
An ID can be reused after `end` or `abort`.

`finish()` finalizes **only remaining active calls** in their start order; it
does not repeat results already emitted by `end`. After successful finalization,
further `finish()` calls return `[]` and `pushAll` throws. `dispose()` is
idempotent and releases active parsers without validating their unfinished JSON.
A disposed session cannot be pushed or finalized.

Mapper, syntax, operation, and limit errors terminate the session and release all
its active parsers. The failing call throws without returning a partial batch;
subsequent `pushAll`/`finish` calls rethrow the failure. Disposal is still safe.
Values are live by default, including within a batch. Pass
`{ snapshots: "immutable" }` when calling a custom adapter factory to retain
stable frozen values, or consume `changes` for reactive updates.

The managed reader forwards the same option through `limits`, for either
factory contract: `{ adapter: weatherAdapter, limits: { snapshots: "immutable" } }`
or `{ integration: assistantUI, limits: { snapshots: "immutable" } }`.

### Adapter contract tests

The Node-only `streamfold/testing` entry exports `adapterContractTests` for
custom factories created with `defineAdapter`. It does not import a test runner
or add dependencies to the browser/runtime entry points.

```js
import test from "node:test"; // Or import { test } from "vitest".
import { defineAdapter } from "streamfold";
import { adapterContractTests } from "streamfold/testing";

const adapter = defineAdapter((event) => event.operations);
for (const { name, run } of adapterContractTests({
  adapter,
  encode: (operations) => [{ operations }],
})) {
  test(name, run);
}
```

Replace `encode` with a translation from the supplied ordered operations into
your protocol's decoded events. It returns an iterable of events, so a protocol
can split operations across events or put several in one event. The mapper and
encoder should be independently implemented; routing both through the same
translation can hide mistakes.

The nine cases check interleaved lifecycle updates, stable nested snapshots,
EOF without duplicate completions, abort and ID reuse, malformed JSON, missing
and duplicate calls, session isolation, limits, and managed early-exit cleanup.
They target the custom-adapter contract, not built-in SDK adapters with legacy
completion history. These are behavioral checks, not a memory-leak audit or a
substitute for tests using real provider fixtures and malformed protocol events.

### Managed consumption

`readStructured` drives the same adapter session as the manual example above.
Pass the factory returned by `defineAdapter`, not an already-created session:

```ts
import { readStructured } from "streamfold";

const events: WeatherEvent[] = [
  { kind: "begin", id: "weather" },
  { kind: "piece", id: "weather", text: '{"city":"San' },
  { kind: "piece", id: "weather", text: ' Francisco"}' },
  { kind: "done", id: "weather" },
];

// Reuses weatherAdapter from the custom-adapter example.
for await (const update of readStructured(events, {
  adapter: weatherAdapter,
  limits: { maxActiveStreams: 8, maxBytes: 1024 },
})) {
  console.log(update.id, update.partialValue);
  if ("value" in update) console.log("Final:", update.value);
}
```

The source can be a synchronous iterable, an async iterable from an SDK, or a
`ReadableStream` of **decoded events**, consumed through `getReader()` even when
native async iteration is unavailable. Streamfold does not decode
HTTP bytes or SSE frames and does not start network requests.

`readStructured` checks its arguments before it creates a session or reads the
source. The first `next()` rejects with one `INVALID_OPTIONS` error that names
every problem: options that aren't an object, anything but exactly one
`adapter` or `integration` factory, invalid [`limits`](#options), an
`onDiagnostic` that isn't a function, a `signal` that isn't an `AbortSignal`,
and `events` that is `null`, `undefined`, or a primitive other than a string.
Explicit `null` is invalid for `signal` and `onDiagnostic`; omit them or pass
`undefined`. A signal is checked by the members the reader uses (`aborted`,
`throwIfAborted`, `addEventListener`, `removeEventListener`), so signals from
another realm work. The error is a `RangeError` only when every problem is a
numeric limit, and a `TypeError` otherwise.

An object source with no callable `getReader`, `Symbol.asyncIterator`, or
`Symbol.iterator` fails with the same code when the read acquires it, after the
pre-abort check below, so each method is still looked up once. The session
created for that read is disposed.

For iterables, `readStructured` invokes the selected iterator factory with the
source as `this` and no arguments. As in native `for await`, the factory must
be callable, and its own `call` property is never read.

Iterator `next()` results must be objects (including callable objects), as in
native `for await`. Synchronous results are read directly, with `done` read before
awaiting `value`; their result object itself is not awaited. Async results are
awaited without unwrapping their `value`. Invalid results reject with `TypeError`.
The source's `next` method is captured once. Each result's `done` is read once;
async completion does not read `value`. Original async result objects are not
assimilated again after their first await, so observable getters follow the
native iteration protocol.

| Situation | Behavior |
| --- | --- |
| Iteration starts | Create one fresh session with the supplied limits |
| An event arrives | Yield every `pushAll(event)` update in order |
| Source ends normally | Yield `finish()` results for any remaining calls, then dispose |
| Source, mapper, parser, or finalization throws | Preserve the original error, close the source, and dispose active parsers |
| Consumer breaks or throws | Close the source iterator and dispose without finalizing unfinished calls |

The helper does not pull another source event until the current batch has been
consumed. Results follow the same snapshot mode as the manual API: values are
live by default; `limits: { snapshots: "immutable" }` preserves stable, frozen
snapshots. Use `changes` when applying individual updates to a reactive store.
A final result has `value` and `text`; `complete` alone describes JSON parser
state and does not mean a call has ended.

Pass `signal: controller.signal` to stop a managed read, including a stalled
source read. Aborting rejects with `signal.reason`, immediately disposes active
parsers, and discards remaining batch updates without finalizing incomplete JSON.
A pre-aborted signal does not create a session or acquire the source.

For a `ReadableStream`, `getReader` is captured once and called with the source
as its receiver. Cancellation calls its reader's `cancel(reason)` and
releases the lock. For other iterables it requests `iterator.return()`; arbitrary
iterators may ignore that request or never settle. On abort, Streamfold does not
wait for that cleanup, and observes late rejections without replacing the abort
reason. Pass the same signal to the SDK or transport to stop network activity.
Without a signal, Streamfold still closes failed or abandoned sources and
releases reader locks, but waits for cleanup to settle.
When present, `iterator.return()` must return an object, or resolve to one for
an async iterator. Invalid results reject with `TypeError`, as in native
`for await`; an absent or `null` method needs no cleanup.
For synchronous iterators, cleanup reads `done` and then awaits `value` without
awaiting the result object itself. Async cleanup does not read either field.
Cleanup failures propagate unless a source or consumer failure, or cancellation,
already determines the result.

For a built-in SDK integration, use `integration` instead of `adapter`:

```ts
import { readStructured } from "streamfold";
import { assistantUI } from "streamfold/assistant-ui";

for await (const update of readStructured(assistantStream, {
  integration: assistantUI,
  limits: { maxActiveStreams: 8 },
})) {
  renderToolInput(update.id, update.partialValue);
  if (update.type === "complete") console.log(update.value);
}
```

Choose exactly one factory: `adapter` for a `defineAdapter` factory, or
`integration` for a built-in SDK factory. Both return the same lifecycle update
shape. The helper owns the integration's pool and finalizes only pending calls,
without replaying SDK completion history, even when a call ID is reused.
Built-in integrations release their completion payload history after each
managed batch; the current batch and any values retained by the consumer remain
live. Call IDs remain recorded for duplicate suppression. Manual SDK streams
still retain all completed calls for `finish()`.
Cleanup and backpressure rules above apply to both paths. Custom integration
factories must use the supplied pool and return completion history with newly
finalized calls appended, matching the built-in contract.

### Built-in SDK adapters

Each integration exports `createStructuredStream(pool?, options?)`, its event type, and a
composable integration value:

| Import | Integration export |
| --- | --- |
| `streamfold/assistant-ui` | `assistantUI` |
| `streamfold/vercel-ai` | `vercelAI` |
| `streamfold/mistral` (since 0.1.22) | `mistralChat` (chat.stream), `mistralConversations` (Conversations streams) |
| `streamfold/openai` | `openAI` (Responses), `openAIChatCompletions` (Chat Completions) |
| `streamfold/openai-agents` (since 0.1.22) | `openAIAgents` (Runner) |
| `streamfold/openrouter` (since 0.1.22) | `openRouter` (native streaming `chat.send`) |
| `streamfold/anthropic` | `anthropic` |
| `streamfold/cohere` | `cohere` |
| `streamfold/bedrock` | `bedrock` |
| `streamfold/gemini` | `gemini` |
| `streamfold/langchain` | `langchain` (message chunks), `langchainStreamEvents` (stream events, since 0.1.22) |
| `streamfold/pi` (since 0.1.22) | `pi` |
| `streamfold/strands` (since 0.1.22) | `strands` (Strands Agents) |
| `streamfold/ag-ui` | `agUI` |

Many SDKs and servers need no adapter of their own. Groq, Together, Writer,
vLLM, SGLang, llama.cpp, LiteLLM, and other Chat Completions servers work with
`openAIChatCompletions`; Anthropic's Bedrock and Vertex SDKs with `anthropic`;
Workers AI through an AI SDK provider, and Pydantic AI, with `vercelAI`; and
node-llama-cpp through `defineAdapter`. [INTEGRATIONS.md](INTEGRATIONS.md#compatible-sdks-and-servers)
lists them with their current limits.

Each factory checks its arguments when called, before any event arrives.
`pool` must be a `StructuredStreamPool` or `undefined`; a pool is recognized by
its methods, so one from another copy of Streamfold works. `options` must be an
object or `undefined`, and `onDiagnostic` a function or `undefined`. Limits
belong to the pool, not to `options`. Anything else throws one `INVALID_OPTIONS`
`TypeError` that lists every problem and sets `adapter`:

```ts
anthropic({ maxBytes: 1024 });
// TypeError: `anthropic` takes a StructuredStreamPool or undefined as its first
// argument (received an object); pass limits to `createStructuredStreamPool(limits)`,
// or as `limits` to `readStructured`, and options as the second argument:
// `anthropic(createStructuredStreamPool(limits), { onDiagnostic })`

anthropic(createStructuredStreamPool({ maxBytes: 1024 }), { onDiagnostic });
```

Other option keys are ignored, as they are for pools and scanners.

The Pi integration accepts native `AssistantMessageEvent` streams. It reads
the call ID at `partial.content[contentIndex]` on `toolcall_start` and routes
each `toolcall_delta` to that call. If a provider supplies the ID late, the
first visible value for that call arrives at `toolcall_end`. That call
completes even when its ID repeats one completed earlier in the message, as it
does when the ID is known at `toolcall_start`. The end event's
`toolCall.arguments` replaces the preview, including when no delta arrived.
Pi's `argumentsError`, an `error` event (including `aborted`), a `length`
ending, or an open call at `done` or EOF fails the read. A tool completion
can precede a message failure. Consume the message outcome before acting on
its calls. Use the same abort signal for Pi and the managed reader.

The assistant-ui adapter accepts both explicit part paths and root-path starts in
the same stream. As in assistant-stream's `AssistantMessageAccumulator`, each
part start, including text and reasoning parts, takes the next index in arrival
order whatever its own path says, and later deltas reach a part by that index.
A start that reuses the path of an earlier part, open or closed, opens a new
part. Deltas still sent to the reused path belong to the earlier part, never
the new call.

The assistant-ui integration rejects native `error` events, emits `STREAM_ERROR`,
and aborts pending calls without finalizing their arguments. The stream's error
text becomes the message, and the original event (including its code and
severity) is preserved as `cause`. Tool results marked `isError` remain execution
outcomes and do not fail argument parsing. Previously emitted completions are
not retracted.
`step-finish` and `message-finish` events with `finishReason: "error"` also fail
the stream and abort pending calls. The ending event is preserved as `cause`,
including its usage and continuation metadata. Other finish reasons leave the
existing argument completion timing and strict JSON validation unchanged.

The Anthropic integration accepts both `client.messages.create({ ..., stream: true })`
and `client.beta.messages.create({ ..., stream: true })` directly. Text, thinking,
and other non-tool SDK events can remain in the stream and are ignored.
It collects `tool_use`, `server_tool_use`, and beta `mcp_tool_use` arguments;
MCP tool-result blocks remain execution outcomes and are ignored.

A call completes when the stream moves on from it, not at its own
`content_block_stop`: at the next `content_block_start` of any block except
`fallback`, at the `message_delta` that ends the message, or when the source
ends. A refusal closes the block it cuts off too, so only the next event shows
whether a closed call is whole. The eager tool runner in `@anthropic-ai/sdk`
1.14.0 waits the same way. This requires Streamfold 0.1.22 or newer; 0.1.21 and
earlier complete a call at its `content_block_stop`, one event earlier. A server
or MCP tool call completes when its result block starts.

With server-side `fallbacks` or the SDK's `betaRefusalFallbackMiddleware`, a
model that refuses mid-reply hands over at a `fallback` content block, and the
fallback model's events follow on the same stream. Anthropic's refusals and
fallback guide says to leave the `tool_use` blocks before the turn's final
`fallback` block out when you send the turn back, with no `tool_result` for
them. A `fallback` block therefore discards every call that is open or waiting
to complete, including one the middleware closed mid-JSON, and the read
continues with the fallback model's calls. A discarded call gets no further
update and no diagnostic, so treat a call without a `complete` update when the
read ends as abandoned. A call the model moved on from before the refusal has
already completed and is not retracted; the SDK's eager runner starts it at the
same point. To leave it out as well, run calls after the message ends and skip
every `tool_use` before the final `fallback` block.

A `message_delta` with `stop_reason: "refusal"` fails the read with
`INTEGRATION_ERROR` and aborts pending calls, with the event as `cause`. It
means no fallback took over: none is configured, the refusal carried no credit
token for the middleware, or every model in the chain refused. Anthropic treats
a refused reply's partial output as incomplete, so a call waiting to complete
never does. Earlier completions are not retracted.

A tool block's `content_block_start` at an index whose block has not reached
`content_block_stop` fails with `INTEGRATION_ERROR` and aborts pending calls
before the new call starts, so no fragment reaches the wrong call. A start at
an index whose block already stopped begins a new call.
Initial tool input is retained at block completion
when no nonempty argument delta arrives, including complete nonempty
objects. Initial input is subject to the same parser limits as streamed input.
Once argument text arrives, it replaces the initial input and must form valid
JSON; initial input never replaces incomplete or malformed arguments.
If the stream ends after `content_block_start` but before `content_block_stop`
and no nonempty argument delta has arrived, `finish()` and `readStructured`
fail with `INTEGRATION_ERROR` (with the call's `id`) and abort pending calls
instead of completing the initial input, even a complete nonempty one.
Streamed argument text follows the [end-of-stream rule](#end-of-stream): text
that already forms complete JSON, such as `{"city":"SF"}`, completes without
`content_block_stop`, including after `message_stop`, and incomplete text fails
with `INCOMPLETE_JSON`. A whitespace-only delta such as `" "` is argument text:
it replaces the initial input, and the call fails with `EMPTY_INPUT` whether or
not its block closes. The SDK's own `partialParse(" ")` throws too.
Pending Anthropic input metadata is released on terminal errors, failed
finalization, and managed reader disposal, including cancellation and early
return. Successful manual integrations still retain their completion history.
With fine-grained tool streaming (`eager_input_streaming: true`), the API
doesn't validate tool input, so a block can close with cut-off or invalid
JSON. The read then fails with a `SyntaxError` that has the call's `id`, such
as `INCOMPLETE_JSON`, `INVALID_JSON`, or `TRAILING_DATA`, and other calls in
the message don't complete. The error doesn't
carry the raw text; [examples/README.md](examples/README.md#anthropic-fine-grained-tool-streaming)
shows how to keep it.

The OpenAI integration accepts `client.responses.create({ ..., stream: true })`
directly, including SDK event interfaces for text and other non-tool events.
Non-tool events are ignored; callers do not need to cast or filter the stream.
Explicit `error`, `response.failed`, and terminal `response.incomplete` events
fail the reader, emit `STREAM_ERROR`, and abort active calls without finalizing
their pending arguments. Error messages and incomplete reasons are preserved;
decoded failure details are available as the error's `cause`. Previously
emitted completions are not retracted. The WebSocket `steered` incomplete reason
is a normal handoff and remains ignored.

It reads `function_call` items and remote MCP `mcp_call` items. MCP support
requires Streamfold 0.1.22 or newer; 0.1.21 and earlier ignore `mcp_call` items.
An `mcp_call` follows the function-call lifecycle under its output item ID:
`response.output_item.added` starts it, `response.mcp_call_arguments.delta`
streams its arguments, and `response.mcp_call_arguments.done` completes it with
the final `arguments`, even when they differ from the deltas. The MCP server
runs the tool after that, so `response.mcp_call.in_progress`, `.completed`, and
`.failed`, and the item's `output` and `error`, are the tool's outcome. Once
its arguments are complete, a failed remote call does not fail the reader or
retract them, and other calls keep streaming. Read the outcome from the final
`mcp_call` item if you show tool results. If an MCP call is still open when its
`response.output_item.done` arrives, for example because it failed before
`response.mcp_call_arguments.done`, it completes from that item's `arguments`,
which are checked like any final arguments: cut-off JSON such as
`{"query":"Pa` fails the reader with `INCOMPLETE_JSON` and aborts the other
pending calls. After `response.mcp_call_arguments.done`, that item event is
ignored.
`mcp_list_tools` items carry tool schemas,
not call arguments. `mcp_approval_request` items carry complete arguments with
no deltas to preview. Neither produces updates. `error`, `response.failed`,
and terminal `response.incomplete` abort pending MCP calls like any other.

`openAIChatCompletions` accepts `client.chat.completions.create({ ..., stream: true })`
from the same import. `openAI` and the `createStructuredStream` alias continue
to accept Responses events. The Chat Completions adapter requires Streamfold 0.1.20 or newer.

```ts
import { readStructured } from "streamfold";
import { openAIChatCompletions } from "streamfold/openai";

for await (const update of readStructured(chunks, {
  integration: openAIChatCompletions,
  limits: { snapshots: "immutable" },
})) {
  renderToolInput(update.id, update.partialValue);
}
```

Create one integration per Chat Completions request. It correlates function
arguments by choice and tool index and emits the provider's call ID. The first
chunk for each function must carry a nonempty, unique ID. Later chunks may omit
the ID or send `null` or `""`, as some OpenAI-compatible servers do; the function
keeps its first ID. `function.arguments: null` adds no argument text. A reused
ID, an invalid index, and tool data after a finished choice fail the stream.
Use `pushAll` or `readStructured` to retain every update in multi-tool chunks.

Some OpenAI-compatible servers omit a tool call's `index` or send
`index: null`, and LiteLLM numbers each chunk's calls from 0. Streamfold
reads these shapes by ID and never adds one call's argument text to another:

| Tool chunk | Result |
| --- | --- |
| No index, new nonempty ID | Starts a new call |
| No index, the ID of an open call | Continues that call |
| No index and no ID | Continues the latest open call when every other open call is complete; otherwise fails |
| No index and no ID, with a function name | Fails, because it starts a call that has no ID |
| No index, argument text for a call that is already complete | Fails |
| New ID at an index whose call is complete | Completes the earlier call, then starts the new one |
| New ID at an index whose call is incomplete | Fails ("tool id changed") |

A call is complete once its arguments hold a closed object, array, or string,
which is the parser's `complete` state. A number or a bare literal such as
`true` never completes early. Each failure is an `INTEGRATION_ERROR` and aborts
every pending parser. A first chunk with neither an index nor a nonempty ID
can't be read.

A choice completes only on `finish_reason: "tool_calls"` or `"stop"`, after any
arguments in that chunk. Empty arguments remain invalid JSON; they are not
replaced with `{}`. `length`, `content_filter`, unknown finish reasons, provider
errors, and EOF with active calls fail terminally and abort pending parsers.
Previously emitted completions are not retracted. Text, usage, and non-function
custom tools are ignored. A tool call is a function when its `type` is
`"function"`, omitted, or `null`; `null` is handled like an omitted type on the
first chunk and on later ones. A `custom` field or any other `type` marks a
custom tool, which is skipped. A later chunk that carries either for a started
function fails the stream. Deprecated `function_call` deltas are rejected;
request function tools with `tools` instead. Streamfold parses JSON but does not
validate the tool schema or execute the call.

The `OpenAiChatCompletionsEvent` type matches these rules. It accepts `null`
for `choices`, `delta`, `delta.tool_calls`, `error.message`, and a tool call's
`index`, `id`, `type`, `function.name`, and `function.arguments`, and it lets
`choices`, `delta`, and the tool `index` be omitted. A choice still needs a
numeric `index`. SDK streams typed this way, such as `@cerebras/cerebras_cloud_sdk`'s,
type-check with `openAIChatCompletions`. Through 0.1.22, the type required
`choices`, `delta`, and the tool `index` and rejected `null` in these fields,
although the runtime read them.

The `openRouter` adapter from `streamfold/openrouter` (since 0.1.22) accepts the
decoded stream from `await sdk.chat.send({ chatRequest: { ..., stream: true } })`.
It reads `delta.toolCalls` and `finishReason` with the same choice and call
index rules, including calls without an index, though `@openrouter/sdk`
1.5.151 requires `index` and throws a `ZodError` on such chunks before
Streamfold sees them.
A provider error preserves its message and details in `cause`.
See the [OpenRouter example](examples/README.md#openrouter-chat).

#### OpenAI Agents Runner

Pass the result of `runner.run(agent, input, { stream: true })` directly.
This subpath requires Streamfold 0.1.22 or newer; 0.1.21 and earlier do not
export it.

```ts
import { readStructured } from "streamfold";
import { openAIAgents } from "streamfold/openai-agents";

const run = await runner.run(agent, input, { stream: true, signal });
for await (const update of readStructured(run, { integration: openAIAgents, signal })) {
  renderToolInput(update.id, update.partialValue);
}
await run.completed;
const output = run.finalOutput;
```

With `@openai/agents` 0.22.0, this reads `raw_model_stream_event` envelopes
with `data.type === "model"` and dispatches `data.event` by the SDK's `source`:

| Source | Argument lifecycle |
| --- | --- |
| `openai-chat-completions` | Emits the function call ID. Uses Chat Completions finish reasons and resets choice/tool indexes at each `response_done`. Reads calls without an index like `openAIChatCompletions`, but the Runner's own accumulator in `@openai/agents` 0.22.0 merges them into one call under the first ID. |
| `openai-responses` | Emits the output item ID for function calls and hosted MCP calls, following the `openAI` rules. The argument-done event supplies authoritative JSON. Pending arguments finalize under the Responses EOF rules at turn end or normal EOF. |

Use one integration per sequential Runner stream. Preserve its model turn
boundaries. Run items, agent updates, text, and unknown sources produce no
argument updates. A handoff represented by a model function call emits
arguments once, like any other function call. Custom model providers, Realtime
events and text-only streams such as `run.toTextStream()` are outside this API.

A `complete` update describes one function's arguments. The Runner owns tool
execution, handoffs and final output. Read `run.finalOutput` after successful
completion. Reader or Runner errors can still occur after a call completes.
Pass the same abort signal to both consumers so cancelling an in-flight
request also discards pending arguments. To handle other SDK events in your
own loop, create one instance with `const inputs = openAIAgents()`,
call `inputs.pushAll(event)` for each event and call `inputs.finish()` on successful EOF.

#### Strands Agents

Pass `agent.stream()` from `@strands-agents/sdk` directly. This subpath
requires Streamfold 0.1.22 or newer; 0.1.21 and earlier do not export it.

```ts
import { readStructured } from "streamfold";
import { strands } from "streamfold/strands";

const controller = new AbortController();
const events = agent.stream("Weather in Paris?", { cancelSignal: controller.signal });
for await (const update of readStructured(events, {
  integration: strands,
  signal: controller.signal,
})) {
  renderToolInput(update.id, update.partialValue);
}
```

The adapter accepts both event levels Strands exposes. It unwraps the
`modelStreamUpdateEvent` envelopes from `agent.stream()`, and it reads the raw
`ModelStreamEvent` objects that a model's `stream()` yields, so the same
integration works with or without an `Agent`. Other agent events produce no
updates, except `afterModelCallEvent`, which reports a failed model call.

With `@strands-agents/sdk` 1.27.0, the model aggregates one content block at a
time, and its stop event carries no index. A call starts at a
`modelContentBlockStartEvent` whose `start.type` is `"toolUseStart"` and uses
its `toolUseId` as the call ID. Each `toolUseInputDelta` feeds that call, and
the next `modelContentBlockStopEvent` completes it. A tool use with no input
text completes as `{}`, as Strands parses it. Whitespace-only input fails with
`EMPTY_INPUT`; Strands rejects it too.

- A content block that starts while a tool use is open fails with
  `INTEGRATION_ERROR` (with the open call's `id`), because Strands drops the
  earlier tool's input in that case. Strands' OpenAI Chat Completions path
  (`api: "chat"`) emits that order for parallel tool calls and runs only the
  last one. Its default Responses path emits one block at a time.
- `maxTokens` and `modelContextWindowExceeded` stop reasons fail the reader and
  preserve the stop event as `cause`. A `modelMessageStopEvent` or EOF with an
  open call fails with `INTEGRATION_ERROR`, even when the input is complete
  JSON. Strands never runs a tool whose block did not stop.
- An `afterModelCallEvent` with an `error` fails the reader with that error's
  message and preserves the error as `cause`, unless a retry strategy or hook
  set `retry`. On a retry, the open call is discarded without a completion and
  the next attempt starts fresh. Strands' default strategy retries
  `ModelThrottledError` and `ModelNetworkError`.
- A `toolUseInputDelta` outside a tool block emits `UNMATCHED_TOOL_EVENT`.

A `complete` update means the input is final, not that Strands ran the tool. A
later length stop, a model error, or a hook that retries a successful model call
can still discard the message. Read `toolResultEvent` or the agent result for
tool outcomes. Breaking out of the reader closes the agent stream and releases
pending input. In Strands 1.27.0 that does not cancel the provider request, so
pass the same signal as `cancelSignal` to `agent.stream()` and as `signal` to
`readStructured`.

#### Integration methods

| Method | Returns |
| --- | --- |
| `pushAll(event)` | All lifecycle updates caused by this event, in order; `[]` for ignored events |
| `push(event)` | Legacy single update or `undefined`; some multi-call events return only the last update |
| `finish()` | Closes remaining calls and returns all completed calls, including those completed earlier |

Choose **one** push method per event; calling both consumes it twice. `pushAll`
is available on every built-in adapter (`BatchEventStructuredStream`). Existing
custom implementations of `EventStructuredStream` need not implement it.

Each `pushAll` result has `type: "start" | "update" | "complete"` in addition to
the existing stream state and `id`. A `"start"` can already contain an initial
value. A `"complete"` also has validated JSON `text` and final `value`.
`complete: true` in stream state only means the JSON root is complete; it does
not mean the provider has ended its arguments. No lifecycle update means that
a tool has executed or its arguments satisfy a schema.

LangChain has no per-call end event in this adapter, so its remaining calls
are finalized by `finish()`. The returned completion history is not a new batch
of lifecycle events; do not process already-seen completions twice.
Calls with omitted, empty, or whitespace-only arguments complete as `{}`, matching
the SDK. Any received non-whitespace argument text must form valid JSON;
incomplete or malformed arguments still fail. This applies to indexed calls and
calls correlated only by ID.

Anthropic server tool calls, such as web search, are ignored. LangChain gives a
`server_tool_use` block a content block at its `index` but no tool call chunk;
its input then arrives as chunks with that index and no `id`. Those chunks are
skipped, complete or cut off at `max_tokens`, until a new `id` takes the index.
A call that an earlier model call left at that index is finished first, as
when a new `id` takes it. With `outputVersion: "v1"`, LangChain converts the
`server_tool_use` block, so these chunks are still reported as
`UNMATCHED_TOOL_EVENT`.

Use one LangChain integration per model call. LangGraph's
`streamMode: "messages"` interleaves the calls of parallel nodes, which can all
use index 0; [`examples/langgraph.mjs`](examples/langgraph.mjs) routes each
message ID to its own integration and pool.

#### LangChain stream events

`langchainStreamEvents` from `streamfold/langchain` reads `@langchain/core`'s
`ChatModelStreamEvent`s: one handle from LangGraph's
`graph.streamEvents(input, { version: "v3" })` `run.messages`, or one chat
model's `streamEvents()` stream. It requires Streamfold 0.1.22 or newer; 0.1.21
and earlier do not export it.
`langchain` and the `createStructuredStream` alias still read message chunks,
which give no updates for these events.

```ts
import { readStructured } from "streamfold";
import { langchainStreamEvents } from "streamfold/langchain";

const run = await graph.streamEvents(input, { version: "v3", signal });
for await (const message of run.messages) {
  for await (const update of readStructured(message, {
    integration: langchainStreamEvents,
    signal,
  })) {
    renderToolInput(message.node, update.id, update.partialValue);
  }
}
```

Each handle is one model call, so give each its own integration. Reading
handles one after another is correct, but a parallel node's previews then wait
until the previous call ends. [`examples/langgraph.mjs`](examples/langgraph.mjs)
reads them at the same time. LangGraph's `run.messages` needs
`@langchain/langgraph` 1.3.0 or newer.

- A `content-block-start` with a `tool_call_chunk` block starts a call. Its
  `id` must be nonempty and unique within the model call.
- A `tool-call-delta` appends its `args`. A `block-delta` carries a snapshot of
  the arguments so far: the text beyond what was already received is appended,
  and a repeated snapshot changes nothing. A snapshot that rewrites earlier
  text fails, because that text has already been shown. A block can't mix the
  two forms. Core's chunk conversion sends slices from `@langchain/core` 1.3.0;
  earlier versions, and LangGraph's events for a message that wasn't streamed,
  send snapshots.
- A `content-block-finish` with a `tool_call` completes the call from the
  streamed text. If no argument text arrived, it completes from the finished
  `args` object.
- `invalid_tool_call`, an `error` event, and a call still open at
  `message-finish` or EOF fail the read with `INTEGRATION_ERROR` and abort
  every pending call. An `error` event's `message` becomes the error message,
  and the event is its `cause`. Previously emitted completions are not
  retracted.
- Text, reasoning, usage, and server tool call blocks are ignored. A server
  tool call whose input was cut off, for example at `max_tokens`, finishes as
  `invalid_tool_call`; it is ignored too.

The `@langchain/core` releases checked, a sample from 1.1.43 through 1.5.1,
finish a call with no argument text as `invalid_tool_call`, and with 1.4.1 and
1.5.1 the message leaves it out of `tool_calls`. A no-argument tool call
therefore fails the read; the graph won't run it either. In LangGraph 1.7.5, `run.abort()` does not stop the
graph. Pass a `signal` to `streamEvents` and abort that instead.

The Bedrock, Cohere, AG-UI, and Vercel adapters follow the same rule: a call
that ends with omitted, empty, or whitespace-only argument text completes as
`{}` once its closing event arrives. If the stream ends before that event, the
call is treated as cut off, not as a call with no arguments: `finish()` and
`readStructured` fail with `INTEGRATION_ERROR` (with the call's `id`) and abort
pending calls. Anthropic and Gemini apply the same rule to calls with no
argument text, but not to whitespace: a call whose only argument text is
whitespace fails with `EMPTY_INPUT`, closed or not. OpenAI Responses,
assistant-ui, and `defineAdapter` adapters never replace missing arguments with
`{}`; empty and whitespace-only calls fail with `EMPTY_INPUT`. OpenAI Chat
Completions still rejects empty arguments, as described above.

#### End of stream

A closed JSON value can't grow, so a call whose argument text already forms
complete JSON needs no closing event. When the source ends (`finish()`, or the
end of a `readStructured` source), every adapter except Pi, Strands, Mistral chat,
Mistral conversations, OpenRouter chat, LangChain stream events, and OpenAI Chat
Completions (including its Runner path) finalizes each open call from the
argument text it has received:

- Complete JSON, such as `{"city":"SF"}`, completes.
- Incomplete JSON, such as `{"city":"S`, fails with `INCOMPLETE_JSON`.
- No argument text fails with `INTEGRATION_ERROR` (with the call's `id`) in
  adapters that complete closed empty calls as `{}`, because the call was cut
  off rather than called with no arguments. It fails with `EMPTY_INPUT` in the
  adapters that reject empty arguments. LangChain has no per-call closing
  event, so EOF closes its calls.

OpenAI Chat Completions requires a successful `finish_reason`. OpenRouter and
Mistral chat require a successful `finishReason`. Mistral conversations require
`conversation.response.done`. Pi requires `toolcall_end`,
LangChain stream events require `content-block-finish`, and Strands requires
`modelContentBlockStopEvent`. For these adapters, EOF with an open call fails
with `INTEGRATION_ERROR` even when the argument text is complete JSON. Every
failure aborts the adapter's pending calls.

The first four outcome columns describe a call still open at EOF; the last two
describe a call whose closing event arrived. "Completes" means the call
finishes with the parsed argument text.

| Adapter | Closing event | Complete JSON | Incomplete JSON | No text | Whitespace only | No text, closed | Whitespace only, closed |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Anthropic, including beta | `content_block_stop` | Completes | `INCOMPLETE_JSON` | `INTEGRATION_ERROR` | `EMPTY_INPUT` | `{}` | `EMPTY_INPUT` |
| Gemini, `step.start` with `arguments: {}` | `step.stop` | Completes | `INCOMPLETE_JSON` | `INTEGRATION_ERROR` | `EMPTY_INPUT` | `{}` | `EMPTY_INPUT` |
| Gemini, `step.start` without `arguments` | `step.stop` | Completes | `INCOMPLETE_JSON` | `EMPTY_INPUT` | `EMPTY_INPUT` | `EMPTY_INPUT` | `EMPTY_INPUT` |
| Cohere | `tool-call-end` | Completes | `INCOMPLETE_JSON` | `INTEGRATION_ERROR` | `INTEGRATION_ERROR` | `{}` | `{}` |
| Bedrock | `contentBlockStop` | Completes | `INCOMPLETE_JSON` | `INTEGRATION_ERROR` | `INTEGRATION_ERROR` | `{}` | `{}` |
| Pi | `toolcall_end` | `INTEGRATION_ERROR` | `INTEGRATION_ERROR` | `INTEGRATION_ERROR` | `INTEGRATION_ERROR` | `{}` | `{}` |
| Strands | `modelContentBlockStopEvent` | `INTEGRATION_ERROR` | `INTEGRATION_ERROR` | `INTEGRATION_ERROR` | `INTEGRATION_ERROR` | `{}` | `EMPTY_INPUT` |
| AG-UI | `TOOL_CALL_END` | Completes | `INCOMPLETE_JSON` | `INTEGRATION_ERROR` | `INTEGRATION_ERROR` | `{}` | `{}` |
| Vercel `fullStream` | `tool-input-end`, `tool-call` | Completes | `INCOMPLETE_JSON` | `INTEGRATION_ERROR` | `INTEGRATION_ERROR` | `{}` | `{}` |
| Vercel UI stream | `tool-input-end`, `tool-input-available` | Completes | `INCOMPLETE_JSON` | `INTEGRATION_ERROR` | `INTEGRATION_ERROR` | `{}` | `{}` |
| LangChain | None; EOF closes every call | Completes | `INCOMPLETE_JSON` | `{}` | `{}` | `{}` | `{}` |
| LangChain stream events | `content-block-finish` | `INTEGRATION_ERROR` | `INTEGRATION_ERROR` | `INTEGRATION_ERROR` | `INTEGRATION_ERROR` | `INTEGRATION_ERROR` | `INTEGRATION_ERROR` |
| assistant-ui | `tool-call-args-text-finish` | Completes | `INCOMPLETE_JSON` | `EMPTY_INPUT` | `EMPTY_INPUT` | `EMPTY_INPUT` | `EMPTY_INPUT` |
| OpenAI Responses | `response.function_call_arguments.done` | Completes | `INCOMPLETE_JSON` | `EMPTY_INPUT` | `EMPTY_INPUT` | `EMPTY_INPUT` | `EMPTY_INPUT` |
| OpenAI Responses, remote MCP | `response.mcp_call_arguments.done`, `response.output_item.done` | Completes | `INCOMPLETE_JSON` | `EMPTY_INPUT` | `EMPTY_INPUT` | `EMPTY_INPUT` | `EMPTY_INPUT` |
| `defineAdapter` | `{ type: "end" }` | Completes | `INCOMPLETE_JSON` | `EMPTY_INPUT` | `EMPTY_INPUT` | `EMPTY_INPUT` | `EMPTY_INPUT` |
| Mistral chat | `finishReason` `tool_calls` or `stop` | `INTEGRATION_ERROR` | `INTEGRATION_ERROR` | `INTEGRATION_ERROR` | `INTEGRATION_ERROR` | `EMPTY_INPUT` | `EMPTY_INPUT` |
| Mistral conversations | `conversation.response.done` | `INTEGRATION_ERROR` | `INTEGRATION_ERROR` | `INTEGRATION_ERROR` | `INTEGRATION_ERROR` | `EMPTY_INPUT` | `EMPTY_INPUT` |
| OpenAI Chat Completions | `finish_reason` `tool_calls` or `stop` | `INTEGRATION_ERROR` | `INTEGRATION_ERROR` | `INTEGRATION_ERROR` | `INTEGRATION_ERROR` | `EMPTY_INPUT` | `EMPTY_INPUT` |
| OpenRouter chat | `finishReason` `tool_calls` or `stop` | `INTEGRATION_ERROR` | `INTEGRATION_ERROR` | `INTEGRATION_ERROR` | `INTEGRATION_ERROR` | `EMPTY_INPUT` | `EMPTY_INPUT` |

The LangChain stream events row closes each call the way `@langchain/core`
does: argument text that doesn't parse as JSON, including none or whitespace,
finishes as `invalid_tool_call`. A producer that finishes such a call as a
`tool_call` with an `args` object completes it from that object instead.

Arguments a provider supplies whole, such as Gemini's nonempty `step.start`
arguments, Vercel's `tool-call` input, or OpenAI's `.done` arguments, follow
the same JSON checks. Anthropic's initial `input` from `content_block_start`
is the exception described above: it is used only once its block closes.

Failures remain terminal and abort all active calls in the adapter's pool.
If an event changes several calls and then fails, `pushAll` throws without
returning a partial batch. It does not roll back previously returned live views.
Use a separate pool per response/session. Managed `readStructured` consumption
clears adapter call indexes and completion-deduplication records on every exit,
including early return, cancellation, errors, and normal EOF. Standalone
adapters retain their documented `finish()` completion history.

To cancel one call, call `pool.abort(id)` on the pool you gave the adapter.
The adapter drops that call's remaining deltas and its completion events, so
nothing more is emitted for it, and the other calls keep streaming. A later
start event with the same ID begins a new call. With the Vercel AI adapter, so
does a completion for the ID after a later `start-step`, which a Mastra retry
can send without a start. `langchain` has no start event: the chunk that
carries an ID starts the call, so chunks that repeat a cancelled call's ID are
dropped, even at a new index, until `finish()`. Calling `pool.finish(id)`
yourself ends a call the same way. Through 0.1.22, the cancelled call's next
delta failed the read, usually with `UNKNOWN_STREAM`, and aborted every other
call.

Cancelling still fails the whole read in two cases. A Chat Completions stream
that reuses a tool index for the next call, as LiteLLM does, or sends no index,
as Gemini's OpenAI-compatible endpoint does, needs the cancelled call's
complete arguments to tell where the next call starts. A Gemini call cancelled
in a hop that cuts it off is resumed by the next hop's `step.start` as a new
call, whose argument text then starts mid-document.

The OpenAI Responses adapter uses the final `arguments` from
`response.function_call_arguments.done` or `response.mcp_call_arguments.done`,
including when earlier deltas are missing or incomplete. Repeated completions
for an inactive call ID are ignored; an explicit new start allows that ID to be
reused. A delta for a call that already completed fails the read with
`UNKNOWN_STREAM` instead of starting the call again, as it does in the Vercel
AI adapter.

The Vercel adapter accepts both `streamText(...).fullStream` and
`toUIMessageStream()`. Within SDK step boundaries (`start-step` / `finish-step`),
`tool-input-end` ends the deltas; the subsequent `tool-call` supplies the final
input, including schema defaults and transforms. Calls still pending at a
`finish-step` with a non-error finish reason finalize from their streamed
arguments. UI `finish-step` events omit that reason, so pending calls stay open
until `finish` or EOF. A pending call with no argument text completes as `{}`
there only if `tool-input-end` already closed it. Otherwise the `finish-step`,
`finish`, or EOF fails with `INTEGRATION_ERROR` (with the call's `id`; a finish
event is preserved as `cause`), whatever the finish reason. `length` and
`content-filter` mean the model was stopped, so they never close an empty call;
a pending call whose argument text is already complete JSON still completes
there, as it would at EOF.
Outside SDK step boundaries, `tool-input-end` continues to complete a call
immediately; with no argument text it completes as `{}`, as `ai` does for
empty tool input.
`tool-call` and UI `tool-input-available` events also work without preceding
deltas. A repeated completion event in the same step, or in a stream without
step events, does not emit a duplicate result. After a later `start-step`, a
completion for the ID of a call an earlier step completed or cancelled begins a
new call, such as a retry or a provider that reuses IDs across steps. Through
0.1.22, a completion for a completed call's ID was dropped without a
diagnostic.

A `tool-input-start` with `inputEncoding: "text"` starts a call whose deltas
are raw text, not JSON. `ai` 7.0.142 and later set it for OpenAI custom
(free-form) tools. The reader skips that call and emits a `SKIPPED_TOOL_CALL`
diagnostic with its `id`. Its deltas, `tool-input-end`, and final `tool-call`
or `tool-input-available` produce no updates, and its UI `tool-input-error` or
`tool-call` marked `invalid: true` doesn't fail the reader. A skipped call that
never closes doesn't fail a `finish-step`, `finish`, or EOF. Other calls in the
same stream keep streaming and completing. Read a skipped call's text from the
SDK's own events or from the UI tool part's `rawInput`. A text start for a call
that is still open fails with `DUPLICATE_STREAM`, like any repeated start. The
encoding is only on `tool-input-start`, so a `tool-call` or
`tool-input-available` with no start completes from its final input, which for
a text tool is a JSON string.
SDK `error` events, UI `tool-input-error` events, and `tool-call` events marked
`invalid: true` terminate the reader, emit `STREAM_ERROR`, and abort all active
calls. Original `Error` objects are preserved; UI error text becomes an error
message. Tool execution outcomes (`tool-error`, `tool-output-error`, and
`tool-output-denied`) are ignored by the argument parser. Previously emitted
completions are not retracted.

Mastra agent chunks keep tool input under `payload`, so the Vercel adapter
reads none of them and reports `UNMATCHED_TOOL_EVENT`. Convert them with
`toAISdkStream(output, { from: "agent" })` from `@mastra/ai-sdk` first. The
adapter keeps a call open across `start-step`, and Mastra starts a new step
when it retries a model or falls back mid-call; the
[Mastra example](examples/README.md#mastra-agents) discards those abandoned
calls.

`finish-step` and `finish` events with `finishReason: "error"` also terminate
the reader and abort pending calls, even without a separate error event. The
ending event, including its raw finish reason and other metadata, is preserved
as `cause`.

SDK and UI `abort` events also terminate the reader and discard pending
arguments, even when the SDK's abort signal is not passed to `readStructured`.
The serialized reason becomes the error message, with a fallback when omitted;
the original event is preserved as `cause`. Passing a shared `signal` still
rejects with that signal's original reason.

For Mistral chat, pass the stream returned by `await client.chat.stream(...)`
to `readStructured` with `integration: mistralChat`. The `streamfold/mistral`
entry (since 0.1.22) accepts decoded `MistralChatEvent` frames. It reads
`frame.data.choices` and tracks each function by choice and tool index. A new
pair needs a unique, nonempty ID. The SDK's literal `"null"` placeholder or an
empty ID can continue a known pair, as can its original ID. Conflicting IDs or
reuse at another pair fail with `INTEGRATION_ERROR`. The SDK fills a missing
tool `index` with 0, so separate calls can share index 0; a new ID there
follows the Chat Completions rule for a new ID at a used index.

String arguments stream as deltas. A whole argument object supersedes earlier
deltas and seals the call's arguments. The adapter emits its final value on
`finishReason: "tool_calls"` or `"stop"`. Other reasons and EOF with a pending
call fail even when the buffered JSON is complete. See the
[Mistral chat example](examples/README.md#mistral-chat).

For Mistral Conversations, pass the stream from
`await client.beta.conversations.startStream(...)`, `appendStream(...)`, or
`restartStream(...)` to `readStructured` with `integration: mistralConversations`
from `streamfold/mistral`. It requires Streamfold 0.1.22 or newer; 0.1.21 and
earlier do not export it, and `mistralChat` reads none of these frames.

```ts
import { readStructured } from "streamfold";
import { mistralConversations } from "streamfold/mistral";

const events = await client.beta.conversations.startStream({ inputs, model, tools });
for await (const update of readStructured(events, { integration: mistralConversations })) {
  renderToolInput(update.id, update.partialValue);
}
```

With `@mistralai/mistralai` 3.4.0, every `function.call.delta` carries its
call's `toolCallId`, its `outputIndex`, and one fragment of `arguments`. The
first delta at an output index starts that call, and later deltas at that
index append to it. Updates use `toolCallId` as their `id`, the ID a
`function.result` entry answers.

The stream has no per-call end event, and parallel calls interleave by output
index, so neither closed JSON nor a delta at another index means a call is
done. Every call completes at `conversation.response.done`, in the order the
calls started. EOF before that event fails with `INTEGRATION_ERROR` (with the
call's `id`), even when the argument text is complete JSON. Empty arguments
fail with `EMPTY_INPUT`; they are not replaced with `{}`.

These fail with `INTEGRATION_ERROR` and abort every pending call:

- A `conversation.response.error`. Its `message` becomes the error message,
  and the event, including its numeric `code`, is the error's `cause`.
- A delta that can't be routed to exactly one call: a missing or empty
  `toolCallId`, an `outputIndex` that isn't a nonnegative integer, non-string
  `arguments`, a second call ID at an open output index, one call ID at two
  output indexes, or a delta after `conversation.response.done`. Every delta
  names its own call, so dropping one would lose argument text rather than
  skip a stray event.
- A `function.call.delta` the SDK could not decode. The SDK replaces an event
  that fails its schema with `{ type: "UNKNOWN", raw, isUnknown: true }`. The
  adapter reads `raw.type` only to recognize such a delta, a
  `conversation.response.done`, or a `conversation.response.error`; it never
  reads arguments from `raw`. The SDK also defaults an omitted `output_index`
  to 0, so parallel calls without it fail as a changed call.

Create one integration per response. Like every built-in integration,
`mistralConversations(pool, options)` throws `INVALID_OPTIONS` at creation,
listing every problem, when `pool` isn't a `StructuredStreamPool` (for example,
limits passed in its place) or when `options` or `onDiagnostic` has the wrong
type. After `finish()`, `pushAll` throws `INTEGRATION_ERROR`. After
`readStructured` disposes the integration, `pushAll` and `finish()` throw
`STREAM_DISPOSED`. A second successful
`finish()` returns the completion history, like other built-in adapters.
Text, built-in tool executions, and agent handoffs produce no updates. See the
[Mistral conversations example](examples/README.md#mistral-conversations).

The [Mistral Responses example](examples/README.md#mistral-responses) translates
`@mistralai/mistralai` frames into the existing OpenAI adapter's event shape.
It unwraps `frame.data` and maps the argument events' `itemId` to `item_id`.
No additional adapter or runtime SDK dependency is required.

For Cohere v2, pass `client.chatStream(...)` from `CohereClientV2` to
`readStructured` with `integration: cohere`. Both the SDK's camelCase
`toolCalls` payloads and decoded wire `tool_calls` payloads are accepted.
Calls are correlated by index and expose the tool-call ID. They finish at
`tool-call-end` or EOF. A `tool-call-start` at an index whose call has not
reached `tool-call-end` fails with `INTEGRATION_ERROR` and aborts pending
calls, so no fragment reaches the wrong call. A `tool-call-delta` or
`tool-call-end` with no started call at its index is ignored and emits
`UNMATCHED_TOOL_EVENT`. A call with no argument text completes as `{}` at
`tool-call-end`; at EOF without it, the reader fails with `INTEGRATION_ERROR`
and aborts pending calls. Text
and tool-plan events are ignored; malformed JSON and generation error messages
fail the integration. `ERROR` and `TIMEOUT`
endings also fail when error text is absent, using either the SDK's
`finishReason` or the wire's `finish_reason`. Pending calls are aborted, and
the ending's delta is preserved as the error's `cause`. Previously emitted
completions are not retracted. The Cohere SDK is not a runtime dependency
of Streamfold.

For Amazon Bedrock, pass the `stream` returned by `ConverseStreamCommand` to
`readStructured` with `integration: bedrock`. The adapter correlates tool-use
blocks by `contentBlockIndex` and exposes `toolUseId` as the call ID. A tool-use
`contentBlockStart` at an index whose block has not reached `contentBlockStop`
fails with `INTEGRATION_ERROR` and aborts pending calls before the new call
starts; an index whose block already stopped can start a new call. Text,
reasoning, and metadata events are ignored. Calls complete at their block stop
or EOF. A tool block with no input delta, or only empty input, completes as
`{}` at its block stop; at EOF without `contentBlockStop` it fails with
`INTEGRATION_ERROR` and aborts pending calls. Malformed or truncated JSON fails
and releases active parsers. Service
error events also fail the integration. The `malformed_model_output` and
`malformed_tool_use` message stop reasons fail the reader and abort pending
calls, preserving the message stop payload as `cause`. Previously emitted
completions are not retracted. AWS SDK types are accepted directly,
but the AWS SDK is not a runtime dependency of Streamfold.

`streamfold/bedrock` reads ConverseStream events only. Use it when you call
`ConverseStreamCommand`. When you call `InvokeModelWithResponseStreamCommand`
with a Claude model, each `chunk.bytes` is one Anthropic Messages stream event
as JSON; the Bedrock adapter reads no tool input from that stream and reports
only `NO_TOOL_EVENTS`. Decode the bytes and pass the events to
`streamfold/anthropic`, as the
[Bedrock InvokeModel example](examples/README.md#bedrock-invokemodel-with-claude)
does. Calls then follow the Anthropic rules above. Mid-stream exceptions such
as `ThrottlingException` are thrown by the SDK's iterator and rethrown
unchanged.

The Gemini adapter accepts the Interactions API's `arguments_delta` events
and the older `arguments` / `partial_arguments` shape. The empty object at
`step.start` is a placeholder while deltas arrive. A call with no argument
text retains `{}` at completion; nonempty initial arguments remain supported.
A `step.start` without `arguments` (or with `null` or `""`) has no placeholder:
the call completes only from argument text, and with none it fails with
`EMPTY_INPUT`, even after `step.stop`.
Calls finalize at EOF or when the interaction finishes: at an
`interaction.completed` (or legacy `interaction.complete`) whose status is one
of these:

| Status on `interaction.completed` | Result |
| --- | --- |
| `completed`, `requires_action`, `idle`, or none | Pending calls finalize. `requires_action` is the usual end of a turn that calls tools. |
| `requires_continuation`, `in_progress` | The hop ends, not the interaction. Pending calls stay open. |
| `failed`, `cancelled`, `incomplete`, `budget_exceeded` | Fails with `INTEGRATION_ERROR` and aborts pending calls. |
| `queued`, or any other value | Fails with `INTEGRATION_ERROR` and aborts pending calls, because the arguments may be incomplete. |

A function-call `step.start` that reuses the index of a call not yet
finalized in the same hop, even after that call's `step.stop`, fails with
`INTEGRATION_ERROR` and aborts pending calls.
At EOF, a call with no argument text completes as `{}` only after its
`step.stop`; otherwise `finish()` and `readStructured` fail with
`INTEGRATION_ERROR` (with the call's `id`) and abort pending calls.
Interaction statuses `failed`, `cancelled`, `incomplete`, and `budget_exceeded`
on completion or `interaction.status_update` events instead fail the reader
and abort pending calls before finalization. The status is included in the
error message. The interaction resource or status-update event is preserved
as `cause`, including any continuation token. Other status updates, including
unrecognized ones, leave pending calls active.

`@google/genai` resumes a stream that stops at the per-request decode token
limit (`automatic_continuation`, on by default). It yields every hop's events
on the same stream, including each hop's `interaction.created` and an
intermediate `interaction.completed` with status `requires_continuation`.
Pass the whole stream to one integration:

- Step indices number the steps of one hop. A hop ends at a continuation
  status or at the next `interaction.created`, and its indices no longer route
  events. A later hop's delta at an index it hasn't started is ignored with an
  `UNMATCHED_TOOL_EVENT` diagnostic.
- A call cut off before its `step.stop` continues when a later hop sends a
  function-call `step.start` with the same `id`; its deltas append to the
  argument text already received. If that `step.start` carries arguments other
  than `{}`, `""`, or `null`, the read fails with `INTEGRATION_ERROR`, because
  they could repeat or continue the earlier text. A call that stopped before its
  hop ended can't start again (`DUPLICATE_STREAM`).
- If the interaction finishes or the stream ends before a cut-off call is
  resumed, the read fails with `INTEGRATION_ERROR` and the call's `id`.
- If the stream ends after a continuation status, the read fails with
  `INTEGRATION_ERROR` even with no pending calls. Its `cause` is that hop's
  interaction, including `continuation_token`. With
  `automatic_continuation: false`, pass the next hop's events to the same
  integration to continue.

The SDK passes hop events through unchanged and doesn't document how a later
hop continues a cut-off step. Resuming by `id` was tested with synthetic hops
through the SDK, not against the Gemini API.
Streaming `error` events also fail the reader and abort pending calls. The
provider's message is preserved, with a fallback when omitted, and its error
object (including the provider code) is available as `cause`.

The AG-UI adapter completes arguments at `TOOL_CALL_END` or EOF. A call with
no `TOOL_CALL_ARGS` text completes as `{}` at `TOOL_CALL_END`, the value
`@ag-ui/client` passes to `onToolCallEndEvent`. At EOF without
`TOOL_CALL_END` it fails with `INTEGRATION_ERROR` and aborts pending calls;
`@ag-ui/client` resolves such a run, so only `finish()` reports it. A `RUN_ERROR`
terminates the reader, emits `STREAM_ERROR`, and aborts every pending call
without finalizing its arguments. The run message becomes the error message;
the original event, including its provider code, is preserved as `cause`.
Tool execution results remain outside the argument parser's lifecycle.

### Optional assistant-stream backend registration

```ts
import {
  initializeAssistantStream,
  disableAssistantStream,
} from "streamfold/assistant-ui";

const enabled = await initializeAssistantStream();
// Start assistant-stream parsers after checking enabled.
```

`initializeAssistantStream(): Promise<boolean>` opts subsequent shared parsers
into Streamfold when the host exposes `registerJsonParserBackend`. Missing peer,
host API, WebAssembly, or finalization support returns `false`; failed attempts
can be retried. Concurrent/repeated calls within one module share initialization.

Call `disableAssistantStream(): void` from the owning application's shutdown
or hot-module disposal hook. It removes only that module's registration,
synchronously cancels pending registration, and is safe to call repeatedly or
before initialization. A cancelled initializer resolves to `false`. A later
initializer starts a new attempt, even while the cancelled attempt is settling.

Existing parsers retain their backend and continue normally; disabling does not
dispose them. Other registrations retain their order and ownership. Module
copies have separate owners: clean up the old copy during reload to avoid
accumulating registrations. Importing the event adapter still registers nothing.

### Embedded tool-input parser

`createToolInputParser({ maxBytes?, maxDepth? })` from `streamfold/vercel-ai`
returns `{ push(delta), dispose() }` for hosts with a generic parser factory.
Pass the function directly to Vercel's proposed `experimental_createToolInputParser`
or Harness's proposed `initialToolInputParser`, or use a closure to set limits.
The host hooks are tracked in [vercel/ai#24197](https://github.com/vercel/ai/pull/24197)
and [harness-sdk#527](https://github.com/assistant-ui/harness-sdk/pull/527).

`push` returns a deeply frozen partial JSON value. Earlier values remain stable,
and each factory invocation owns a separate scanner. The defaults are 16 MiB
of UTF-8 input and 128 nesting levels, and both limits follow the
[option rules](#options). Malformed JSON and exceeded limits throw their parser
codes. An unsafe `__proto__` or `constructor.prototype` path throws a
`SyntaxError` with code `UNSAFE_KEY` and disposes the parser; the message names
the rule, not the path or its value. Raw surrogate pairs split
across deltas become visible once both halves arrive; escaped lone surrogates
remain lossless. These are Streamfold's partial-value semantics.

The host feeds restored raw input before new deltas and calls `dispose` on
completion, errors, reset, and cancellation. Disposal is idempotent and rejects
later pushes. Final provider input remains authoritative; partial values are
not schema-validated tool arguments. This factory does not register globally or
import a provider SDK. The existing event adapter exports remain available.

### Errors and diagnostics

```ts
import { createStructuredStreamPool, isStructuredStreamError } from "streamfold";
import { vercelAI } from "streamfold/vercel-ai";

const inputs = vercelAI(
  createStructuredStreamPool({ snapshots: "immutable" }),
  { onDiagnostic: (diagnostic) => console.warn(diagnostic) },
);

try {
  inputs.pushAll({ type: "tool-input-delta", id: "missing", delta: "{}" });
} catch (error) {
  if (isStructuredStreamError(error)) {
    console.error(error.code, error.id, error.adapter, error.eventType);
    // UNKNOWN_STREAM, missing, vercel-ai, tool-input-delta
  }
}
```

Streamfold annotates the original error, preserving `instanceof SyntaxError`,
`RangeError`, or `TypeError`. `isStructuredStreamError(error)` narrows it to
`StructuredStreamError`. Metadata:

| Field | Availability |
| --- | --- |
| `code` | Stable machine-readable category |
| `byteOffset` | Zero-based UTF-8 byte offset for Rust parser failures, not a JavaScript character index |
| `id`, `operation` | Pool call and operation, when known; scanners supply `operation` |
| `adapter`, `eventType` | Built-in adapter name and event type, when known; `finish()` has no event type |

A parser error's `code` and `byteOffset` don't depend on how the input is split
into pushes. The offset is the first byte the parser rejects; a malformed
number such as `1-2` is rejected at the byte after it, or at the end of the
input. `MAX_DEPTH_EXCEEDED` wins only when the bracket that exceeds `maxDepth`
is that byte or an earlier one. `MAX_BYTES_EXCEEDED` rejects a whole push, so
its `byteOffset` is the number of bytes accepted before that push.

Error codes include `UNEXPECTED_TOKEN`, `MISMATCHED_CLOSING`, `TRAILING_DATA`,
`EMPTY_INPUT`, `INCOMPLETE_JSON`, `INVALID_JSON`, `PARSER_ERROR`,
`MAX_BYTES_EXCEEDED`, `MAX_DEPTH_EXCEEDED`, `MAX_ACTIVE_STREAMS_EXCEEDED`,
`DUPLICATE_STREAM`, `UNKNOWN_STREAM`, `STREAM_DISPOSED`, `INVALID_CHUNK`,
`INVALID_OPTIONS`, `LIVE_SNAPSHOT_MODIFIED`, `UNSAFE_KEY`, `INTEGRATION_ERROR`,
`WASM_OUT_OF_MEMORY`, `WASM_TRAP`, `WASM_COMPILE_BLOCKED`, and
`WASM_UNAVAILABLE`.
[`LIVE_SNAPSHOT_MODIFIED`](#stream-state) and
[`UNSAFE_KEY`](#embedded-tool-input-parser) are described with the APIs that
throw them. Frozen upstream errors
are rethrown unchanged if metadata cannot be attached.

`WASM_OUT_OF_MEMORY` means a stream needed more of the Wasm memory that every
stream in the process shares than was left (see
[`IncrementalJsonScanner`](#incrementaljsonscanner)). It is a `RangeError`
with the stream's `byteOffset`; scanner creation and pool `start()` report
offset `0`. Only that stream stops, as with any parser error, and other
streams continue. Finish, abort, or dispose streams you no longer need, or
lower `maxBytes` or `maxActiveStreams`.

`WASM_TRAP` means the Rust parser crashed inside WebAssembly. It is a plain
`Error` whose `cause` is the original `WebAssembly.RuntimeError`. Streamfold
discards the crashed Wasm instance: the failing stream and every other open
stream that shared it throw `WASM_TRAP` on their next operation, and new
streams start on a fresh instance. Start a new stream to retry, and report the
input if the crash repeats.

`WASM_COMPILE_BLOCKED` means the runtime refused to compile Streamfold's
embedded Wasm module, as edge isolates such as Cloudflare Workers and Vercel
Edge Functions do, and as pages do when their Content-Security-Policy blocks
Wasm. It is a plain `Error` whose `cause` is the original error
from `new WebAssembly.Module()` or `WebAssembly.compile()`, usually a
`WebAssembly.CompileError`. Scanner creation and pool `start()` throw it,
`prepareStreamfold()` rejects with it, and `readStructured` and adapters report
it with this code instead of `INTEGRATION_ERROR`. Nothing is cached, so each
attempt compiles again. Parse in Node.js instead of an edge isolate, or add
`'wasm-unsafe-eval'` to the page's `script-src`.

`WASM_UNAVAILABLE` means the runtime has no `WebAssembly` at all, so nothing
was compiled and the error has no `cause`. Node.js started with `--jitless` is
one such runtime. It is a plain `Error`, thrown and reported from the same
places as `WASM_COMPILE_BLOCKED`, and nothing is cached. Remove `--jitless`, or
run Streamfold in a runtime with WebAssembly support.

`onDiagnostic` is optional; nothing is logged by default. A built-in
integration throws `INVALID_OPTIONS` when it is created with an `onDiagnostic`
that isn't a function or `undefined`. `readStructured` rejects one passed beside
`integration` itself, before it creates the integration. Diagnostics include
`code`, `message`, `adapter`, and relevant event/call context:

- `NO_TOOL_EVENTS`: emitted once at `finish()` after events were consumed but
  no calls matched. Text-only responses are valid; this is a debugging hint.
- `UNMATCHED_TOOL_EVENT`: a recognizable tool event lacks a matching ID/index
  or start. Unrelated text events are ignored.
- `SKIPPED_TOOL_CALL`: a recognized call has input the reader doesn't parse,
  such as a Vercel AI tool input with `inputEncoding: "text"`. It is emitted
  once per call, with the call's `id`; the call produces no updates.
- `STREAM_ERROR`: a terminal failure, with the original `error`.

Diagnostics do not attach event payloads or argument text. They do contain
IDs and original error messages; redact sensitive application identifiers in
your logger. Callback exceptions and rejected callback promises are ignored so
logging cannot break parsing. Callback promises are not awaited and cannot delay
parsing or cleanup.

A built-in integration's callback can push into the stream it reports on, for
example to feed a replacement event. The nested call returns its own updates,
and the outer `push` or `pushAll` still returns the result for its event. If
the nested call fails the stream, the outer `push` or `pushAll` throws that
same error, and later calls do too.

Custom factories accept the same callback in their options:
`weatherAdapter({ snapshots: "immutable", onDiagnostic })`. Custom diagnostics
use `adapter: "custom"` and preserve mapper/protocol failures as well as pool
errors. For managed consumption, pass `onDiagnostic` beside `adapter` or
`integration`; it is forwarded to the selected factory. Upstream iterator and
consumer errors still propagate unchanged and are not reported by adapter
diagnostics.

See [MIGRATION.md](MIGRATION.md) for accepted event shapes and provider examples.
