import test from "node:test";
import assert from "node:assert/strict";

test("cross-window retries share a durable request ID, untrusted senders cannot reserve actions", async () => {
  const listeners = {};
  const values = {};
  const event = name => ({addListener: handler => { listeners[name] = handler; }});
  const session = {
    setAccessLevel: async () => {},
    get: async key => { await new Promise(resolve => setTimeout(resolve, 2)); return {[key]: structuredClone(values[key])}; },
    set: async changes => { await new Promise(resolve => setTimeout(resolve, 2)); Object.assign(values, structuredClone(changes)); }
  };
  const previous = globalThis.chrome;
  globalThis.chrome = {
    runtime: {
      id: "trusted-extension",
      getURL: path => "chrome-extension://trusted-extension/" + path,
      onInstalled: event("installed"), onStartup: event("startup"), onMessage: event("message")
    },
    storage: {local: {setAccessLevel: async () => {}}, session},
    action: {onClicked: event("action")},
    contextMenus: {onClicked: event("menu")},
    sidePanel: {open: async () => {}}
  };
  try {
    await import("../../browser-extension/service-worker.mjs?unit-security");
    const sender = {id: "trusted-extension", url: "chrome-extension://trusted-extension/sidepanel.html"};
    const message = {type: "studio-reserve-action", action: "material", context: "studio|session",
      payload: {title: "Title", text: "Reviewed content"}};
    const send = () => new Promise(resolve => {
      assert.equal(listeners.message(message, sender, resolve), true);
    });
    const [first, second] = await Promise.all([send(), send()]);
    assert.equal(first.ok, true);
    assert.equal(first.requestId, second.requestId);
    assert.equal(values.studioJournal.length, 1);
    assert.equal(JSON.stringify(values.studioJournal).includes("Reviewed content"), false);
    let replied = false;
    assert.equal(listeners.message(message, {...sender, tab: {id: 1}}, () => { replied = true; }), false);
    assert.equal(listeners.message(message, {id: "foreign", url: "https://example.org"}, () => { replied = true; }), false);
    assert.equal(replied, false);
  } finally { globalThis.chrome = previous; }
});
