// V8 builds `current + delta` as a rope node that points at both strings, so a
// string streamed in small deltas keeps a node and a delta string for every
// append: about 15 bytes per character for 4-character deltas, against 1 for a
// flat string. Every COMPACTED_DELTAS appends to one string, its recent deltas
// are joined into one flat block. The string then keeps one node per block plus
// fewer than COMPACTED_DELTAS recent deltas. Each character is copied into a
// block once, so the cost stays linear; flattening the whole string every N
// appends would copy it again each time.
export const COMPACTED_DELTAS = 1024;

// The string Streamfold appended to last, as `base` plus the `deltas` after it.
export const createStringAppends = () => ({
  value: undefined,
  base: "",
  deltas: [],
});

// Returns `current + delta`. A run continues only while `current` is the
// string it returned last. Strings compare by content, so `base` plus `deltas`
// always spells `current` when it does, and either return has the same
// content. Any other string starts a new run. A value that is not a string
// can't be compacted and is converted as the template literal always did.
export const appendString = (appends, current, delta) => {
  if (typeof current !== "string") return `${current}${delta}`;
  if (current === appends.value) {
    appends.deltas.push(delta);
    if (appends.deltas.length >= COMPACTED_DELTAS) {
      appends.base += appends.deltas.join("");
      appends.deltas = [];
      return (appends.value = appends.base);
    }
  } else {
    appends.base = current;
    appends.deltas = [delta];
  }
  return (appends.value = current + delta);
};
