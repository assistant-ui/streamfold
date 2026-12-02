# Share deep patch paths

Every patch copied its full path, so a push that leaves the root open used
memory in proportion to its values times their depth. On Node 24, 0.19 MiB of
numbers nested 128 deep retained 226 MiB, and 1.9 MiB ran out of memory under
`--max-old-space-size=512`, well inside the default `maxBytes`. Each patch
must still expose its own `path` array, so sharing arrays between patches
would let one caller's mutation change another patch.

Copy paths up to eight segments, as before. A deeper patch holds the last node
of a segment chain whose prefix the parser reuses for every patch below it,
and an own, enumerable `path` getter builds the array on first read and returns
that array afterwards. Streamfold's own appliers and unsafe-key checks read a
temporary array instead, so they don't build and keep every path. Turning
the getter into a data property after the first read was rejected: V8 then
creates later patches in dictionary mode. Collapsing per-value patches into
container sets was rejected because it changes the documented patch sequence.

Compare retained heap for the same values at depth 1 and depth 128 in a fresh
process, and check deep patches through deep equality, `JSON.stringify`,
`structuredClone`, spreads, freezing, assignment, and in-place mutation in
both snapshot modes.
