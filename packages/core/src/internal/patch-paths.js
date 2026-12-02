// A change gets its own copy of a path up to this many segments deep. A deeper
// path is shared instead: the change keeps the last node of a chain whose
// prefix nodes every change below it reuses, and builds its array the first
// time `path` is read. Copying every path made one push's memory grow with its
// values times their depth, so a 0.19 MiB push nested 128 deep held 226 MiB.
const COPIED_PATH_DEPTH = 8;

class PathNode {
  constructor(parent, key) {
    this.parent = parent;
    this.key = key;
  }
}

const SHARED_PATH = Symbol("streamfold.sharedPath");

const buildPath = (node) => {
  const path = [];
  for (let current = node; current !== undefined; current = current.parent) {
    path.push(current.key);
  }
  return path.reverse();
};

// `path` stays an own, enumerable property, so property reads, spreads,
// JSON.stringify, structuredClone, and deep equality see the same array as a
// copied path. The first read keeps the built array, so later reads return the
// same array and see the caller's mutations. A change frozen before its first
// read cannot keep it, and builds an equal array on every read instead.
const sharedPathProperty = {
  configurable: true,
  enumerable: true,
  get() {
    const path = this[SHARED_PATH];
    if (!(path instanceof PathNode)) return path;
    const built = buildPath(path);
    Reflect.set(this, SHARED_PATH, built);
    return built;
  },
  set(value) {
    this[SHARED_PATH] = value;
  },
};

// Returns a path for a new change: a copy of the parser's current path, or a
// node shared with every other change under the same prefix. `nodes[i]` ends
// the chain for `path[0..i]`; readers truncate it when they pop `path`.
export const changePath = (path, nodes) => {
  if (path.length <= COPIED_PATH_DEPTH) return path.slice();
  for (let index = nodes.length; index < path.length; index++) {
    nodes.push(new PathNode(nodes[index - 1], path[index]));
  }
  return nodes[path.length - 1];
};

const withSharedPath = (change, node) => {
  Object.defineProperty(change, SHARED_PATH, { value: node, writable: true });
  return change;
};

// Keeps the key order of `{ op, path, value }`.
export const createChange = (op, path, value) => {
  if (!(path instanceof PathNode)) return { op, path, value };
  const change = { op };
  Object.defineProperty(change, "path", sharedPathProperty);
  change.value = value;
  return withSharedPath(change, path);
};

// A `complete` or `invalidate` change has no `value` key.
export const createMarker = (op, path) => {
  if (!(path instanceof PathNode)) return { op, path };
  const change = { op };
  Object.defineProperty(change, "path", sharedPathProperty);
  return withSharedPath(change, path);
};

// Reads a change's path without keeping the built array on the change, so
// Streamfold's own pass over every change of a push stays bounded by depth.
export const pathOf = (change) => {
  const path = change[SHARED_PATH];
  return path instanceof PathNode ? buildPath(path) : change.path;
};
