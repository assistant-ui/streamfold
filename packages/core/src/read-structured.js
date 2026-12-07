import { createStructuredStreamPool } from "./index.js";
import {
  collectStreamLimitIssues,
  describe,
  invalidOptions,
  isOptionsObject,
} from "./internal/options.js";
import { abortableSource, sourceIssue } from "./internal/abortable-source.js";
import { clearCompletionHistory, disposeIntegration } from "./internal/integration.js";

// Structural, so signals from another realm work; these are the members the reader uses.
const isAbortSignal = (signal) =>
  typeof signal === "object" &&
  signal !== null &&
  typeof signal.aborted === "boolean" &&
  typeof signal.throwIfAborted === "function" &&
  typeof signal.addEventListener === "function" &&
  typeof signal.removeEventListener === "function";

export async function* readStructured(events, options) {
  // Report every problem in one error before creating a session. Objects are
  // checked as sources when acquired, so their accessors are read only once.
  const issues = [];
  const type = typeof events;
  if (events === null || (type !== "object" && type !== "function" && type !== "string")) {
    issues.push(sourceIssue(events));
  }
  if (!isOptionsObject(options)) {
    issues.push({
      message: `\`readStructured\` options must be an object with an \`adapter\` or \`integration\` factory (received ${describe(options)})`,
      range: false,
    });
    throw invalidOptions(issues);
  }
  const { adapter, integration, limits, onDiagnostic, signal } = options;
  if (
    (adapter === undefined) === (integration === undefined) ||
    (adapter !== undefined && typeof adapter !== "function") ||
    (integration !== undefined && typeof integration !== "function")
  ) {
    issues.push({ message: "Choose exactly one adapter or integration factory", range: false });
  }
  collectStreamLimitIssues(issues, limits, "limits", true);
  if (onDiagnostic !== undefined && typeof onDiagnostic !== "function") {
    issues.push({
      message: `\`onDiagnostic\` must be a function or undefined (received ${describe(onDiagnostic)})`,
      range: false,
    });
  }
  if (signal !== undefined && !isAbortSignal(signal)) {
    issues.push({
      message: `\`signal\` must be an AbortSignal, such as an AbortController's \`controller.signal\`, or undefined (received ${describe(signal)})`,
      range: false,
    });
  }
  if (issues.length > 0) throw invalidOptions(issues);
  let pool;
  let stream;
  let source;
  let failed = false;
  const dispose = () => {
    disposeIntegration(stream);
    if (pool === undefined) stream?.dispose();
    else for (const id of pool.activeIds) pool.abort(id);
  };
  try {
    signal?.throwIfAborted();
    if (integration !== undefined) {
      pool = createStructuredStreamPool(limits);
      stream = integration(pool, { onDiagnostic });
    } else {
      stream = adapter(
        onDiagnostic === undefined ? limits : { ...limits, onDiagnostic },
      );
    }
    signal?.throwIfAborted();
    // Own the source even without cancellation so a rejected next()
    // still triggers upstream cleanup.
    source = abortableSource(events, signal, dispose);
    for await (const event of source) {
      signal?.throwIfAborted();
      const updates = stream.pushAll(event);
      clearCompletionHistory(stream);
      for (const update of updates) {
        signal?.throwIfAborted();
        yield update;
      }
    }
    signal?.throwIfAborted();
    if (pool === undefined) {
      const completed = stream.finish();
      // A diagnostic emitted by finish(), such as NO_TOOL_EVENTS, can abort.
      signal?.throwIfAborted();
      for (const result of completed) {
        signal?.throwIfAborted();
        yield result;
      }
    } else {
      // SDK finish() appends pending calls to its legacy completion history.
      const pending = pool.size;
      const completed = stream.finish();
      clearCompletionHistory(stream);
      signal?.throwIfAborted();
      if (pending > 0) {
        for (const result of completed.slice(-pending)) {
          signal?.throwIfAborted();
          yield { type: "complete", ...result };
        }
      }
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try { dispose(); }
    catch (error) { if (!failed) throw error; }
    finally {
      try { await source?.dispose(); }
      catch (error) { if (!failed) throw error; }
    }
  }
}
