import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { recordPage, startDashboard } from "./record-page.mjs";

const freePort = async () => {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  probe.close();
  await once(probe, "close");
  return port;
};

const isListening = (port) =>
  new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

const withPort = (t, port) => {
  const previous = process.env.PORT;
  process.env.PORT = String(port);
  t.after(() => {
    if (previous === undefined) delete process.env.PORT;
    else process.env.PORT = previous;
  });
};

test("startDashboard resolves with the URL of the port it was given", async (t) => {
  const port = await freePort();
  withPort(t, port);
  const { server, url } = await startDashboard();
  t.after(async () => {
    server.kill();
    await once(server, "exit");
  });
  assert.equal(url, `http://127.0.0.1:${port}`);
  const response = await fetch(`${url}/`);
  assert.equal(response.status, 200);
  await response.arrayBuffer();
});

test("startDashboard rejects when the server exits before listening", async (t) => {
  const blocker = createServer().listen(0, "127.0.0.1");
  await once(blocker, "listening");
  t.after(() => blocker.close());
  const { port } = blocker.address();
  withPort(t, port);
  await assert.rejects(startDashboard(), {
    message: new RegExp(`exited \\(code 1\\) before it was listening; check that PORT ${port} is free`),
  });
});

test("recordPage stops the server when the browser can't launch", async (t) => {
  const port = await freePort();
  withPort(t, port);
  const browsers = mkdtempSync(join(tmpdir(), "streamfold-no-browsers-"));
  const previous = process.env.PLAYWRIGHT_BROWSERS_PATH;
  process.env.PLAYWRIGHT_BROWSERS_PATH = browsers;
  t.after(() => {
    if (previous === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH;
    else process.env.PLAYWRIGHT_BROWSERS_PATH = previous;
    rmSync(browsers, { recursive: true, force: true });
  });
  await assert.rejects(recordPage("product.html", { screenshot: "unused.png", video: "unused.webm" }));
  assert.equal(await isListening(port), false);
});
