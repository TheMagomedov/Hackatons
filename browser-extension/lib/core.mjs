export const LIMITS = Object.freeze({text: 16000, title: 200, brief: 2000, campaign: 120});
export const PURPOSES = Object.freeze(["own", "idea", "competitor"]);
export const REQUIRED_SCOPES = Object.freeze(["read", "capture", "prepare"]);

export class StudioError extends Error {
  constructor(message, code = "invalid_input", status = 0) {
    super(message);
    this.name = "StudioError";
    this.code = code;
    this.status = status;
  }
}

function textValue(value, limit, label, required = true) {
  if (typeof value !== "string") throw new StudioError("Проверьте поле «" + label + "».");
  const result = value.trim();
  if ((required && !result) || result.length > limit || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(result)) {
    throw new StudioError("Поле «" + label + "»: " + (required ? "от 1 до " : "до ") + limit + " символов.");
  }
  return result;
}

export function normalizeStudioUrl(raw, allowLocalHttp = false) {
  const input = textValue(raw, 2048, "Адрес студии");
  let url;
  try { url = new URL(input); } catch {
    throw new StudioError("Укажите полный адрес студии, например https://example.com/mini/.");
  }
  if (url.username || url.password || url.search || !["/", "/mini", "/mini/"].includes(url.pathname)) {
    throw new StudioError("Нужен адрес сайта или /mini/ без логина, пароля и параметров.");
  }
  const loopback = ["127.0.0.1", "localhost"].includes(url.hostname);
  if (url.protocol !== "https:" && !(allowLocalHttp === true && url.protocol === "http:" && loopback)) {
    throw new StudioError("Для студии нужен HTTPS. HTTP доступен только для явно включённой локальной разработки.");
  }
  return Object.freeze({
    baseUrl: url.origin + "/mini",
    origin: url.origin,
    permission: url.protocol + "//" + url.hostname + "/*",
    allowLocalHttp: url.protocol === "http:"
  });
}

export function normalizeBotUrl(raw) {
  if (!raw || !String(raw).trim()) return "";
  let url;
  try { url = new URL(String(raw).trim()); } catch {
    throw new StudioError("Ссылка на бота должна иметь вид https://t.me/имя_бота.");
  }
  if (url.protocol !== "https:" || url.hostname !== "t.me" || url.port || url.username || url.password ||
      url.search || url.hash || !/^\/[A-Za-z0-9_]{5,32}\/?$/u.test(url.pathname)) {
    throw new StudioError("Разрешена только ссылка https://t.me/имя_бота без параметров.");
  }
  return "https://t.me/" + url.pathname.split("/")[1];
}

export function sourceUrl(raw) {
  let url;
  try { url = new URL(textValue(raw, 2048, "Адрес материала")); } catch {
    throw new StudioError("Откройте обычную страницу HTTP или HTTPS.");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new StudioError("Служебные страницы браузера и адреса с учётными данными не поддерживаются.");
  }
  const stripped = Boolean(url.search || url.hash);
  url.search = "";
  url.hash = "";
  return {url: url.href, stripped};
}

export function materialPayload(form) {
  if (!PURPOSES.includes(form.purpose)) throw new StudioError("Выберите назначение материала.");
  const url = sourceUrl(form.url).url;
  const payload = {
    title: textValue(form.title, LIMITS.title, "Название"),
    url,
    text: textValue(form.text, LIMITS.text, "Выделенный текст"),
    purpose: form.purpose
  };
  if (form.capturedAt && Number.isFinite(Date.parse(form.capturedAt))) {
    payload.captured_at = new Date(form.capturedAt).toISOString();
  }
  return payload;
}

export function generationBrief(value) {
  return textValue(value, LIMITS.brief, "Задание для AI");
}

export function campaignName(value) {
  return textValue(value, LIMITS.campaign, "Название кампании");
}

export function idValue(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,100}$/u.test(value)) {
    throw new StudioError("Сервер вернул некорректный идентификатор.", "invalid_response");
  }
  return value;
}

export function safeMessage(value, fallback = "Не удалось выполнить действие.") {
  if (typeof value !== "string" || !value.trim()) return fallback;
  return value.replace(/[\u0000-\u001f\u007f]/gu, " ").trim().slice(0, 500);
}

export function validExpiry(value, now = Date.now()) {
  const stamp = typeof value === "string" ? Date.parse(value) : NaN;
  if (!Number.isFinite(stamp) || stamp <= now) {
    throw new StudioError("Срок подключения истёк. Подключите расширение заново.", "session_expired", 401);
  }
  return new Date(stamp).toISOString();
}

export function companyValue(value) {
  return {
    id: idValue(value?.id),
    name: textValue(value?.name, 300, "Компания")
  };
}

export function sessionValue(data, now = Date.now()) {
  if (typeof data?.access_token !== "string" || !/^[\x21-\x7e]{24,1024}$/u.test(data.access_token) ||
      !Array.isArray(data.scopes) || REQUIRED_SCOPES.some(scope => !data.scopes.includes(scope))) {
    throw new StudioError("Сервер не подтвердил подключение расширения.", "invalid_response");
  }
  return {
    token: data.access_token,
    company: companyValue(data.company),
    scopes: [...REQUIRED_SCOPES],
    expiresAt: validExpiry(data.expires_at, now),
    localId: crypto.randomUUID()
  };
}

export function pairingValue(data, now = Date.now()) {
  const expiresAt = validExpiry(data?.expires_at, now);
  if (typeof data.code !== "string" || !/^[A-Za-z0-9 -]{4,32}$/u.test(data.code) ||
      typeof data.poll_secret !== "string" || !/^[\x21-\x7e]{24,1024}$/u.test(data.poll_secret)) {
    throw new StudioError("Сервер вернул некорректный код подключения.", "invalid_response");
  }
  return {
    id: idValue(data.pairing_id),
    code: data.code,
    secret: data.poll_secret,
    expiresAt: new Date(Math.min(Date.parse(expiresAt), now + 10 * 60 * 1000)).toISOString(),
    interval: Math.max(3000, Math.min(15000, Number(data.poll_after || 3) * 1000))
  };
}

export async function fingerprint(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

export class ActionJournal {
  constructor(entries = []) {
    this.entries = [];
    for (const item of Array.isArray(entries) ? entries.slice(-24) : []) {
      if (typeof item?.signature === "string" && /^[a-f0-9]{64}$/u.test(item.signature) &&
          typeof item.requestId === "string" && /^[A-Za-z0-9_-]{1,100}$/u.test(item.requestId)) {
        this.entries.push({signature: item.signature, requestId: item.requestId});
      }
    }
  }
  async reserve(name, context, payload) {
    if (!["material", "prepare", "campaign"].includes(name)) throw new StudioError("Неизвестное действие.");
    const signature = await fingerprint({context, name, payload});
    const existing = this.entries.find(item => item.signature === signature);
    if (existing?.signature === signature) return {...existing};
    const next = {signature, requestId: crypto.randomUUID()};
    this.entries.push(next);
    this.entries = this.entries.slice(-24);
    return {...next};
  }
  snapshot() { return structuredClone(this.entries); }
}

export class ActionLock {
  #busy = false;
  get busy() { return this.#busy; }
  async run(operation) {
    if (this.#busy) throw new StudioError("Предыдущее действие ещё выполняется.", "busy");
    this.#busy = true;
    try { return await operation(); } finally { this.#busy = false; }
  }
}
