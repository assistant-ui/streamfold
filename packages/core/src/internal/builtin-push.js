// This copy of the package's own `StructuredStreamPool.prototype.push`,
// recorded by `index.js` as soon as the class is defined, before any caller can
// replace it. Built-in integrations compare a pool's `push` to it to find the
// unmodified one. It lives in a module with no imports because the
// integrations and `index.js` import each other, and the integrations load
// first, before the class exists.
export let builtinPush;

export const recordBuiltinPush = (push) => {
  builtinPush = push;
};
