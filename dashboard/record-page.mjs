import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, renameSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const artifacts = new URL("../artifacts/", import.meta.url);

/**
 * Starts the dashboard server on `PORT` (4317 by default) and resolves with the
 * URL it prints. Rejects if the server exits first, for example because the
 * port is taken.
 */
export function startDashboard() {
  const server = spawn(process.execPath, ["dashboard/server.mjs"], {
    cwd: root,
    stdio: ["ignore", "pipe", "inherit"],
  });
  return new Promise((resolve, reject) => {
    let output = "";
    server.stdout.setEncoding("utf8").on("data", (chunk) => {
      output += chunk;
      const url = /http:\/\/127\.0\.0\.1:\d+/.exec(output)?.[0];
      if (url !== undefined) resolve({ server, url });
    });
    server.on("error", reject);
    server.on("exit", (code, signal) => {
      reject(new Error(`The dashboard server exited (${signal ?? `code ${code}`}) before it was listening; check that PORT ${process.env.PORT ?? 4317} is free.`));
    });
  });
}

/**
 * Records `dashboard/<page>?autorun=1` until its verdict shows, then writes a
 * full-page screenshot and a video to `artifacts/`. The server is stopped on
 * every exit path, including a missing browser or a timeout.
 */
export async function recordPage(page, { screenshot, video }) {
  mkdirSync(artifacts, { recursive: true });
  const { server, url } = await startDashboard();
  try {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext({
        viewport: { width: 1440, height: 1000 },
        recordVideo: {
          // fileURLToPath decodes the URL, so a checkout path with spaces works.
          dir: fileURLToPath(artifacts),
          size: { width: 1440, height: 1000 },
        },
      });
      const tab = await context.newPage();
      await tab.goto(`${url}/dashboard/${page}?autorun=1`, { waitUntil: "networkidle" });
      await tab.waitForSelector("#verdict.visible", { timeout: 30_000 });
      await tab.waitForTimeout(2_000);
      await tab.screenshot({ path: fileURLToPath(new URL(screenshot, artifacts)), fullPage: true });
      const recording = tab.video();
      await context.close();
      renameSync(await recording.path(), new URL(video, artifacts));
    } finally {
      await browser.close();
    }
  } finally {
    if (server.exitCode === null && server.signalCode === null) {
      const exited = once(server, "exit");
      server.kill();
      await exited;
    }
  }
  console.log(`Wrote artifacts/${video}`);
}
