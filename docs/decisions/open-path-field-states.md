# Derive field states from the open path

Field states were a tree with a node for every finished value inside an open
container, about 90 bytes each. One unclosed array of 2 million numbers
retained 207 MiB of heap at 4 MiB of input, ten times what `JSON.parse`
retains, and a process with a 512 MiB heap aborted at about 8 MiB, inside the
default `maxBytes`. A JavaScript heap abort ends every stream in the process.

The parser finishes values in document order, so only the values on the path
it is still writing are partial. Keep that path and one number per open
container on it: the count of finished items for an array, or a marker for an
object. A query that leaves the open path at an array is complete when its
index is below the count; at an object, when `partialValue` has the key. A
`set` or `invalidate` moves the path to its value, a `complete` moves it back to
the parent, and a complete root answers every query.

Reading object keys from the value means that in live mode, a key the caller
removes from an open object reads as partial, and a key the caller adds reads as
complete. Immutable snapshots are frozen, and array items don't read the value.
Keeping a set of finished keys per open object would keep the old answers in
that case, but it grows with the object's keys; it was rejected because it
leaves wide open objects with per-key overhead.

`field-state.test.js` keeps the old tree as a reference, feeds it the raw
parser patches, and compares every path of every snapshot, plus near misses,
after each push for generated documents with duplicate keys, negative numbers,
truncated and invalid input, and several chunkings, in both snapshot modes, for
scanners and pools. `field-state-memory.test.js` compares retained heap with
`JSON.parse` for an unclosed array and object in a fresh process.
