export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export type StructuredStreamPath = readonly (string | number)[];
export type StructuredStreamFieldState = "partial" | "complete";

export interface StructuredStreamOptions {
  /** Maximum UTF-8 bytes accepted by one stream, from 1 to 4294967295. Defaults to 16 MiB. */
  readonly maxBytes?: number | undefined;
  /** Maximum nested object/array depth, from 1 to 65535. Defaults to 128. */
  readonly maxDepth?: number | undefined;
  /** Live views by default; immutable snapshots are frozen with structural sharing. */
  readonly snapshots?: "live" | "immutable" | undefined;
}

export interface StructuredStreamPoolOptions extends StructuredStreamOptions {
  /** Maximum number of concurrently active streams, from 1 to 4294967295. Defaults to 256. */
  readonly maxActiveStreams?: number | undefined;
}

export type StructuredStreamPatch =
  | {
      readonly op: "set";
      readonly path: StructuredStreamPath;
      readonly value: JsonValue;
    }
  | {
      readonly op: "append";
      readonly path: StructuredStreamPath;
      readonly value: string;
    }
  | {
      readonly op: "complete";
      readonly path: StructuredStreamPath;
    };

export interface StreamState {
  /** Number of UTF-8 bytes processed by the Rust parser. */
  readonly bytesSeen: number;
  readonly depth: number;
  readonly complete: boolean;
  readonly inString: boolean;
  readonly changes: readonly StructuredStreamPatch[];
  /** Live by default; a stable, deeply frozen value with `snapshots: "immutable"`. */
  readonly partialValue: JsonValue | undefined;
}

export interface CompletedStructuredStream<Id = string> extends StreamState {
  readonly id: Id;
  readonly text: string;
  /** Shares the final frozen partialValue in immutable mode; separately parsed in live mode. */
  readonly value: JsonValue;
}

export interface ActiveStructuredStream<Id = string> extends StreamState {
  readonly id: Id;
}

export type StructuredStreamUpdate<Id = string> =
  | ActiveStructuredStream<Id>
  | CompletedStructuredStream<Id>
  | undefined;

export interface EventStructuredStream<Event, Id = string> {
  push(event: Event): StructuredStreamUpdate<Id>;
  finish(): readonly CompletedStructuredStream<Id>[];
}

export type StructuredStreamLifecycleUpdate<Id = string> =
  | (ActiveStructuredStream<Id> & { readonly type: "start" | "update" })
  | (CompletedStructuredStream<Id> & { readonly type: "complete" });

export interface BatchEventStructuredStream<Event, Id = string>
  extends EventStructuredStream<Event, Id> {
  /** Consume once and return every call update, in event order. */
  pushAll(event: Event): readonly StructuredStreamLifecycleUpdate<Id>[];
}

export type StructuredStreamErrorCode =
  | "UNEXPECTED_TOKEN"
  | "MISMATCHED_CLOSING"
  | "TRAILING_DATA"
  | "EMPTY_INPUT"
  | "INCOMPLETE_JSON"
  | "INVALID_JSON"
  | "PARSER_ERROR"
  | "MAX_BYTES_EXCEEDED"
  | "MAX_DEPTH_EXCEEDED"
  | "MAX_ACTIVE_STREAMS_EXCEEDED"
  | "DUPLICATE_STREAM"
  | "UNKNOWN_STREAM"
  | "STREAM_DISPOSED"
  | "INVALID_CHUNK"
  | "INVALID_OPTIONS"
  | "LIVE_SNAPSHOT_MODIFIED"
  | "UNSAFE_KEY"
  | "INTEGRATION_ERROR"
  | "WASM_OUT_OF_MEMORY"
  | "WASM_TRAP"
  | "WASM_COMPILE_BLOCKED"
  | "WASM_UNAVAILABLE";

/** Metadata on the original SyntaxError, RangeError, TypeError, or Error. */
export interface StructuredStreamError extends Error {
  readonly streamfold: true;
  readonly code: StructuredStreamErrorCode;
  /** Zero-based UTF-8 byte offset, when supplied by the parser. */
  readonly byteOffset?: number;
  readonly id?: unknown;
  readonly operation?: "start" | "push" | "finish" | "getFieldState";
  readonly adapter?: string;
  readonly eventType?: string;
}

export function isStructuredStreamError(
  error: unknown,
): error is StructuredStreamError;

export interface StructuredStreamDiagnostic {
  readonly code:
    | "NO_TOOL_EVENTS"
    | "UNMATCHED_TOOL_EVENT"
    | "SKIPPED_TOOL_CALL"
    | "STREAM_ERROR";
  readonly message: string;
  readonly adapter: string;
  readonly eventType?: string;
  readonly id?: unknown;
  readonly error?: Error;
}

export interface StructuredStreamIntegrationOptions {
  /** Opt-in diagnostics. No logging by default. Callback exceptions are ignored. */
  readonly onDiagnostic?:
    | ((diagnostic: StructuredStreamDiagnostic) => void)
    | undefined;
}

export interface StructuredStreamIntegration<Event, Id = string> {
  (pool?: StructuredStreamPool<Id>): EventStructuredStream<Event, Id>;
}

/**
 * Built-in integrations throw one `INVALID_OPTIONS` error when called with a
 * `pool` that isn't a `StructuredStreamPool`, such as limits or options passed
 * in its place, or with an `options` or `onDiagnostic` of the wrong type.
 */
export interface BatchStructuredStreamIntegration<Event, Id = string> {
  (
    pool?: StructuredStreamPool<Id>,
    options?: StructuredStreamIntegrationOptions,
  ): BatchEventStructuredStream<Event, Id>;
}

export type StructuredStreamOperation<Id = string> =
  | { readonly type: "start"; readonly id: Id }
  | { readonly type: "delta"; readonly id: Id; readonly text: string }
  | { readonly type: "end"; readonly id: Id }
  | { readonly type: "abort"; readonly id: Id };

/** Translate one decoded event into zero or more ordered operations. */
export type StructuredStreamMapper<Event, Id = string> = (
  event: Event,
) => readonly StructuredStreamOperation<Id>[];

export interface BatchStructuredStream<Event, Id = string> {
  pushAll(event: Event): readonly StructuredStreamLifecycleUpdate<Id>[];
  /** Finalize remaining calls only. Repeated successful calls return []. */
  finish(): readonly (CompletedStructuredStream<Id> & {
    readonly type: "complete";
  })[];
  /** Release active parsers without finalizing their JSON. Idempotent. */
  dispose(): void;
}

export interface StructuredStreamAdapterOptions
  extends StructuredStreamPoolOptions,
    StructuredStreamIntegrationOptions {}

/** Calling the adapter creates an independent parser pool. */
export interface StructuredStreamAdapter<Event, Id = string> {
  (options?: StructuredStreamAdapterOptions): BatchStructuredStream<Event, Id>;
}

/** Operation IDs must not be `undefined`, `null`, or `NaN`; those fail with `INTEGRATION_ERROR`. */
export function defineAdapter<Event, Id extends {} = string>(
  mapEvent: StructuredStreamMapper<Event, Id>,
): StructuredStreamAdapter<Event, Id>;

export interface ReadStructuredOptions<Event, Id = string>
  extends StructuredStreamIntegrationOptions {
  /** Stop waiting and release parsers; pass the same signal to the transport. */
  readonly signal?: AbortSignal | undefined;
  readonly adapter: StructuredStreamAdapter<Event, Id>;
  readonly integration?: undefined;
  readonly limits?: StructuredStreamPoolOptions | undefined;
}

export interface ReadStructuredIntegrationOptions<Event, Id = string>
  extends StructuredStreamIntegrationOptions {
  /** Stop waiting and release parsers; pass the same signal to the transport. */
  readonly signal?: AbortSignal | undefined;
  readonly integration: BatchStructuredStreamIntegration<Event, Id>;
  readonly adapter?: undefined;
  readonly limits?: StructuredStreamPoolOptions | undefined;
}

/**
 * Consume decoded events, finalizing at EOF and disposing on every exit.
 * The first `next()` rejects with one `INVALID_OPTIONS` error listing every invalid argument.
 */
export function readStructured<Event, Id = string>(
  events: AsyncIterable<Event> | Iterable<Event> | ReadableStream<Event>,
  options:
    | ReadStructuredOptions<Event, Id>
    | ReadStructuredIntegrationOptions<Event, Id>,
): AsyncGenerator<StructuredStreamLifecycleUpdate<Id>, void, unknown>;

export class IncrementalJsonScanner {
  /** Throws one `INVALID_OPTIONS` error listing every invalid option. */
  constructor(options?: StructuredStreamOptions);
  push(chunk: string): StreamState;
  finish(): StreamState;
  getFieldState(path: StructuredStreamPath): StructuredStreamFieldState;
  dispose(): void;
  readonly backend: "rust-wasm";
  readonly state: StreamState;
  /** Live by default; a stable, deeply frozen value with `snapshots: "immutable"`. */
  readonly value: JsonValue | undefined;
}

export class StructuredStreamPool<Id = string> {
  /** Throws one `INVALID_OPTIONS` error listing every invalid option. */
  constructor(options?: StructuredStreamPoolOptions);
  start(id: Id, initialChunk?: string): ActiveStructuredStream<Id>;
  push(id: Id, delta: string): ActiveStructuredStream<Id>;
  finish(id: Id, finalText?: string): CompletedStructuredStream<Id>;
  getFieldState(id: Id, path: StructuredStreamPath): StructuredStreamFieldState;
  abort(id: Id): boolean;
  has(id: Id): boolean;
  readonly activeIds: readonly Id[];
  readonly size: number;
}

export function createStructuredStream(
  options?: StructuredStreamOptions,
): IncrementalJsonScanner;
export function createStructuredStream<Event, Id = string>(
  adapter: StructuredStreamAdapter<Event, Id>,
): BatchStructuredStream<Event, Id>;
export function createStructuredStream<Event, Id = string>(
  integration: BatchStructuredStreamIntegration<Event, Id>,
): BatchEventStructuredStream<Event, Id>;
export function createStructuredStream<Event, Id = string>(
  integration: StructuredStreamIntegration<Event, Id>,
): EventStructuredStream<Event, Id>;
export function createStructuredStreamPool<Id = string>(
  options?: StructuredStreamPoolOptions,
): StructuredStreamPool<Id>;

/** Compile and cache the embedded WebAssembly module before creating scanners. */
export function prepareStreamfold(): Promise<void>;

export const STREAMFOLD_ENGINE: "rust-wasm";
export const DEFAULT_STREAM_LIMITS: {
  readonly maxBytes: number;
  readonly maxDepth: number;
  readonly maxActiveStreams: number;
};
