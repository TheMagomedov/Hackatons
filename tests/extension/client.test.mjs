import test from "node:test";
import assert from "node:assert/strict";
import {StudioClient} from "../../browser-extension/lib/client.mjs";
import {normalizeStudioUrl} from "../../browser-extension/lib/core.mjs";

const settings = normalizeStudioUrl("https://studio.example/mini/");
const jsonResponse = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: {"Content-Type": "application/json"}
});

test("device token goes only to exact approved endpoint in an Authorization header", async () => {
  const calls = [];
  const client = new StudioClient({
    fetchImpl: async (url, options) => { calls.push({url, options}); return jsonResponse({ok: true}); },
    hasPermission: async permission => permission === "https://studio.example/*"
  });
  client.configure(settings, "private-device-token");
  await client.request("/materials", {body: {text: "selected", request_id: "id-1"}});
  const call = calls[0];
  assert.equal(call.url, "https://studio.example/mini/extension/v1/materials");
  assert.equal(call.options.headers.Authorization, "Bearer private-device-token");
  assert.equal(call.options.credentials, "omit");
  assert.equal(call.options.redirect, "error");
  assert.equal(call.options.referrerPolicy, "no-referrer");
  assert.equal(call.options.body.includes("private-device-token"), false);
  await client.request("/pairings", {body: {device_name: "Browser"}, anonymous: true});
  assert.equal(calls[1].options.headers.Authorization, undefined);
  for (const endpoint of ["https://evil.example/steal", "//evil.example", "/../api/admin", "/materials?token=secret"]) {
    await assert.rejects(client.request(endpoint));
  }
  assert.equal(calls.length, 2);
});

test("revoked host permission prevents network requests", async () => {
  let called = false;
  const client = new StudioClient({
    fetchImpl: async () => { called = true; return jsonResponse({}); },
    hasPermission: async () => false
  });
  client.configure(settings, "token");
  await assert.rejects(client.request("/me"), error => error.code === "permission_missing");
  assert.equal(called, false);
});

test("old authenticated responses are discarded after disconnect or company reconnection", async () => {
  let release, started;
  const beginning = new Promise(resolve => { started = resolve; });
  const client = new StudioClient({
    fetchImpl: async () => { started(); return await new Promise(resolve => { release = resolve; }); }
  });
  client.configure(settings, "old-token");
  const pending = client.request("/me");
  await beginning;
  client.configure(normalizeStudioUrl("https://other.example"), "new-token");
  release(jsonResponse({company: {id: "old-company"}}));
  await assert.rejects(pending, error => error.code === "stale");
});

test("an in-flight permission check cannot send a stale token after reconnect", async () => {
  let grant, started, requests = 0;
  const beginning = new Promise(resolve => { started = resolve; });
  const client = new StudioClient({
    hasPermission: async () => { started(); return await new Promise(resolve => { grant = resolve; }); },
    fetchImpl: async () => { requests += 1; return jsonResponse({}); }
  });
  client.configure(settings, "old-token");
  const pending = client.request("/me");
  await beginning;
  client.configure(settings, "new-token");
  grant(true);
  await assert.rejects(pending, error => error.code === "stale");
  assert.equal(requests, 0);
});

test("bounded timeout gives a safe message and never returns raw transport details", async () => {
  const client = new StudioClient({
    timeoutMs: 15,
    fetchImpl: async (_url, options) => await new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(new Error("raw-secret")));
    })
  });
  client.configure(settings, "token");
  await assert.rejects(client.request("/me"), error => error.code === "timeout" && !error.message.includes("raw-secret"));
});

test("session errors retain status for reconnect handling; invalid bodies never become UI content", async () => {
  const client = new StudioClient({fetchImpl: async () => jsonResponse({error: "Доступ отозван", code: "forbidden"}, 403)});
  client.configure(settings, "token");
  await assert.rejects(client.request("/me"), error => error.status === 403 && error.code === "forbidden");
  client.fetchImpl = async () => new Response("<html>RAW_PRIVATE_ERROR</html>", {status: 502});
  await assert.rejects(client.request("/me"), error => error.code === "invalid_response" && !error.message.includes("RAW_PRIVATE"));
  client.fetchImpl = async () => new Response("x".repeat(512001));
  await assert.rejects(client.request("/me"), error => error.code === "invalid_response");
});
