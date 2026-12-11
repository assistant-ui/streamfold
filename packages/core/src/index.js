import {
  createWasmParser,
  finishWasmParser,
  freeWasmParser,
  pushWasmParser,
  readWasmParser,
} from "./internal/wasm-runtime.js";
import { applyImmutableChanges, cloneJsonValue } from "./internal/snapshots.js";
import { pathOf } from "./internal/patch-paths.js";
import { annotateError, streamError } from "./internal/errors.js";
import { normalizeStreamLimits } from "./internal/options.js";
import {
  appendString,
  COMPACTED_DELTAS,
  createStringAppends,
} from "./internal/string-appends.js";
import { recordBuiltinPush } from "./internal/builtin-push.js";

export { isStructuredStreamError } from "./internal/errors.js";
export { prepareWasm as prepareStreamfold } from "./internal/wasm-runtime.js";
export { defineAdapter } from "./adapter.js";
export { readStructured } from "./read-structured.js";
export { DEFAULT_STREAM_LIMITS } from "./internal/options.js";

export const STREAMFOLD_ENGINE = "rust-wasm";

let parserFinalizer;

// Updates are built as literals with a fixed key order. Spreading the parser
// state into a new object copies it through the runtime on every push.
const toUpdate = (state, changes, partialValue) => ({
  bytesSeen: state.bytesSeen,
  depth: state.depth,
  complete: state.complete,
  inString: state.inString,
  changes,
  partialValue,
});

export class IncrementalJsonScanner {
  #parser;
  #value;
  #fields = createFieldStates();
  #error;
  #immutable;
  #appends = createStringAppends();

  constructor(options) {
    const limits = normalizeStreamLimits(options);
    this.#immutable = limits.snapshots === "immutable";
    this.#parser = createWasmParser(limits);
    if (typeof FinalizationRegistry === "function")
      parserFinalizer ??= new FinalizationRegistry(freeWasmParser);
    parserFinalizer?.register(this, this.#parser, this);
  }

  push(chunk) {
    try {
      const update = pushWasmParser(this.#getParser(), chunk);
      const changes = this.#apply(update.changes, update.state.complete);
      return toUpdate(update.state, changes, this.#value);
    } catch (error) {
      throw this.#fail(error, "push");
    }
  }

  finish() {
    try {
      const update = finishWasmParser(this.#getParser());
      const changes = this.#apply(update.changes, update.state.complete);
      return toUpdate(update.state, changes, this.#value);
    } catch (error) {
      throw this.#fail(error, "finish");
    }
  }

  get state() {
    return {
      ...readWasmParser(this.#getParser()),
      changes: [],
      partialValue: this.#value,
    };
  }

  get value() {
    return this.#value;
  }

  getFieldState(path) {
    return isFieldComplete(this.#fields, this.#value, path) ? "complete" : "partial";
  }

  get backend() {
    return STREAMFOLD_ENGINE;
  }

  dispose() {
    if (this.#parser !== undefined) {
      parserFinalizer?.unregister(this);
      freeWasmParser(this.#parser);
      this.#parser = undefined;
    }
    this.#error = undefined;
  }

  #getParser() {
    if (this.#error !== undefined) throw this.#error;
    if (this.#parser === undefined) {
      throw streamError(
        new Error("Structured stream has been disposed"),
        "STREAM_DISPOSED",
      );
    }
    return this.#parser;
  }

  #fail(error, operation) {
    const failure =
      error instanceof Error ? error : new Error("Structured stream failed");
    if (this.#parser !== undefined) {
      parserFinalizer?.unregister(this);
      freeWasmParser(this.#parser);
      this.#parser = undefined;
    }
    this.#error = failure;
    if (failure.operation === undefined) annotateError(failure, { operation });
    return failure;
  }

  #apply(changes, complete) {
    let invalidated = false;
    if (this.#immutable)
      this.#value = applyImmutableChanges(this.#value, changes, this.#appends);
    for (const change of changes) {
      const path = pathOf(change);
      if (change.op === "invalidate") {
        if (!complete) openField(this.#fields, path);
        invalidated = true;
      } else if (change.op === "complete") {
        if (!complete) completeField(this.#fields, path);
      } else if (change.op === "set") {
        if (!complete) openField(this.#fields, path);
        if (!this.#immutable) {
          this.#value = setAtPath(
            this.#value,
            path,
            cloneJsonValue(change.value),
          );
        }
        if (!complete) openContainer(this.#fields, change.value);
      } else if (!this.#immutable) {
        const current = getAtPath(this.#value, path);
        this.#value = setAtPath(
          this.#value,
          path,
          appendString(this.#appends, current, change.value),
          true,
        );
      }
    }
    if (complete) {
      completeField(this.#fields, []);
      this.#appends = createStringAppends();
    }
    return invalidated ? changes.filter(({ op }) => op !== "invalidate") : changes;
  }
}

export const createStructuredStream = (integrationOrOptions) => {
  if (
    integrationOrOptions === undefined ||
    (typeof integrationOrOptions === "object" &&
      integrationOrOptions !== null &&
      !Array.isArray(integrationOrOptions))
  ) {
    return new IncrementalJsonScanner(integrationOrOptions);
  }
  if (typeof integrationOrOptions !== "function") {
    throw streamError(
      new TypeError(
        "A Streamfold argument must be an integration or options object",
      ),
      "INVALID_OPTIONS",
    );
  }
  return integrationOrOptions();
};

export class StructuredStreamPool {
  #streams = new Map();
  #maxActiveStreams;
  #streamOptions;

  constructor(options) {
    const limits = normalizeStreamLimits(options, true);
    this.#maxActiveStreams = limits.maxActiveStreams;
    this.#streamOptions = {
      maxBytes: limits.maxBytes,
      maxDepth: limits.maxDepth,
      snapshots: limits.snapshots,
    };
  }

  start(id, initialChunk = "") {
    if (typeof initialChunk !== "string") {
      throw streamError(
        new TypeError("A structured stream chunk must be a string"),
        "INVALID_CHUNK",
        { id, operation: "start" },
      );
    }
    if (this.#streams.has(id)) {
      throw streamError(
        new Error(`Structured stream already exists: ${String(id)}`),
        "DUPLICATE_STREAM",
        { id, operation: "start" },
      );
    }
    if (this.#streams.size >= this.#maxActiveStreams) {
      throw streamError(
        new RangeError(
          `Structured stream pool exceeds maxActiveStreams (${this.#maxActiveStreams})`,
        ),
        "MAX_ACTIVE_STREAMS_EXCEEDED",
        { id, operation: "start" },
      );
    }

    const entry = {
      scanner: createStructuredStream(this.#streamOptions),
      chunks: [],
      blocks: [],
    };
    this.#streams.set(id, entry);
    if (initialChunk.length > 0) {
      try {
        return this.push(id, initialChunk);
      } catch (error) {
        throw annotateError(error, { operation: "start" });
      }
    }
    return { id, ...entry.scanner.state };
  }

  push(id, delta) {
    const entry = this.#streams.get(id);
    if (entry === undefined) {
      throw streamError(
        new Error(
          `Unknown structured stream: ${String(id)} (push requires an active call)`,
        ),
        "UNKNOWN_STREAM",
        { id, operation: "push" },
      );
    }
    if (delta !== "") {
      entry.chunks.push(delta);
      // Every COMPACTED_DELTAS deltas are joined into one flat block, so the
      // text keeps a byte or two per character instead of a string per delta.
      if (entry.chunks.length >= COMPACTED_DELTAS) {
        entry.blocks.push(entry.chunks.join(""));
        entry.chunks = [];
      }
    }
    try {
      const update = entry.scanner.push(delta);
      return {
        id,
        bytesSeen: update.bytesSeen,
        depth: update.depth,
        complete: update.complete,
        inString: update.inString,
        changes: update.changes,
        partialValue: update.partialValue,
      };
    } catch (error) {
      this.abort(id);
      throw annotateError(error, { id, operation: "push" });
    }
  }

  finish(id, finalText) {
    const entry = this.#streams.get(id);
    if (entry === undefined) {
      throw streamError(
        new Error(`Unknown structured stream: ${String(id)}`),
        "UNKNOWN_STREAM",
        { id, operation: "finish" },
      );
    }

    try {
      if (entry.chunks.length > 0) entry.blocks.push(entry.chunks.join(""));
      let text = entry.blocks.join("");
      let changes;
      if (finalText !== undefined && finalText !== text) {
        entry.scanner.dispose();
        entry.scanner = createStructuredStream(this.#streamOptions);
        changes = entry.scanner.push(finalText).changes;
        text = finalText;
      }
      const state = entry.scanner.finish();
      if (changes !== undefined) state.changes = changes.concat(state.changes);
      const value = this.#streamOptions.snapshots === "immutable"
        ? state.partialValue
        : JSON.parse(text);
      return { id, text, value, ...state };
    } catch (error) {
      throw annotateError(error, { id, operation: "finish" });
    } finally {
      this.#streams.delete(id);
      entry.scanner.dispose();
    }
  }

  getFieldState(id, path) {
    const entry = this.#streams.get(id);
    if (entry === undefined) {
      throw streamError(
        new Error(`Unknown structured stream: ${String(id)}`),
        "UNKNOWN_STREAM",
        { id, operation: "getFieldState" },
      );
    }
    return entry.scanner.getFieldState(path);
  }

  abort(id) {
    const entry = this.#streams.get(id);
    if (entry === undefined) return false;
    this.#streams.delete(id);
    entry.scanner.dispose();
    return true;
  }

  has(id) {
    return this.#streams.has(id);
  }

  get activeIds() {
    return [...this.#streams.keys()];
  }

  get size() {
    return this.#streams.size;
  }
}
recordBuiltinPush(StructuredStreamPool.prototype.push);

export const createStructuredStreamPool = (options) =>
  new StructuredStreamPool(options);

// Messages never name the path: its keys come from the argument text.
const liveSnapshotError = (message) =>
  streamError(
    new TypeError(
      `${message} Live snapshots are updated in place; change a copy instead, or pass \`snapshots: "immutable"\` for snapshots Streamfold never writes to.`,
    ),
    "LIVE_SNAPSHOT_MODIFIED",
  );

const getAtPath = (root, path, end = path.length) => {
  let current = root;
  for (let index = 0; index < end; index++) {
    const segment = path[index];
    if (current == null || !Object.hasOwn(current, segment)) {
      throw liveSnapshotError(
        "Streamfold could not update `partialValue`: a property it was still updating was deleted or replaced.",
      );
    }
    current = current[segment];
  }
  return current;
};

const setAtPath = (root, path, value, append = false) => {
  if (path.length === 0) return value;

  const target = getAtPath(root, path, path.length - 1);
  const key = path.at(-1);
  try {
    if (append) {
      const descriptor = Object.getOwnPropertyDescriptor(target, key);
      if (descriptor?.writable && descriptor.enumerable && descriptor.configurable) {
        target[key] = value;
        return root;
      }
    } else if (!(key in target)) {
      // With no own or inherited property to run a setter or reject the write,
      // assignment creates the same data property as defineProperty, without
      // building a descriptor. `__proto__` and inherited keys are defined.
      target[key] = value;
      return root;
    }
    Object.defineProperty(target, key, {
      configurable: true,
      enumerable: true,
      value,
      writable: true,
    });
  } catch (error) {
    // The engine's TypeError names the key, so it is not kept as the cause.
    // Other errors come from accessors or proxies the caller assigned.
    if (!(error instanceof TypeError)) throw error;
    throw liveSnapshotError(
      "Streamfold could not update `partialValue`: part of it was frozen, sealed, or made non-extensible, as Immer's auto-freeze and a deep `Object.freeze` do.",
    );
  }
  return root;
};

// The parser finishes values in document order, so only the values on the path
// it is still writing are partial. `path` holds that path's keys. `containers`
// has one entry per open container on it, root first: -1 for an object, or the
// number of finished items for an array. Every other item below that count,
// and every other key the open object has, is complete. This keeps field states
// to the depth of the document: a node per finished value let one unclosed
// array of 2 million numbers hold over 200 MiB of heap.
const createFieldStates = () => ({ complete: false, path: [], containers: [] });

// Shortens the open path to `length` keys. Writing an array's length is a
// runtime call even when nothing changes, so the usual cases, no change or one
// finished key, are handled without it.
const truncatePath = (path, length) => {
  if (path.length === length + 1) path.pop();
  else if (path.length !== length) path.length = length;
};

// Starts writing the value at `path`, or restarts it for a duplicate key or a
// replacement number. Its parents are the open containers already on the path.
const openField = (fields, path) => {
  const depth = path.length;
  if (depth === 0) {
    fields.complete = false;
    fields.path.length = 0;
    fields.containers.length = 0;
    return;
  }
  if (fields.containers.length > depth) fields.containers.length = depth;
  truncatePath(fields.path, depth - 1);
  fields.path.push(String(path[depth - 1]));
};

// Called after `openField` once a `set` has written an object or array.
const openContainer = (fields, value) => {
  if (value !== null && typeof value === "object")
    fields.containers.push(Array.isArray(value) ? 0 : -1);
};

const completeField = (fields, path) => {
  const depth = path.length;
  if (depth === 0) {
    fields.complete = true;
    fields.path.length = 0;
    fields.containers.length = 0;
    return;
  }
  if (fields.containers.length > depth) fields.containers.length = depth;
  truncatePath(fields.path, depth - 1);
  if (fields.containers[depth - 1] >= 0)
    fields.containers[depth - 1] = Number(path[depth - 1]) + 1;
};

const isFinishedIndex = (key, finished) => {
  const index = Number(key);
  return Number.isInteger(index) && index >= 0 && index < finished && String(index) === key;
};

const hasOwnKey = (container, key) =>
  container !== null && typeof container === "object" && Object.hasOwn(container, key);

const isFieldComplete = (fields, value, path) => {
  if (fields.complete) return true;
  let depth = 0;
  let container = value;
  for (const segment of path) {
    const key = String(segment);
    const finished = fields.containers[depth];
    // Below a value that is not an open container.
    if (finished === undefined) return false;
    if (key !== fields.path[depth])
      return finished < 0 ? hasOwnKey(container, key) : isFinishedIndex(key, finished);
    if (++depth === path.length) return false;
    container = hasOwnKey(container, key) ? container[key] : undefined;
  }
  return false;
};
