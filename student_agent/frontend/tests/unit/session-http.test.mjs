import test from "node:test";
import assert from "node:assert/strict";
import { requestSession } from "../../src/integration/session-http.mjs";

test("transport forwards cancellation and preserves durable failure receipts", async t => {
  const abort = new AbortController(); let request;
  const receipt = { commandId: "c", status: "failed", failure: { detail: "模型暂不可用", code: "MODEL_UNAVAILABLE" } };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    request = { url, options };
    return { ok: false, status: 503, json: async () => receipt };
  });
  await assert.rejects(requestSession("/session/s/commands", "POST", { text: "原话" }, { signal: abort.signal }),
    error => error.status === 503 && error.commandResult === receipt);
  assert.equal(request.url, "/api/session/s/commands");
  assert.equal(request.options.signal, abort.signal);
  assert.deepEqual(JSON.parse(request.options.body), { text: "原话" });
});

test("stream network errors are not retried on the non-stream endpoint", async t => {
  const urls = [];
  t.mock.method(globalThis, "fetch", async url => {
    urls.push(url);
    throw new TypeError("Failed to fetch");
  });
  await assert.rejects(requestSession("/session/s/commands/stream", "POST", { commandId: "c" }),
    error => error.code === "STREAM_INTERRUPTED" && error.cause.message === "Failed to fetch");
  assert.deepEqual(urls, ["/api/session/s/commands/stream"]);
});

test("stream 404 responses fall back to the non-stream endpoint", async t => {
  const urls = [];
  t.mock.method(globalThis, "fetch", async url => {
    urls.push(url);
    if (urls.length === 1) return { ok: false, status: 404, json: async () => ({ detail: "Not Found" }) };
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });
  assert.deepEqual(await requestSession("/session/s/commands/stream", "POST", { commandId: "c" }), { ok: true });
  assert.deepEqual(urls, ["/api/session/s/commands/stream", "/api/session/s/commands"]);
});
