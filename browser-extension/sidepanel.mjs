import {
  StudioError, ActionLock, normalizeStudioUrl, normalizeBotUrl, materialPayload,
  generationBrief, campaignName, idValue, safeMessage, pairingValue, sessionValue,
  companyValue, validExpiry, fingerprint, REQUIRED_SCOPES
} from "./lib/core.mjs";
import {StudioClient} from "./lib/client.mjs";

const $ = id => document.getElementById(id);
const client = new StudioClient({
  hasPermission: permission => chrome.permissions.contains({origins: [permission]})
});
const lock = new ActionLock();
const state = {
  settings: null, auth: null, pairing: null, captureId: "", capturedAt: "",
  saved: null, result: null, ready: false, lifecycle: 0, disconnecting: false
};
let pairTimer = 0, resultTimer = 0, expiryTimer = 0, draftTimer = 0;
let pairBusy = false, pairFailures = 0, lastPairPoll = 0, resultBusy = false, resultFailures = 0;
let destroyed = false;
let pendingCapture = null;
const dateLabel = value => new Intl.DateTimeFormat("ru-RU", {
  day: "numeric", month: "short", hour: "2-digit", minute: "2-digit"
}).format(new Date(value));

function notice(message, kind = "info") {
  $("notice").textContent = safeMessage(message);
  $("notice").className = "notice " + kind;
  $("notice").hidden = !message;
}

function context() {
  return state.settings?.baseUrl + "|" + state.auth?.localId;
}

function requireSession() {
  if (!state.auth || !state.ready || state.disconnecting) throw new StudioError("Сначала подтвердите подключение студии.", "not_connected");
  validExpiry(state.auth.expiresAt);
  return context();
}

function assertContext(expected) {
  if (!state.auth || context() !== expected) throw new StudioError("Подключение изменилось. Действие отменено.", "stale");
}

function clearTimers() {
  clearTimeout(pairTimer);
  clearTimeout(resultTimer);
  clearTimeout(expiryTimer);
}

function render() {
  $("connect-view").hidden = Boolean(state.pairing || state.auth);
  $("pairing-view").hidden = !state.pairing;
  $("workspace-view").hidden = !state.auth;
  $("connection-badge").className = "status-pill" + (state.auth && state.ready ? " connected" : "");
  $("connection-badge").replaceChildren(document.createElement("span"), document.createTextNode(
    state.auth ? (state.ready ? "Подключено" : "Проверяем") : state.pairing ? "Ожидание" : "Не подключено"
  ));
  if (state.pairing) {
    $("pairing-code").value = state.pairing.code;
    $("pairing-expiry").textContent = "Действует до " + dateLabel(state.pairing.expiresAt) + ". Нажмите на код, чтобы выделить его.";
    $("pair-open-bot").hidden = !state.settings?.botUrl;
  }
  if (state.auth) {
    $("company-name").textContent = state.auth.company.name;
    $("session-expiry").textContent = "Доступ до " + dateLabel(state.auth.expiresAt);
    $("result-open-bot").hidden = !state.settings?.botUrl;
  }
  renderButtons();
  renderResult();
}

function renderButtons() {
  const unavailable = lock.busy || !state.ready || !state.auth || state.disconnecting;
  for (const id of ["save-button", "prepare-button", "campaign-button"]) $(id).disabled = unavailable;
  for (const id of ["material-title", "material-url", "material-text", "generation-brief", "campaign-name", "capture-button", "clear-capture"]) {
    $(id).disabled = lock.busy;
  }
  for (const radio of document.querySelectorAll("input[name=purpose]")) radio.disabled = lock.busy;
  $("text-count").textContent = $("material-text").value.length.toLocaleString("ru-RU") + " / 16 000";
}

function formValue() {
  return {
    title: $("material-title").value, url: $("material-url").value, text: $("material-text").value,
    purpose: document.querySelector("input[name=purpose]:checked")?.value || "idea",
    brief: $("generation-brief").value, campaign: $("campaign-name").value,
    captureId: state.captureId, capturedAt: state.capturedAt
  };
}

function fillForm(form = {}) {
  $("material-title").value = String(form.title || "").slice(0, 200);
  $("material-url").value = String(form.url || "").slice(0, 2048);
  $("material-text").value = String(form.text || "").slice(0, 16000);
  $("generation-brief").value = String(form.brief || "").slice(0, 2000);
  $("campaign-name").value = String(form.campaign || "").slice(0, 120);
  for (const radio of document.querySelectorAll("input[name=purpose]")) radio.checked = radio.value === (form.purpose || "idea");
  state.captureId = String(form.captureId || "");
  state.capturedAt = String(form.capturedAt || "");
  renderButtons();
}

async function saveForm() {
  clearTimeout(draftTimer);
  await chrome.storage.session.set({studioForm: formValue()});
}

async function applyCapture(capture) {
  if (!capture?.id || capture.id === state.captureId) return;
  if (lock.busy) {
    pendingCapture = capture;
    return;
  }
  const previous = formValue();
  fillForm({
    ...previous, title: capture.title, url: capture.url, text: capture.text,
    captureId: capture.id, capturedAt: capture.capturedAt,
    campaign: previous.campaign || String(capture.title || "").slice(0, 120)
  });
  $("save-state").textContent = "";
  const notes = [];
  if (!capture.text) notes.push("На странице не было выделения. Выделите текст и нажмите значок расширения ещё раз или вставьте фрагмент вручную.");
  else notes.push("Фрагмент подготовлен. Проверьте его перед отправкой.");
  if (capture.truncated) notes.push("Сохранены первые 16 000 символов выделения.");
  if (capture.stripped) notes.push("Параметры адреса и часть после # удалены.");
  notice(notes.join(" "));
  await saveForm();
}

async function handleError(error) {
  if (destroyed || error?.code === "stale") return;
  if (state.auth && (error?.status === 401 || error?.status === 403 ||
      ["session_expired", "permission_missing"].includes(error?.code))) {
    await loseSession("Доступ устройства истёк или был отозван. Подключите расширение заново.");
    return;
  }
  notice(error instanceof StudioError ? error.message : "Не удалось выполнить действие. Проверьте соединение со студией.", "error");
}

async function loseSession(message) {
  state.lifecycle += 1;
  clearTimers();
  state.auth = null;
  state.ready = false;
  state.pairing = null;
  state.result = null;
  state.saved = null;
  client.configure(state.settings, "");
  await chrome.storage.local.remove(["studioAuth", "studioPairing"]);
  render();
  notice(message, "error");
}

function scheduleExpiry() {
  clearTimeout(expiryTimer);
  if (!state.auth || state.disconnecting) return;
  expiryTimer = setTimeout(() => {
    void loseSession("Срок доступа устройства истёк. Подтвердите новый код в Telegram.");
  }, Math.max(1, Date.parse(state.auth.expiresAt) - Date.now()));
}

async function verifyConnection() {
  if (!state.auth || state.disconnecting) return;
  const expected = context();
  $("verify-connection").disabled = true;
  try {
    validExpiry(state.auth.expiresAt);
    const data = await client.request("/me");
    assertContext(expected);
    const company = companyValue(data.company);
    if (company.id !== state.auth.company.id || !Array.isArray(data.scopes) ||
        REQUIRED_SCOPES.some(scope => !data.scopes.includes(scope))) {
      throw new StudioError("Права подключения изменились. Подключите устройство заново.", "forbidden", 403);
    }
    validExpiry(data.expires_at);
    state.auth.company = company;
    state.ready = true;
    render();
    scheduleExpiry();
    scheduleResultPoll();
  } catch (error) {
    await handleError(error);
  } finally {
    $("verify-connection").disabled = false;
  }
}

async function connect(event) {
  event.preventDefault();
  if ($("connect-button").disabled) return;
  let settings;
  try {
    settings = {
      ...normalizeStudioUrl($("studio-url").value, $("allow-local-http").checked),
      botUrl: normalizeBotUrl($("bot-url").value),
      deviceName: $("device-name").value.trim().slice(0, 64) || "Chrome · контент-студия"
    };
  } catch (error) { await handleError(error); return; }
  // Request optional permission directly in this click/submit gesture.
  const permissionRequest = chrome.permissions.request({origins: [settings.permission]});
  const previousPermission = state.settings?.permission;
  $("connect-button").disabled = true;
  $("connect-button").textContent = "Подключаем…";
  try {
    if (!(await permissionRequest)) {
      throw new StudioError("Разрешение не выдано. Для подключения нужен доступ только к адресу вашей студии.");
    }
    state.lifecycle += 1;
    state.settings = settings;
    client.configure(settings, "");
    await chrome.storage.local.set({studioSettings: settings});
    if (previousPermission && previousPermission !== settings.permission) {
      await chrome.permissions.remove({origins: [previousPermission]});
    }
    const data = await client.request("/pairings", {body: {device_name: settings.deviceName}, anonymous: true});
    state.pairing = pairingValue(data);
    pairFailures = 0;
    lastPairPoll = 0;
    await chrome.storage.local.set({studioPairing: state.pairing});
    notice("");
    render();
    schedulePairPoll();
  } catch (error) { await handleError(error); }
  finally {
    $("connect-button").disabled = false;
    $("connect-button").textContent = "Подключить студию ↗";
  }
}

function schedulePairPoll() {
  clearTimeout(pairTimer);
  if (!state.pairing || state.auth || document.hidden || destroyed || pairFailures >= 3) return;
  const remaining = Date.parse(state.pairing.expiresAt) - Date.now();
  if (remaining <= 0) {
    void cancelPairing("Время подтверждения истекло. Получите новый код.");
    return;
  }
  pairTimer = setTimeout(() => { void pollPairing(); }, Math.min(remaining, state.pairing.interval));
}

async function pollPairing(manual = false) {
  if (!state.pairing || pairBusy || destroyed) return;
  const pairing = state.pairing;
  if (Date.parse(pairing.expiresAt) <= Date.now()) {
    await cancelPairing("Время подтверждения истекло. Получите новый код.");
    return;
  }
  if (Date.now() - lastPairPoll < pairing.interval) { schedulePairPoll(); return; }
  if (manual) pairFailures = 0;
  pairBusy = true;
  lastPairPoll = Date.now();
  $("pair-check").disabled = true;
  try {
    const data = await client.request("/pairings/" + pairing.id + "/poll", {
      body: {poll_secret: pairing.secret}, anonymous: true
    });
    if (state.pairing?.id !== pairing.id) return;
    if (data.status === "pending") {
      pairFailures = 0;
      $("pairing-status").textContent = "Ожидаем подтверждение в Telegram…";
    } else if (data.status === "approved") {
      state.auth = sessionValue(data);
      state.pairing = null;
      state.ready = false;
      client.configure(state.settings, state.auth.token);
      await chrome.storage.local.set({studioAuth: state.auth});
      await chrome.storage.local.remove("studioPairing");
      notice("Подключено к компании «" + state.auth.company.name + "». Выберите материал на странице.", "success");
      render();
      await verifyConnection();
    } else {
      throw new StudioError("Подключение не подтверждено. Получите новый код.", "pairing_failed");
    }
  } catch (error) {
    if (error?.code === "stale") return;
    pairFailures += 1;
    if (error?.status >= 400 && error?.status < 500 && error.status !== 429) {
      await cancelPairing("Код подключения больше не действует. Получите новый код.");
    } else {
      $("pairing-status").textContent = pairFailures >= 3
        ? "Автопроверка приостановлена. Проверьте соединение и нажмите «Проверить подключение»."
        : "Нет ответа сервера. Проверим подключение ещё раз.";
    }
  } finally {
    pairBusy = false;
    $("pair-check").disabled = false;
    schedulePairPoll();
  }
}

async function cancelPairing(message = "") {
  state.lifecycle += 1;
  clearTimeout(pairTimer);
  state.pairing = null;
  client.configure(state.settings, "");
  await chrome.storage.local.remove("studioPairing");
  render();
  notice(message);
}

async function disconnect() {
  if (state.disconnecting) return;
  const settings = state.settings;
  state.disconnecting = true;
  state.ready = false;
  clearTimers();
  renderButtons();
  $("verify-connection").disabled = true;
  $("disconnect-button").disabled = true;
  let revoked = false;
  try {
    if (state.auth) {
      // Cancel pending UI requests before revoking the device session.
      client.configure(settings, state.auth.token);
      const response = await client.request("/disconnect", {body: {}});
      revoked = response.revoked === true;
    }
  } catch { /* Clear local credentials even if the server is offline. */ }
  state.lifecycle += 1;
  clearTimers();
  state.auth = null;
  state.ready = false;
  state.pairing = null;
  state.result = null;
  state.saved = null;
  state.disconnecting = false;
  client.configure(settings, "");
  await chrome.storage.local.remove(["studioAuth", "studioPairing"]);
  if (settings?.permission) await chrome.permissions.remove({origins: [settings.permission]});
  render();
  notice(revoked ? "Устройство отключено. Для подключения к другой компании получите новый код."
    : "Подключение удалено с этого браузера. Если сервер был недоступен, отзовите устройство также в студии → «Расширение».", "info");
  $("disconnect-button").disabled = false;
  $("verify-connection").disabled = false;
}

async function reserveAction(action, payload, expected) {
  assertContext(expected);
  const reply = await chrome.runtime.sendMessage({
    type: "studio-reserve-action", action, context: expected, payload
  });
  assertContext(expected);
  if (!reply?.ok) throw new StudioError(reply?.error || "Не удалось сохранить номер действия.");
  return idValue(reply.requestId);
}

async function ensureMaterial(payload, expected) {
  const signature = await fingerprint(payload);
  assertContext(expected);
  if (state.saved?.context === expected && state.saved.signature === signature) return state.saved.id;
  const requestId = await reserveAction("material", payload, expected);
  const material = await client.request("/materials", {body: {...payload, request_id: requestId}});
  assertContext(expected);
  state.saved = {id: idValue(material.id), context: expected, signature};
  await chrome.storage.session.set({studioSaved: state.saved});
  assertContext(expected);
  $("save-state").textContent = "✓ Материал сохранён в компании «" + state.auth.company.name + "».";
  return state.saved.id;
}

async function mutate(kind) {
  try {
    await lock.run(async () => {
      const expected = requireSession();
      const form = formValue();
      const material = materialPayload(form);
      const brief = kind === "material" ? "" : generationBrief(form.brief);
      const name = kind === "campaign" ? campaignName(form.campaign) : "";
      renderButtons();
      notice(kind === "material" ? "Сохраняем материал…" : "Сохраняем материал и ставим подготовку в очередь…");
      await saveForm();
      assertContext(expected);
      const materialId = await ensureMaterial(material, expected);
      if (kind === "material") {
        notice("Материал сохранён. Он доступен в студии → «Материалы и кампании».", "success");
        return;
      }
      const payload = kind === "campaign"
        ? {name, brief, material_ids: [materialId]}
        : {material_id: materialId, brief};
      const requestId = await reserveAction(kind, payload, expected);
      const result = await client.request(kind === "campaign" ? "/campaigns" : "/prepare", {
        body: {...payload, request_id: requestId}
      });
      assertContext(expected);
      const resultId = idValue(kind === "campaign" ? result.id : result.job?.id);
      state.result = {
        kind: kind === "campaign" ? "campaign" : "post",
        id: resultId, jobId: kind === "campaign" ? idValue(result.job_id) : resultId,
        context: expected, status: kind === "campaign" ? result.status : result.job.status,
        createdAt: Date.now(), postIds: [], error: ""
      };
      resultFailures = 0;
      await chrome.storage.session.set({studioResult: state.result});
      assertContext(expected);
      notice(kind === "campaign"
        ? "Кампания поставлена в очередь. Каждый из трёх постов согласуется отдельно в студии."
        : "Подготовка поста поставлена в очередь. Готовый черновик появится в студии.", "success");
      renderResult();
      $("result-card").scrollIntoView({block: "nearest", behavior: "smooth"});
      scheduleResultPoll();
    });
  } catch (error) { await handleError(error); }
  finally {
    renderButtons();
    if (pendingCapture) {
      const capture = pendingCapture;
      pendingCapture = null;
      await applyCapture(capture);
    }
  }
}

function renderResult() {
  const result = state.result;
  $("result-card").hidden = !result || !state.auth || result.context !== context();
  if ($("result-card").hidden) return;
  const terminal = ["done", "failed", "partial", "cancelled"].includes(result.status);
  const failed = ["failed", "partial", "cancelled"].includes(result.status);
  $("result-card").className = "card result-card" + (failed ? " is-error" : "");
  const labels = {pending: "В очереди", running: "В работе", done: "Черновики готовы", failed: "Подготовка остановлена", partial: "Часть материалов готова", cancelled: "Отменено"};
  $("result-badge").textContent = labels[result.status] || "Задание принято";
  $("result-heading").textContent = result.status === "done"
    ? (result.kind === "campaign" ? "Кампания готова к проверке" : "Пост готов к проверке")
    : failed ? "Проверьте задание в студии"
      : result.kind === "campaign" ? "Готовим серию из 3 постов" : "Готовим ваш пост";
  $("result-description").textContent = result.error || (terminal
    ? "Откройте студию через Telegram, проверьте факты и согласуйте нужные публикации."
    : "Подготовка выполняется на сервере. Обновление состояния работает, пока эта панель открыта.");
  $("result-id").textContent = (result.kind === "campaign" ? "Кампания: " : "Задание: ") + result.id;
  $("result-refresh").hidden = terminal;
  $("result-open-bot").hidden = !state.settings?.botUrl;
  $("result-location").textContent = result.kind === "campaign"
    ? "Telegram-бот → «Открыть студию» → «Бизнес» → «Материалы и кампании» → «Открыть студию» → «Кампании» → «Проверить пост»."
    : "Telegram-бот → «Открыть студию» → «Посты». Найдите новый черновик в выбранной компании.";
}

function scheduleResultPoll() {
  clearTimeout(resultTimer);
  const result = state.result;
  if (!result || !state.auth || !state.ready || result.context !== context() || document.hidden || destroyed ||
      ["done", "failed", "partial", "cancelled"].includes(result.status) ||
      Date.now() - result.createdAt >= 15 * 60 * 1000 || resultFailures >= 3) return;
  resultTimer = setTimeout(() => { void refreshResult(); }, 4000);
}

async function refreshResult(manual = false) {
  const result = state.result;
  if (!result || resultBusy || !state.auth || result.context !== context()) return;
  resultBusy = true;
  if (manual) resultFailures = 0;
  $("result-refresh").disabled = true;
  try {
    const expected = requireSession();
    const data = await client.request(result.kind === "campaign" ? "/campaigns/" + result.id : "/jobs/" + result.id);
    assertContext(expected);
    if (state.result?.id !== result.id) return;
    const record = result.kind === "campaign" ? data : data.job;
    if (!record || !["pending", "running", "done", "failed", "partial", "cancelled"].includes(record.status)) {
      throw new StudioError("Сервер вернул неизвестное состояние задания.", "invalid_response");
    }
    const ids = data.post_ids;
    state.result = {
      ...result, status: record.status,
      postIds: Array.isArray(ids) ? ids.slice(0, 20).filter(id => typeof id === "string" && /^[A-Za-z0-9_-]{1,100}$/u.test(id)) : [],
      error: record.error ? safeMessage(record.error) : ""
    };
    resultFailures = 0;
    await chrome.storage.session.set({studioResult: state.result});
    renderResult();
  } catch (error) {
    resultFailures += 1;
    await handleError(error);
  } finally {
    resultBusy = false;
    $("result-refresh").disabled = false;
    scheduleResultPoll();
  }
}

async function openBot() {
  const url = normalizeBotUrl(state.settings?.botUrl || "");
  if (url) await chrome.tabs.create({url});
}

function readCredentials(stored) {
  const saved = stored.studioSettings;
  let settings = null, auth = null, pairing = null;
  try {
    if (saved) settings = {...normalizeStudioUrl(saved.baseUrl, saved.allowLocalHttp === true),
      botUrl: normalizeBotUrl(saved.botUrl), deviceName: String(saved.deviceName || "").slice(0, 64)};
    const original = stored.studioAuth;
    if (settings && original) {
      auth = {...sessionValue({access_token: original.token, company: original.company,
        scopes: original.scopes, expires_at: original.expiresAt}), localId: idValue(original.localId)};
    }
  } catch { auth = null; }
  if (settings && !auth && stored.studioPairing) {
    const original = stored.studioPairing;
    try { pairing = pairingValue({pairing_id: original.id, code: original.code,
      poll_secret: original.secret, expires_at: original.expiresAt, poll_after: original.interval / 1000}); } catch {}
  }
  return {settings, auth, pairing};
}

async function reloadCredentials() {
  const stored = await chrome.storage.local.get(["studioSettings", "studioAuth", "studioPairing"]);
  const next = readCredentials(stored);
  if (JSON.stringify(next.settings) === JSON.stringify(state.settings) &&
      next.auth?.token === state.auth?.token && next.auth?.localId === state.auth?.localId &&
      next.pairing?.id === state.pairing?.id) return;
  state.lifecycle += 1;
  clearTimers();
  Object.assign(state, next, {ready: false});
  client.configure(state.settings, state.auth?.token || "");
  render();
  if (state.auth) await verifyConnection();
  else if (state.pairing) schedulePairPoll();
}

async function init() {
  await Promise.all([
    chrome.storage.local.setAccessLevel({accessLevel: "TRUSTED_CONTEXTS"}),
    chrome.storage.session.setAccessLevel({accessLevel: "TRUSTED_CONTEXTS"})
  ]);
  const [local, session] = await Promise.all([
    chrome.storage.local.get(["studioSettings", "studioAuth", "studioPairing"]),
    chrome.storage.session.get(["studioCapture", "studioCaptureError", "studioForm", "studioSaved", "studioResult"])
  ]);
  Object.assign(state, readCredentials(local));
  client.configure(state.settings, state.auth?.token || "");
  if (state.settings) {
    $("studio-url").value = state.settings.baseUrl + "/";
    $("bot-url").value = state.settings.botUrl;
    $("allow-local-http").checked = state.settings.allowLocalHttp;
    $("device-name").value = state.settings.deviceName;
  }
  fillForm(session.studioForm);
  state.saved = session.studioSaved || null;
  state.result = session.studioResult || null;
  await applyCapture(session.studioCapture);
  if (session.studioCaptureError) notice(session.studioCaptureError, "error");
  render();
  if (state.auth) await verifyConnection();
  else if (state.pairing) schedulePairPoll();
  else if (local.studioAuth || local.studioPairing) {
    await chrome.storage.local.remove(["studioAuth", "studioPairing"]);
    notice("Предыдущее подключение истекло. Получите новый код.");
  }
}

$("connect-form").addEventListener("submit", event => { void connect(event); });
$("pairing-code").addEventListener("click", () => $("pairing-code").select());
$("pair-check").addEventListener("click", () => { void pollPairing(true); });
$("pair-cancel").addEventListener("click", () => { void cancelPairing(); });
$("pair-open-bot").addEventListener("click", () => { void openBot().catch(handleError); });
$("result-open-bot").addEventListener("click", () => { void openBot().catch(handleError); });
$("disconnect-button").addEventListener("click", () => { void disconnect().catch(handleError); });
$("verify-connection").addEventListener("click", () => { void verifyConnection(); });
$("capture-button").addEventListener("click", async () => {
  $("capture-button").disabled = true;
  try {
    const reply = await chrome.runtime.sendMessage({type: "studio-capture-active"});
    if (!reply?.ok) throw new StudioError(reply?.error || "Не удалось прочитать выделение.");
    await applyCapture(reply.capture);
  } catch (error) { await handleError(error); }
  finally { renderButtons(); }
});
$("clear-capture").addEventListener("click", async () => {
  fillForm({});
  state.saved = null;
  $("save-state").textContent = "";
  await chrome.storage.session.remove(["studioCapture", "studioCaptureError", "studioForm", "studioSaved"]);
  notice("Фрагмент удалён из расширения. Сохранённые в студии материалы остаются доступны.");
});
for (const id of ["material-title", "material-url", "material-text", "generation-brief", "campaign-name"]) {
  $(id).addEventListener("input", () => {
    $("save-state").textContent = "";
    renderButtons();
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => { void saveForm(); }, 150);
  });
}
for (const radio of document.querySelectorAll("input[name=purpose]")) {
  radio.addEventListener("change", () => { $("save-state").textContent = ""; void saveForm(); });
}
$("save-button").addEventListener("click", () => { void mutate("material"); });
$("prepare-button").addEventListener("click", () => { void mutate("prepare"); });
$("campaign-button").addEventListener("click", () => { void mutate("campaign"); });
$("result-refresh").addEventListener("click", () => { void refreshResult(true); });
chrome.storage.onChanged.addListener((changes, area) => {
  if (destroyed) return;
  if (area === "local" && (changes.studioAuth || changes.studioSettings || changes.studioPairing)) {
    void reloadCredentials().catch(handleError);
  }
  if (area === "session" && changes.studioCapture?.newValue) void applyCapture(changes.studioCapture.newValue).catch(handleError);
  if (area === "session" && changes.studioCaptureError?.newValue) notice(changes.studioCaptureError.newValue, "error");
});
chrome.permissions.onRemoved.addListener(permissions => {
  if (state.auth && permissions.origins?.includes(state.settings?.permission)) {
    void loseSession("Доступ к адресу студии отозван. Подключите расширение заново.");
  }
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) { clearTimeout(pairTimer); clearTimeout(resultTimer); }
  else { schedulePairPoll(); scheduleResultPoll(); }
});
window.addEventListener("pagehide", () => {
  destroyed = true;
  clearTimers();
  clearTimeout(draftTimer);
  client.cancel();
});
void init().catch(handleError);
