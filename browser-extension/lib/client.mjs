import {StudioError, safeMessage} from "./core.mjs";

const ENDPOINT = /^\/(?:me|materials|prepare|campaigns(?:\/[A-Za-z0-9_-]{1,100})?|jobs\/[A-Za-z0-9_-]{1,100}|disconnect|pairings(?:\/[A-Za-z0-9_-]{1,100}\/poll)?)$/u;
const MAX_RESPONSE = 512000;

async function boundedBody(response) {
  if (Number(response.headers.get("content-length") || "0") > MAX_RESPONSE) {
    throw new StudioError("Ответ сервера слишком большой.", "invalid_response");
  }
  if (!response.body?.getReader) {
    const text = await response.text();
    if (new TextEncoder().encode(text).length > MAX_RESPONSE) {
      throw new StudioError("Ответ сервера слишком большой.", "invalid_response");
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.byteLength;
      if (size > MAX_RESPONSE) {
        await reader.cancel();
        throw new StudioError("Ответ сервера слишком большой.", "invalid_response");
      }
      chunks.push(item.value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder("utf-8", {fatal: true}).decode(bytes);
}

export class StudioClient {
  constructor({fetchImpl = fetch, hasPermission = async () => true, timeoutMs = 20000} = {}) {
    this.fetchImpl = fetchImpl;
    this.hasPermission = hasPermission;
    this.timeoutMs = timeoutMs;
    this.config = null;
    this.token = "";
    this.generation = 0;
    this.controllers = new Set();
  }
  configure(config, token = "") {
    this.cancel();
    this.config = config;
    this.token = token;
  }
  cancel() {
    this.generation += 1;
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
  }
  async request(path, {body, anonymous = false} = {}) {
    if (!this.config || !ENDPOINT.test(path)) throw new StudioError("Сначала подключите студию.");
    if (!anonymous && !this.token) throw new StudioError("Подключите расширение заново.", "unauthorized", 401);
    const generation = this.generation;
    const config = this.config;
    const token = this.token;
    if (!(await this.hasPermission(config.permission))) {
      throw new StudioError("Доступ к адресу студии отозван. Подключите расширение заново.", "permission_missing", 401);
    }
    if (generation !== this.generation) throw new StudioError("Запрос отменён.", "stale");
    const controller = new AbortController();
    this.controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers = {"Accept": "application/json"};
      if (!anonymous) headers.Authorization = "Bearer " + token;
      if (body !== undefined) headers["Content-Type"] = "application/json";
      const response = await this.fetchImpl(config.baseUrl + "/extension/v1" + path, {
        method: body === undefined ? "GET" : "POST",
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal: controller.signal
      });
      if (generation !== this.generation) throw new StudioError("Запрос отменён.", "stale");
      const raw = await boundedBody(response);
      if (generation !== this.generation) throw new StudioError("Запрос отменён.", "stale");
      let data;
      try { data = JSON.parse(raw); } catch {
        throw new StudioError(response.status === 404
          ? "На этом адресе нет API расширения. Обновите сервер студии; демопредпросмотр не поддерживает подключение."
          : "Сервер вернул неожиданный ответ. Проверьте адрес студии.", "invalid_response", response.status);
      }
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new StudioError("Сервер вернул неожиданный ответ.", "invalid_response", response.status);
      }
      if (!response.ok) {
        throw new StudioError(
          safeMessage(data.error, "Сервер отклонил действие."),
          typeof data.code === "string" ? data.code.slice(0, 64) : "request_failed",
          response.status
        );
      }
      return data;
    } catch (error) {
      if (generation !== this.generation) throw new StudioError("Запрос отменён.", "stale");
      if (error instanceof StudioError) throw error;
      if (controller.signal.aborted) {
        throw new StudioError("Сервер не ответил вовремя. Результат мог сохраниться; повтор использует тот же номер действия.", "timeout");
      }
      throw new StudioError("Нет соединения со студией. Проверьте адрес, интернет и работающий сервер.", "network_error");
    } finally {
      clearTimeout(timer);
      this.controllers.delete(controller);
    }
  }
}
