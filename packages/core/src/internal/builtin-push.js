// This copy of the package's own `StructuredStreamPool.prototype.push`,
// recorded by `index.js` as soon as the class is defined, before any caller can
// replace it. Built-in integrations compare a pool's `push` to it to find the
// unmodified one. It lives in a module with no imports because the
// integrations and `index.js` import each other, and the integrations load
// first, before the class exists.
let builtinPush;

export const recordBuiltinPush = (push) => {
  builtinPush = push;
};

// This package's own pool push returns these keys in this order, so its update
// is built without a spread. Any other push, such as another copy of the
// package's, a subclass override, the caller's own, or a wrapper installed on
// the pool or on `StructuredStreamPool.prototype`, keeps the spread and
// whatever keys it returns.
export const typedUpdate = (pool, result) =>
  pool.push === builtinPush
    ? {
        type: "update",
        id: result.id,
        bytesSeen: result.bytesSeen,
        depth: result.depth,
        complete: result.complete,
        inString: result.inString,
        changes: result.changes,
        partialValue: result.partialValue,
      }
    : { type: "update", ...result };
