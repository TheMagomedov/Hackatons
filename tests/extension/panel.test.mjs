import test from "node:test";
import assert from "node:assert/strict";
import {panelHost, authFixture, settingsFixture, json} from "./panel-host.mjs";

const materialFields = host => {
  host.input("material-title", "Описание продукта");
  host.input("material-url", "https://example.org/products?session=private");
  host.input("material-text", "Фактическое описание продукции компании.");
  host.input("generation-brief", "Подготовь понятный пост для архитекторов.");
  host.input("campaign-name", "Стекло для офисов");
};
const stored = () => ({studioSettings: settingsFixture, studioAuth: authFixture()});

test("pairing approval enables real save/prepare flow and double press creates one job request", async () => {
  let materialRelease;
  const host = await panelHost({route: async call => {
    if (call.path === "/pairings") return json({
      pairing_id: "pairing-1", code: "ABCD2345", poll_secret: "s".repeat(43),
      expires_at: new Date(Date.now() + 600000).toISOString(), poll_after: 3
    });
    if (call.path === "/pairings/pairing-1/poll") {
      const auth = authFixture();
      return json({status: "approved", access_token: auth.token, company: auth.company,
        scopes: auth.scopes, expires_at: auth.expiresAt});
    }
    if (call.path === "/materials") return await new Promise(resolve => { materialRelease = resolve; });
  }});
  try {
    host.input("studio-url", settingsFixture.baseUrl);
    host.submit();
    await host.settle(() => host.el("pairing-code").value === "ABCD2345", "pairing code");
    assert.deepEqual(host.permissionRequests, [{origins: ["https://studio.example/*"]}]);
    host.click("pair-check");
    await host.settle(() => !host.el("save-button").disabled, "approved session");
    assert.equal(host.el("company-name").textContent, "Компания company-a");
    materialFields(host);
    host.click("prepare-button");
    host.click("prepare-button");
    await host.settle(() => Boolean(materialRelease), "material request");
    assert.equal(host.calls.filter(call => call.path === "/materials").length, 1);
    materialRelease(json({id: "material-1"}));
    await host.settle(() => host.session.studioResult?.jobId === "job-1", "prepared job");
    assert.equal(host.calls.filter(call => call.path === "/prepare").length, 1);
    assert.equal(host.calls.find(call => call.path === "/materials").body.url, "https://example.org/products");
    assert.equal(host.calls.find(call => call.path === "/prepare").body.material_id, "material-1");
    assert.equal(host.el("result-card").hidden, false);
  } finally { host.close(); }
});

test("reconnection while saving discards old company result and never prepares under new account", async () => {
  let release;
  const host = await panelHost({stored: stored(), route: async call => {
    if (call.path === "/materials") return await new Promise(resolve => { release = resolve; });
  }});
  try {
    await host.settle(() => !host.el("save-button").disabled);
    materialFields(host);
    host.click("prepare-button");
    await host.settle(() => Boolean(release));
    await host.setCredentials({studioAuth: authFixture("company-b", "b".repeat(64))});
    await host.settle(() => host.el("company-name").textContent === "Компания company-b");
    release(json({id: "old-company-material"}));
    await host.settle(() => !host.el("prepare-button").disabled);
    assert.equal(host.calls.filter(call => call.path === "/prepare").length, 0);
    assert.equal(host.session.studioSaved, undefined);
    assert.equal(host.session.studioResult, undefined);
  } finally { host.close(); }
});

test("uncertain save retry keeps the original request ID", async () => {
  let saves = 0;
  const host = await panelHost({stored: stored(), route: async call => {
    if (call.path === "/materials" && ++saves === 1) throw new TypeError("Network dropped after acceptance");
  }});
  try {
    await host.settle(() => !host.el("save-button").disabled);
    materialFields(host);
    host.click("save-button");
    await host.settle(() => host.el("notice").className.includes("error") && !host.el("save-button").disabled);
    host.click("save-button");
    await host.settle(() => Boolean(host.session.studioSaved));
    const requests = host.calls.filter(call => call.path === "/materials");
    assert.equal(requests.length, 2);
    assert.equal(requests[0].body.request_id, requests[1].body.request_id);
  } finally { host.close(); }
});

test("revoked device clears credentials and returns to pairing without a generation request", async () => {
  const host = await panelHost({stored: stored(), route: async call => {
    if (call.path === "/materials") return json({error: "Доступ отозван", code: "forbidden"}, 403);
  }});
  try {
    await host.settle(() => !host.el("save-button").disabled);
    materialFields(host);
    host.click("prepare-button");
    await host.settle(() => !host.local.studioAuth && !host.el("connect-view").hidden);
    assert.equal(host.calls.filter(call => call.path === "/prepare").length, 0);
    assert.equal(host.el("workspace-view").hidden, true);
  } finally { host.close(); }
});

test("late pairing approval after cancellation is ignored", async () => {
  let release;
  const host = await panelHost({route: async call => {
    if (call.path === "/pairings") return json({
      pairing_id: "pairing-1", code: "ABCD2345", poll_secret: "s".repeat(43),
      expires_at: new Date(Date.now() + 600000).toISOString()
    });
    if (call.path.endsWith("/poll")) return await new Promise(resolve => { release = resolve; });
  }});
  try {
    host.input("studio-url", settingsFixture.baseUrl);
    host.submit();
    await host.settle(() => !host.el("pairing-view").hidden);
    host.click("pair-check");
    await host.settle(() => Boolean(release));
    host.click("pair-cancel");
    await host.settle(() => host.el("pairing-view").hidden);
    const auth = authFixture();
    release(json({status: "approved", access_token: auth.token, company: auth.company,
      scopes: auth.scopes, expires_at: auth.expiresAt}));
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(host.local.studioAuth, undefined);
    assert.equal(host.el("workspace-view").hidden, true);
  } finally { host.close(); }
});

test("switching the configured host revokes only the old grant and sends anonymous pairing to the new origin", async () => {
  const host = await panelHost({stored: {studioSettings: settingsFixture}, route: async call => {
    if (call.path === "/pairings") return json({
      pairing_id: "pairing-new", code: "ABCD2345", poll_secret: "s".repeat(43),
      expires_at: new Date(Date.now() + 600000).toISOString()
    });
  }});
  try {
    await host.settle(() => host.el("studio-url").value === settingsFixture.baseUrl + "/");
    host.input("studio-url", "https://new-studio.example/mini/");
    host.submit();
    await host.settle(() => host.el("pairing-code").value === "ABCD2345");
    assert.deepEqual(host.permissionRemovals, [{origins: ["https://studio.example/*"]}]);
    assert.equal(host.permissions.has("https://studio.example/*"), false);
    assert.equal(host.permissions.has("https://new-studio.example/*"), true);
    assert.equal(host.local.studioSettings.origin, "https://new-studio.example");
    assert.equal(host.calls.length, 1);
    assert.equal(host.calls[0].origin, "https://new-studio.example");
    assert.equal(host.calls[0].token, undefined);
  } finally { host.close(); }
});

test("declining a new host grant keeps the previous setting and permission untouched", async () => {
  const host = await panelHost({stored: {studioSettings: settingsFixture}, grantPermission: false});
  try {
    await host.settle(() => host.el("studio-url").value === settingsFixture.baseUrl + "/");
    host.input("studio-url", "https://new-studio.example/mini/");
    host.submit();
    await host.settle(() => host.el("notice").className.includes("error"));
    assert.deepEqual(host.permissionRemovals, []);
    assert.equal(host.permissions.has("https://studio.example/*"), true);
    assert.equal(host.permissions.has("https://new-studio.example/*"), false);
    assert.equal(host.local.studioSettings.origin, "https://studio.example");
    assert.equal(host.calls.length, 0);
  } finally { host.close(); }
});
