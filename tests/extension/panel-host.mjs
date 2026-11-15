import {readFile} from "node:fs/promises";
import {ActionJournal} from "../../browser-extension/lib/core.mjs";

class Element {
  constructor(id = "") {
    this.id = id; this.value = ""; this.textContent = ""; this.hidden = false;
    this.disabled = false; this.checked = false; this.className = ""; this.events = new Map();
  }
  addEventListener(name, handler) {
    if (!this.events.has(name)) this.events.set(name, []);
    this.events.get(name).push(handler);
  }
  fire(name) { for (const handler of this.events.get(name) || []) handler({preventDefault() {}}); }
  replaceChildren(...children) { this.children = children; }
  scrollIntoView() {}
  select() {}
}

export const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: {"Content-Type": "application/json"}
});

export function authFixture(company = "company-a", token = "a".repeat(64)) {
  return {
    token, company: {id: company, name: "Компания " + company},
    scopes: ["read", "capture", "prepare"],
    expiresAt: new Date(Date.now() + 3600000).toISOString(), localId: "session-" + company
  };
}

export const settingsFixture = {
  baseUrl: "https://studio.example/mini", origin: "https://studio.example",
  permission: "https://studio.example/*", allowLocalHttp: false,
  botUrl: "https://t.me/studio_bot", deviceName: "Test browser"
};

let hostSequence = 0;
export async function panelHost({stored = {}, sessionValues = {}, route, grantPermission = true} = {}) {
  const html = await readFile(new URL("../../browser-extension/sidepanel.html", import.meta.url), "utf8");
  const elements = new Map([...html.matchAll(/\bid="([^"]+)"/gu)].map(match => [match[1], new Element(match[1])]));
  const radios = ["own", "idea", "competitor"].map(value => {
    const element = new Element(); element.value = value; element.checked = value === "idea"; return element;
  });
  const documentEvents = new Map(), windowEvents = new Map(), storageListeners = [], permissionListeners = [];
  const local = structuredClone(stored), session = structuredClone(sessionValues);
  const calls = [], permissionRequests = [], permissionRemovals = [];
  const permissions = new Set(stored.studioSettings ? [stored.studioSettings.permission] : []);
  const original = {};
  for (const key of ["document", "window", "chrome", "fetch"]) original[key] = globalThis[key];
  const storageArea = (name, values) => ({
    setAccessLevel: async () => {},
    get: async keys => {
      const selected = typeof keys === "string" ? [keys] : keys;
      return Object.fromEntries(selected.filter(key => key in values).map(key => [key, structuredClone(values[key])]));
    },
    set: async changes => {
      const update = {};
      for (const [key, value] of Object.entries(changes)) {
        update[key] = {oldValue: structuredClone(values[key]), newValue: structuredClone(value)};
        values[key] = structuredClone(value);
      }
      queueMicrotask(() => { for (const handler of storageListeners) handler(update, name); });
    },
    remove: async keys => {
      const update = {};
      for (const key of typeof keys === "string" ? [keys] : keys) {
        update[key] = {oldValue: structuredClone(values[key])};
        delete values[key];
      }
      queueMicrotask(() => { for (const handler of storageListeners) handler(update, name); });
    }
  });
  globalThis.document = {
    hidden: false,
    getElementById: id => {
      if (!elements.has(id)) throw new Error("Missing HTML element " + id);
      return elements.get(id);
    },
    querySelectorAll: query => query === "input[name=purpose]" ? radios : [],
    querySelector: query => query === "input[name=purpose]:checked" ? radios.find(item => item.checked) : null,
    createElement: () => new Element(), createTextNode: text => ({textContent: text}),
    addEventListener: (event, handler) => documentEvents.set(event, handler)
  };
  globalThis.window = {addEventListener: (event, handler) => windowEvents.set(event, handler)};
  globalThis.chrome = {
    storage: {local: storageArea("local", local), session: storageArea("session", session),
      onChanged: {addListener: handler => storageListeners.push(handler)}},
    permissions: {
      contains: async request => request.origins.every(item => permissions.has(item)),
      request: async request => {
        permissionRequests.push(request);
        if (!grantPermission) return false;
        request.origins.forEach(item => permissions.add(item));
        return true;
      },
      remove: async request => {
        permissionRemovals.push(request);
        request.origins.forEach(item => permissions.delete(item));
        for (const handler of permissionListeners) handler(request);
        return true;
      },
      onRemoved: {addListener: handler => permissionListeners.push(handler)}
    },
    runtime: {
      sendMessage: async message => {
        if (message.type === "studio-reserve-action") {
          const journal = new ActionJournal(session.studioJournal);
          const reserved = await journal.reserve(message.action, message.context, message.payload);
          session.studioJournal = journal.snapshot();
          return {ok: true, requestId: reserved.requestId};
        }
        return {ok: false, error: "No fixture capture"};
      }
    },
    tabs: {create: async info => { calls.push({tab: info.url}); }}
  };
  globalThis.fetch = async (url, options) => {
    const call = {path: new URL(url).pathname.replace("/mini/extension/v1", ""), origin: new URL(url).origin,
      method: options.method, body: options.body ? JSON.parse(options.body) : null,
      token: options.headers.Authorization, options};
    calls.push(call);
    if (route) {
      const custom = await route(call);
      if (custom) return custom;
    }
    if (call.path === "/me") {
      const auth = local.studioAuth;
      return json({company: auth.company, scopes: auth.scopes, expires_at: auth.expiresAt});
    }
    if (call.path === "/materials") return json({id: "material-1"});
    if (call.path === "/prepare") return json({job: {id: "job-1", status: "pending"}});
    if (call.path === "/campaigns") return json({id: "campaign-1", job_id: "job-2", status: "pending"});
    if (call.path === "/disconnect") return json({revoked: true});
    throw new Error("Unexpected fixture request " + call.path);
  };
  await import("../../browser-extension/sidepanel.mjs?panel-test-" + (++hostSequence));
  const host = {
    elements, local, session, calls, permissionRequests, permissionRemovals, permissions,
    el: id => elements.get(id),
    input: (id, value) => { elements.get(id).value = value; elements.get(id).fire("input"); },
    click: id => elements.get(id).fire("click"),
    submit: () => elements.get("connect-form").fire("submit"),
    setCredentials: async changes => globalThis.chrome.storage.local.set(changes),
    async settle(predicate, message = "condition") {
      for (let index = 0; index < 200; index += 1) {
        if (predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 2));
      }
      throw new Error("Timed out waiting for " + message);
    },
    close() {
      windowEvents.get("pagehide")?.();
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
      }
    }
  };
  return host;
}
