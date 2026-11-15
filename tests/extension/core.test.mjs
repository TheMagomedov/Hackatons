import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {
  normalizeStudioUrl, normalizeBotUrl, sourceUrl, materialPayload, generationBrief,
  pairingValue, sessionValue, ActionJournal, ActionLock
} from "../../browser-extension/lib/core.mjs";

test("studio URLs grant one explicit host and preserve exact request origin/port", () => {
  const url = normalizeStudioUrl("https://studio.example:8443/mini/#studio");
  assert.equal(url.baseUrl, "https://studio.example:8443/mini");
  assert.equal(url.origin, "https://studio.example:8443");
  assert.equal(url.permission, "https://studio.example/*");
  assert.equal(normalizeStudioUrl("https://studio.example").baseUrl, "https://studio.example/mini");
});

test("HTTP is only available after explicit local-development choice", () => {
  for (const address of ["http://studio.example/mini/", "http://localhost.evil.test/mini/",
    "http://192.168.1.15/mini/", "http://127.0.0.1:8766/mini/"]) {
    assert.throws(() => normalizeStudioUrl(address));
  }
  assert.equal(normalizeStudioUrl("http://127.0.0.1:8766/mini/", true).permission, "http://127.0.0.1/*");
  assert.equal(normalizeStudioUrl("http://localhost:8766/", true).baseUrl, "http://localhost:8766/mini");
  assert.throws(() => normalizeStudioUrl("http://192.168.1.15/", true));
  assert.throws(() => normalizeStudioUrl("http://localhost.evil.test/", true));
});

test("credentials, token queries and unrelated paths are not accepted as studio addresses", () => {
  for (const address of ["https://name:secret@example.com/", "https://example.com/?token=secret",
    "https://example.com/admin/", "file:///mini/", "javascript:alert(1)", "not a URL"]) {
    assert.throws(() => normalizeStudioUrl(address));
  }
});

test("optional bot link cannot forward credentials, start payloads or another host", () => {
  assert.equal(normalizeBotUrl("https://t.me/studio_bot/"), "https://t.me/studio_bot");
  assert.equal(normalizeBotUrl(""), "");
  for (const url of ["http://t.me/studio_bot", "https://t.me/studio_bot?start=secret",
    "https://t.me/studio_bot#token", "https://t.me.evil.test/studio_bot",
    "https://user:password@t.me/studio_bot", "https://t.me/+invite", "https://t.me/studio_bot/path"]) {
    assert.throws(() => normalizeBotUrl(url));
  }
});

test("captured URL removes query and fragment, never accepts browser pages or credentials", () => {
  assert.deepEqual(sourceUrl("https://example.org/article?token=private#auth"), {
    url: "https://example.org/article", stripped: true
  });
  for (const url of ["chrome://settings", "about:blank", "file:///C:/private.html",
    "https://user:password@example.org/article"]) assert.throws(() => sourceUrl(url));
});

test("material capture sends only reviewed bounded fields", () => {
  const base = {
    title: "  Новый материал  ", url: "https://example.org/page?session=secret",
    text: "  Стекло для перегородок  ", purpose: "competitor", capturedAt: "2026-11-15T01:00:00+03:00",
    password: "not-to-send", cookies: "not-to-send", company_id: "not-to-send"
  };
  const result = materialPayload(base);
  assert.deepEqual(Object.keys(result).sort(), ["captured_at", "purpose", "text", "title", "url"]);
  assert.equal(result.text, "Стекло для перегородок");
  assert.equal(result.url, "https://example.org/page");
  assert.equal(result.captured_at, "2026-11-14T22:00:00.000Z");
  assert.throws(() => materialPayload({...base, text: ""}));
  assert.throws(() => materialPayload({...base, text: "x".repeat(16001)}));
  assert.throws(() => materialPayload({...base, purpose: "trusted"}));
  assert.throws(() => generationBrief("x".repeat(2001)));
});

test("pairing expiration is capped, and session requires all restricted scopes", () => {
  const now = Date.parse("2026-11-15T00:00:00Z");
  const pairing = pairingValue({
    pairing_id: "pairing-1", code: "ABCD-1234", poll_secret: "s".repeat(48),
    expires_at: "2027-11-15T00:00:00Z", poll_after: 0.001
  }, now);
  assert.equal(Date.parse(pairing.expiresAt), now + 10 * 60000);
  assert.equal(pairing.interval, 3000);
  const accepted = {
    access_token: "t".repeat(64), expires_at: "2026-11-16T00:00:00Z",
    company: {id: "company-1", name: "САЛАВАТСТЕКЛО"}, scopes: ["read", "capture", "prepare"]
  };
  assert.equal(sessionValue(accepted, now).company.id, "company-1");
  assert.throws(() => sessionValue({...accepted, scopes: ["read", "admin"]}, now));
  assert.throws(() => sessionValue({...accepted, expires_at: "2026-11-14T00:00:00Z"}, now));
  assert.throws(() => pairingValue({...pairing, poll_secret: "short"}, now));
});

test("unchanged mutation retry survives reopening while company/session changes get a new ID", async () => {
  const journal = new ActionJournal();
  const payload = {title: "Материал", text: "A"};
  const first = await journal.reserve("material", "studio|session-a", payload);
  await journal.reserve("prepare", "studio|session-a", {material_id: "m1", brief: "Пост"});
  const restored = new ActionJournal(journal.snapshot());
  assert.equal((await restored.reserve("material", "studio|session-a", payload)).requestId, first.requestId);
  assert.notEqual((await restored.reserve("material", "studio|session-b", payload)).requestId, first.requestId);
  assert.notEqual((await restored.reserve("material", "studio|session-a", {...payload, text: "B"})).requestId, first.requestId);
  assert.equal(JSON.stringify(restored.snapshot()).includes("Материал"), false);
});

test("parallel button presses cannot start a second mutation and failure releases the lock", async () => {
  const lock = new ActionLock();
  let release;
  const first = lock.run(() => new Promise(resolve => { release = resolve; }));
  assert.equal(lock.busy, true);
  await assert.rejects(lock.run(async () => "duplicate"), error => error.code === "busy");
  release("done");
  assert.equal(await first, "done");
  await assert.rejects(lock.run(async () => { throw new Error("failure"); }));
  assert.equal(await lock.run(async () => "next"), "next");
});

test("manifest has no permanent website access, content scripts or external messaging", async () => {
  const manifest = JSON.parse(await readFile(new URL("../../browser-extension/manifest.json", import.meta.url), "utf8"));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.content_scripts, undefined);
  assert.equal(manifest.externally_connectable, undefined);
  assert.deepEqual(new Set(manifest.permissions), new Set(["activeTab", "scripting", "sidePanel", "storage", "contextMenus"]));
  assert.equal(manifest.optional_host_permissions.includes("<all_urls>"), false);
  assert.equal(manifest.content_security_policy.extension_pages.includes("'unsafe-inline'"), false);
  assert.equal(manifest.content_security_policy.extension_pages.includes("'unsafe-eval'"), false);
});
