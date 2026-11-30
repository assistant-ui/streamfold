import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const serverPath = fileURLToPath(new URL("./server.mjs", import.meta.url));

async function startDashboard(t, script = serverPath) {
  const child = spawn(process.execPath, [script], {
    env: { ...process.env, PORT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, "exit");
    }
  });
  let stdout = "";
  child.stdout.setEncoding("utf8");
  const port = await new Promise((resolve, reject) => {
    child.on("exit", (code) => reject(new Error(`dashboard exited with ${code} before listening:\n${stderr}`)));
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      const match = /http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout);
      if (match) resolve(Number(match[1]));
    });
  });
  return { child, port, stderr: () => stderr };
}

function request(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    httpRequest({ host: "127.0.0.1", port, path, headers, agent: false }, (response) => {
      let body = "";
      response.setEncoding("utf8").on("data", (chunk) => (body += chunk));
      response.on("end", () =>
        resolve({ status: response.statusCode, type: response.headers["content-type"], body }),
      );
    })
      .on("error", reject)
      .end();
  });
}

// Node's client always sends Host, so a request without one is written by hand.
function rawStatus(port, head) {
  return new Promise((resolve, reject) => {
    let data = "";
    const socket = connect(port, "127.0.0.1", () => socket.write(head));
    socket
      .setEncoding("latin1")
      .on("data", (chunk) => (data += chunk))
      .on("end", () => resolve(Number(/^HTTP\/1\.[01] (\d{3})/.exec(data)?.[1])))
      .on("error", reject);
  });
}

const secret = "fixture-not-a-real-secret";
const fixtureFiles = {
  "dashboard/index.html": "<!doctype html><title>Fixture dashboard</title>",
  "dashboard/product-worker.js": 'import "../packages/core/src/index.js";',
  "dashboard/record.mjs": `// ${secret}`,
  "artifacts/benchmark-results.json": '{"results":[]}',
  "packages/core/src/index.js": "export {};",
  "packages/core/src/index.test.js": `// ${secret}`,
  "packages/core/package.json": `{"name":"${secret}"}`,
  "package.json": `{"name":"${secret}"}`,
  ".env": `TOKEN=${secret}`,
  ".git/config": `[core]\n\tfixture = ${secret}`,
};

// Builds a fake checkout around a copy of the real server, so the root it
// resolves from its own URL is the fixture directory.
function fixtureCheckout(t, prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = { ...fixtureFiles, "dashboard/server.mjs": readFileSync(serverPath, "utf8") };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

test("dashboard answers directory requests with 404 and keeps serving", async (t) => {
  const { child, port, stderr } = await startDashboard(t);

  for (const path of ["/dashboard/", "/dashboard", "/packages"]) {
    assert.equal((await request(port, path)).status, 404, `${path}\n${stderr()}`);
  }
  assert.equal((await request(port, "/dashboard/missing.html")).status, 404);
  assert.equal((await request(port, "/../../../../etc/hosts")).status, 404);
  assert.equal(await rawStatus(port, `GET http://[ HTTP/1.0\r\nHost: 127.0.0.1:${port}\r\n\r\n`), 404);
  assert.equal((await request(port, "/")).status, 200);
  assert.equal(child.exitCode, null, stderr());
});

for (const [label, prefix] of [
  ["a plain path", "streamfold-dashboard-"],
  ["a path with a space", "streamfold dashboard "],
]) {
  test(`dashboard in ${label} serves its pages and results and nothing else`, async (t) => {
    const root = fixtureCheckout(t, prefix);
    const { child, port, stderr } = await startDashboard(t, join(root, "dashboard/server.mjs"));

    const index = await request(port, "/");
    assert.equal(index.status, 200, stderr());
    assert.equal(index.body, fixtureFiles["dashboard/index.html"]);
    const results = await request(port, "/results");
    assert.equal(results.status, 200);
    assert.match(results.type, /^application\/json/);
    assert.deepEqual(JSON.parse(results.body), { results: [] });
    for (const path of [
      "/?demo=1",
      "/dashboard/index.html",
      "/dashboard/product-worker.js",
      "/packages/core/src/index.js",
    ]) {
      assert.equal((await request(port, path)).status, 200, path);
    }

    for (const path of [
      "/.env",
      "/.git/config",
      "/package.json",
      "/packages/core/package.json",
      "/packages/core/src/index.test.js",
      "/dashboard/record.mjs",
      "/dashboard/server.mjs",
      "/dashboard/../.env",
      "/dashboard/%2e%2e/.env",
      "/dashboard/%2E%2E/.git/config",
      "/dashboard/..%2f.env",
      "/dashboard/%2e%2e%2f.env",
      "/dashboard/..%5c.env",
      "/dashboard/%252e%252e/.env",
      "/%2eenv",
      "/%2e%67it/config",
      "/packages/core/src/../../../.env",
      "/packages/core/src/%2e%2e/%2e%2e/%2e%2e/package.json",
    ]) {
      const response = await request(port, path);
      assert.equal(response.status, 404, path);
      assert.doesNotMatch(response.body, new RegExp(secret), path);
    }
    assert.equal(child.exitCode, null, stderr());
  });
}

test("dashboard rejects requests whose Host is not 127.0.0.1 or localhost on its port", async (t) => {
  const { port } = await startDashboard(t);

  assert.equal((await request(port, "/")).status, 200);
  assert.equal((await request(port, "/", { host: `localhost:${port}` })).status, 200);
  for (const host of [
    `rebound.example:${port}`,
    `127.0.0.1.rebound.example:${port}`,
    `localhost:${port}.rebound.example`,
    `127.0.0.1:${port + 1}`,
    `[::1]:${port}`,
    "127.0.0.1",
    "localhost",
  ]) {
    const response = await request(port, "/", { host });
    assert.equal(response.status, 403, host);
  }
  assert.equal((await request(port, "/results", { host: `rebound.example:${port}` })).status, 403);
  assert.equal(await rawStatus(port, "GET / HTTP/1.0\r\n\r\n"), 403);
});

test("dashboard serves every module its benchmark worker imports", async (t) => {
  const { port } = await startDashboard(t);

  for (const page of ["/dashboard/product.html", "/dashboard/chat.html"]) {
    assert.equal((await request(port, page)).status, 200, page);
  }
  const seen = new Set();
  const pending = ["/dashboard/product-worker.js"];
  while (pending.length > 0) {
    const path = pending.pop();
    if (seen.has(path)) continue;
    seen.add(path);
    const response = await request(port, path);
    assert.equal(response.status, 200, path);
    assert.match(response.type, /^text\/javascript/, path);
    for (const [, specifier] of response.body.matchAll(/\b(?:from|import)\s*["'](\.{1,2}\/[^"']+)["']/g)) {
      pending.push(new URL(specifier, `http://dashboard${path}`).pathname);
    }
  }
  assert.ok(seen.has("/packages/core/src/index.js"), [...seen].join("\n"));
});
