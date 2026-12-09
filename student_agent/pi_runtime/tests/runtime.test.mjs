import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test } from "node:test";

const token = "local-test-token";

async function runtime(t, env = {}, args = ["dist/server.js"]) {
  const child = spawn(process.execPath, args, {
    env: { ...process.env, PI_RUNTIME_HOST: "127.0.0.1", PI_RUNTIME_PORT: "0",
      PI_RUNTIME_TOKEN: token, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  t.after(async () => {
    child.kill();
    await exited;
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (part) => { stderr += part; });
  const stdout = createInterface({ input: child.stdout });
  const line = await Promise.race([
    once(stdout, "line").then(([line]) => line),
    exited.then(() => assert.fail(`runtime exited before handshake: ${stderr}`)),
  ]);
  const ready = JSON.parse(line);
  return {
    ready,
    url: `http://${ready.host}:${ready.port}`,
    request(path, options = {}) {
      return fetch(`http://${ready.host}:${ready.port}${path}`, {
        ...options, headers: { "X-Pi-Runtime-Token": token, ...options.headers },
      });
    },
  };
}

test("first stdout line announces the bound dynamic port and health is ready", async (t) => {
  const app = await runtime(t);
  assert.deepEqual(app.ready, { event: "pi_runtime_ready", host: "127.0.0.1", port: app.ready.port });
  assert.ok(Number.isInteger(app.ready.port) && app.ready.port > 0);
  const response = await app.request("/health");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
});
