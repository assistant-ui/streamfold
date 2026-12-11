import { describe, invalidOptions } from "./options.js";

export const sourceIssue = (events) => ({
  message: `\`events\` must be an async iterable, an iterable, or a ReadableStream of decoded events, such as an SDK stream or an array (received ${describe(events)})`,
  range: false,
});

export function abortableSource(events, signal, onAbort) {
  const getReader = events?.getReader;
  const reader = typeof getReader === "function" ? Reflect.apply(getReader, events, []) : undefined;
  const asyncFactory = reader === undefined ? events[Symbol.asyncIterator] : undefined;
  const synchronous = reader === undefined && asyncFactory == null;
  const factory = reader === undefined ? asyncFactory ?? events[Symbol.iterator] : undefined;
  // Checked here rather than up front so each method is still looked up once.
  if (reader === undefined && typeof factory !== "function") {
    throw invalidOptions([sourceIssue(events)]);
  }
  const iterator = reader === undefined ? Reflect.apply(factory, events, []) : undefined;
  const nextMethod = reader === undefined ? iterator.next : undefined;
  const read = async () => {
    signal?.throwIfAborted();
    let next = reader !== undefined ? reader.read() : Reflect.apply(nextMethod, iterator, []);
    if (!synchronous) next = await next;
    if (next === null || (typeof next !== "object" && typeof next !== "function")) {
      throw new TypeError("Iterator `next()` must return an object; return `{ done, value }` for each read.");
    }
    const done = Boolean(next.done);
    const result = { done, value: synchronous ? await next.value : done ? undefined : next.value };
    // Without a signal, `next()` is this function, so it settles the end here.
    if (done && signal === undefined) settle();
    return result;
  };
  const scheduled = signal === undefined ? undefined : Promise.resolve();
  const pull = signal === undefined ? read : () => scheduled.then(read);
  let closed = false;
  const settle = () => {
    closed = true;
    reader?.releaseLock();
  };
  // Managed consumption serializes reads and cleanup, so only one wait is active.
  let rejectPending;
  const waitFor = (promise) => signal === undefined ? Promise.resolve(promise) : new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    rejectPending = stop;
    const detach = () => { if (rejectPending === stop) rejectPending = undefined; };
    Promise.resolve(promise).then(
      (value) => {
        detach();
        if (signal.aborted) reject(signal.reason);
        else resolve(value);
      },
      (error) => { detach(); reject(signal.aborted ? signal.reason : error); },
    );
    if (signal.aborted) { detach(); stop(); }
  });

  const close = (reason) => {
    if (closed) return Promise.resolve();
    closed = true;
    return Promise.resolve().then(async () => {
      if (reader !== undefined) {
        try { return reader.cancel(reason); }
        finally { reader.releaseLock(); }
      } else {
        const finish = iterator.return;
        if (finish == null) return;
        let result = Reflect.apply(finish, iterator, []);
        if (!synchronous) result = await result;
        if (result === null || (typeof result !== "object" && typeof result !== "function")) {
          throw new TypeError("Iterator `return()` must return an object; return `{ done: true }` after cleanup.");
        }
        if (synchronous) {
          // Native async-from-sync cleanup reads done before unwrapping value.
          void result.done;
          await result.value;
        }
      }
    });
  };
  const abort = () => {
    try { onAbort(); } catch { /* Cancellation preserves the signal's reason. */ }
    close(signal.reason).catch(() => {});
    const stop = rejectPending;
    rejectPending = undefined;
    stop?.();
  };
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();

  return {
    [Symbol.asyncIterator]() { return this; },
    next: signal === undefined ? read : async () => {
      signal.throwIfAborted();
      const result = await waitFor(pull());
      signal.throwIfAborted();
      if (result.done) settle();
      return result;
    },
    async return() {
      const cleanup = close();
      cleanup.catch(() => {});
      if (!signal?.aborted) await waitFor(cleanup);
      return { done: true, value: undefined };
    },
    async dispose() {
      try { await this.return(); }
      finally { signal?.removeEventListener("abort", abort); }
    },
  };
}
