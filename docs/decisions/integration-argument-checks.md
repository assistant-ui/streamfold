# Check built-in integration arguments at creation

Built-in integration factories take `(pool, options)`. Passing options or
limits where the pool goes, as in `anthropic({ maxBytes: 1024 })`, was
accepted. The first tool event or `finish()` then failed with an uncoded
`TypeError: pool.activeIds is not iterable`, which says nothing about the
mistake. A non-object `options` or a non-function `onDiagnostic` was ignored.
`mistralConversations` alone checked its arguments.

Check the arguments in `createIntegration`, which every built-in factory calls
when it is created, and remove the Mistral-only check. A pool is recognized by
its `start`, `push`, `finish`, `abort`, and `has` methods, as Mistral did, so
pools from another copy of the package still work. Report every problem in one
`INVALID_OPTIONS` `TypeError`, as option validation does elsewhere, and name the
corrected call. Other option keys stay ignored, as documented for pool and
scanner options.

Verify each exported factory rejects misplaced options, non-object options, and
a non-function `onDiagnostic` at the call, that `undefined` arguments and
foreign pools still work, and that the managed reader fails before reading an
event. Run the package suite and the packed exports.
