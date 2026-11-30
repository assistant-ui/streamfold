import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";

// fileURLToPath decodes the URL, so a checkout path with spaces still resolves.
const root = fileURLToPath(new URL("..", import.meta.url));
const port = Number(process.env.PORT ?? 4317);
const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};
// Browser assets only: the dashboard's pages and worker, and the published
// core source the worker imports. Each segment is word characters or hyphens
// and a file name has one dot, so dot segments, dotfiles, percent-encoded
// paths, and `*.test.js` files never match.
const asset = /^\/(?:dashboard\/[\w-]+\.(?:html|js)|packages\/core\/src\/(?:[\w-]+\/)*[\w-]+\.js)$/;

const server = createServer((request, response) => {
  // A page that rebinds its own name to 127.0.0.1 still sends that name as
  // Host, so only the loopback names on this port are answered.
  const boundPort = server.address().port;
  const host = request.headers.host?.toLowerCase();
  if (host !== `127.0.0.1:${boundPort}` && host !== `localhost:${boundPort}`) {
    response.writeHead(403).end(`Open the dashboard at http://127.0.0.1:${boundPort}/`);
    return;
  }
  const pathname = request.url.split("?", 1)[0];
  const relative =
    pathname === "/"
      ? "dashboard/index.html"
      : pathname === "/results"
        ? "artifacts/benchmark-results.json"
        : asset.test(pathname)
          ? pathname.slice(1)
          : undefined;
  if (relative === undefined) {
    response.writeHead(404).end("Not found");
    return;
  }
  const file = join(root, relative);
  // Read before writing headers so a failed read can still choose its status.
  let body;
  try {
    body = readFileSync(file);
  } catch (error) {
    const missing = ["ENOENT", "ENOTDIR", "EISDIR"].includes(error?.code);
    response.writeHead(missing ? 404 : 500).end(missing ? "Not found" : "Read failed");
    return;
  }
  response.writeHead(200, {
    "content-type": types[extname(file)] ?? "application/octet-stream",
    "cache-control": "no-store",
  });
  response.end(body);
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Streamfold dashboard: http://127.0.0.1:${server.address().port}`);
});
