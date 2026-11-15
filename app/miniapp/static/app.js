"use strict";

const $ = (selector) => document.querySelector(selector);
const root = $("#main");
const dialog = $("#dialog");
const dialogBody = $("#dialog-body");
const workspace = $("#workspace");
const toast = $("#toast");
const preview = document.body.dataset.mode === "preview" ? window.TirazhPreview : null;
const demo = Boolean(preview);
const accessRules = window.TirazhAccess;
const session = window.TirazhSession;
let telegram = session.sdk();
let insideTelegram = Boolean(!demo && telegram && session.initData());
const labels = {
  review: "На согласовании", approved: "Запланирован", publishing: "Отправляется",
  published: "Опубликован", failed: "Ошибка", editing: "Редактируется",
  rejected: "Отклонён", delivery_unknown: "Проверьте доставку",
};
const editable = new Set(["review", "approved", "failed", "rejected"]);
const views = new Set(["overview", "content", "work", "reports", "business", "admin", "studio"]);
const viewTitles = {overview: "Главная", content: "Посты", work: "AI-диалог", reports: "Отчёты", business: "Бизнес", admin: "Администрирование", studio: "Материалы и кампании"};
const icon = (name) => '<svg class="icon" aria-hidden="true"><use href="#i-' + name + '"></use></svg>';
const safe = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[char]);
const path = encodeURIComponent;
let state = {businesses: [], business: null, sources: [], posts: [], counts: {}};
let view = views.has(location.hash.slice(1)) ? location.hash.slice(1) : "overview";
let businessId = preview?.selectedBusiness || "";
let statusFilter = "";
let content = {items: [], more: false, page: 0};
let contentLayout = "list";
let searchQuery = "";
let calendarMonth = "";
let selectedDay = "";
let calendarData = {items: [], unscheduled_count: 0};
let manualPreviewUrl = null;
let report = null;
let controls = {jobs: [], operations: [], usage: {}};
let postRequest = 0;
let conversation = [];
let pageRequest = 0;
let stateRequest = 0;
let toastTimer;
let watchedJob = 0;
const imageUrls = new Map();
const imageTypes = new Map();
const visualDrafts = new Map();
const formSaves = new WeakMap();
let themeOverride = null;
let dateFormatter;
let dateTimezone;
let adminController = null;
let studioController = null;
let passportController = null;
let dialogVersion = 0;
let postReview = null;
const publishingReviews = new Set();

function disposeAdmin() {
  adminController?.destroy();
  adminController = null;
}
function disposeStudio() { studioController?.destroy(); studioController = null; }
function disposePassport() { passportController?.destroy(); passportController = null; postReview = null; }

function useTheme() {
  const theme = themeOverride || (insideTelegram ? telegram.colorScheme : "light");
  document.body.dataset.theme = theme === "light" ? "light" : "dark";
  const color = getComputedStyle(document.body).getPropertyValue("--app").trim();
  $('meta[name="theme-color"]').content = color;
  if (insideTelegram && telegram.isVersionAtLeast("6.9")) {
    telegram.setHeaderColor(color);
    telegram.setBackgroundColor(color);
  }
  const toggle = $(".theme-button");
  toggle.innerHTML = icon(theme === "light" ? "theme" : "sun");
  toggle.setAttribute("aria-pressed", String(theme === "light"));
}

function syncBackButton() {
  if (!insideTelegram || !telegram.isVersionAtLeast("6.1")) return;
  if (dialog.open || view !== "overview") telegram.BackButton.show();
  else telegram.BackButton.hide();
}

function selectionFeedback() {
  if (insideTelegram && telegram.isVersionAtLeast("6.1")) telegram.HapticFeedback.selectionChanged();
}

function button(label, action, kind = "primary", glyph = "", attrs = "") {
  const write = accessRules.requiresWrite(action);
  if (write && !canWrite()) return "";
  return '<button type="button" class="button ' + kind + '" data-action="' + action + '" ' + (write ? 'data-write ' : '') + attrs + '>'
    + (glyph ? icon(glyph) : "") + safe(label) + '</button>';
}
function currentAccess() { return accessRules.resolve(state.access, demo); }
function canWrite() { return currentAccess().can_write; }
function canAdmin() { return currentAccess().can_admin; }
function requireWrite() { accessRules.assertWrite(currentAccess()); }
function applyAccess() {
  const access = currentAccess();
  document.body.dataset.access = access.can_write ? "write" : "read";
  const banner = $("#access-banner");
  banner.hidden = access.can_write;
  $("#access-label").textContent = access.role === "reviewer" ? "Наблюдатель" : "Только просмотр";
  document.querySelectorAll("[data-admin-entry]").forEach(entry => {
    entry.hidden = !access.can_admin;
    entry.disabled = !access.can_admin;
  });
  document.body.dataset.adminAccess = access.can_admin ? "allowed" : "denied";
  accessRules.apply(root, access);
  accessRules.apply(dialogBody, access);
}
function request(url, options = {}) {
  accessRules.assertRequest(currentAccess(), options.method);
  return window.TirazhHTTP.request(url, options);
}
function headline(kicker, title, description, action = "") {
  return '<header class="page-head"><div><p class="eyebrow">' + safe(kicker) + '</p><h1>'
    + safe(title) + '</h1>' + (description ? '<p>' + safe(description) + '</p>' : '')
    + '</div>' + action + '</header>';
}
function statusLabel(value) {
  return '<span class="status ' + (Object.hasOwn(labels, value) ? value : "editing") + '">'
    + safe(labels[value] || "Черновик") + '</span>';
}
function formatDate(value) {
  if (!value) return "Без даты";
  const timezone = state.business?.timezone || "Europe/Moscow";
  if (dateTimezone !== timezone) {
    dateFormatter = new Intl.DateTimeFormat("ru-RU", {
      day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: timezone,
    });
    dateTimezone = timezone;
  }
  return dateFormatter.format(new Date(value));
}
function notify(text) {
  clearTimeout(toastTimer);
  toast.textContent = text;
  toastTimer = setTimeout(() => { toast.textContent = ""; }, 4200);
}
function announceError(error) {
  if (dialog.open && $("#form-error")) $("#form-error").textContent = error.message;
  else notify(error.message);
}
function persistDemo() {
  if (!demo) return;
  const saved = preview.persist(businessId);
  const note = $("#demo-storage-note");
  if (note) note.textContent = saved ? "Изменения сохраняются в этом браузере." : "Хранилище недоступно или заполнено. Изменения сохраняются только в этой вкладке.";
}
function apiTimeout(url, method) {
  if (method === "POST" && /^\/business\/[^/?#]+\/visuals$/.test(url)) return 660000;
  // Only synchronous inference needs the backend's 300s budget plus transport margin.
  // Creating a generation job is a short queue operation and keeps the default.
  return method === "POST" && /^(?:\/business\/[^/?#]+\/(?:profile\/analyze|chat|marketing|videos)|\/post\/[^/?#]+\/revise-(?:text|image))$/.test(url)
    ? 330000 : undefined;
}
async function api(url, body) {
  const method = body ? "POST" : "GET";
  accessRules.assertRequest(currentAccess(), method);
  if (demo) {
    if (window.TirazhStudioPreview?.handles(url)) {
      const result = window.TirazhStudioPreview.api(url, method, body, preview, dayKey);
      if (method === 'POST') persistDemo();
      return result;
    }
    if (window.TirazhAdminPreview?.handles(url, method, view)) return window.TirazhAdminPreview.api(url, method, body, preview, dayKey);
    const result = preview.api(url, method, body, dayKey);
    if (method === "POST") persistDemo();
    return result;
  }
  if (!session.authenticated()) throw new Error(session.error() || "Не получены данные входа Telegram или ВК. Закройте студию и откройте её заново из меню бота.");
  const response = await request("./api" + url, {
      method, headers: {...session.headers(),
        ...(body ? {"Content-Type": "application/json"} : {})},
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
      timeoutMs: apiTimeout(url, method),
    });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    const failure = new Error(error.error || "Сервис временно недоступен.");
    failure.status = response.status;
    throw failure;
  }
  return response.json().catch(() => { throw new Error("Приложение вернуло неожиданный ответ. Возможно, ссылка на студию устарела."); });
}
function postArt(post, additionalClass = "") {
  if (!post.image_asset_id) return '<div class="text-only-art">' + icon("document") + '<span>Текстовая публикация</span></div>';
  const localImage = demo && preview.asset(post.image_asset_id);
  if (localImage && localImage.business_id === post.business_id) return '<div class="post-art ' + additionalClass + '"><img src="' + safe(localImage.data_url) + '" alt="Изображение к посту"></div>';
  const art = ["pattern-1", "pattern-2", "pattern-3"].includes(post.art) ? post.art : "pattern-1";
  if (demo) return '<div class="post-art brand-post-art ' + additionalClass + '"><img src="./brand-' + art
    + '.png" alt="Фирменный паттерн САЛАВАТСТЕКЛО"></div>';
  return '<div class="post-art ' + additionalClass + '" data-asset="' + safe(post.image_asset_id) + '">'
    + icon("image") + '</div>';
}
async function loadImages(container) {
  if (demo || !session.authenticated()) return;
  await Promise.all([...container.querySelectorAll("[data-asset]")].map(loadImage));
}
async function loadImage(node) {
  const id = node?.dataset.asset;
  if (!id || demo || !session.authenticated()) return;
  node.setAttribute("aria-busy", "true");
  node.innerHTML = icon("image");
  if (!imageUrls.has(id)) {
    const pending = request("./api/asset/" + path(id), {
      headers: session.headers(), cache: "no-store", timeoutMs: 60000,
    }).then(async (response) => {
      if (!response.ok) throw new Error("Нет изображения");
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const check = new Image(); check.src = url;
      try {
        await check.decode();
        if (!check.naturalWidth || !check.naturalHeight) throw new Error("Неверное изображение");
      } catch (error) { URL.revokeObjectURL(url); throw error; }
      imageTypes.set(id, blob.type);
      return url;
    }).catch(() => null); // Keep failures cached until an explicit image retry.
    imageUrls.set(id, pending);
  }
  try {
    const url = await imageUrls.get(id);
    if (!url) throw new Error("Изображение недоступно");
    const img = new Image(); img.decoding = "async"; img.src = url; img.alt = "Изображение к посту";
    await img.decode();
    if (!node.isConnected || node.dataset.asset !== id) return;
    node.replaceChildren(img);
    if (node.closest("#dialog-body") && img.naturalWidth > 0 && img.naturalHeight > 0) {
      dialogBody.querySelectorAll("[data-requires-image]").forEach(control => {
        if (!accessRules.requiresWrite(control.dataset.action) || canWrite()) control.removeAttribute("disabled");
      });
    }
  } catch {
    if (node.isConnected) {
      node.innerHTML = '<span class="image-error"><span>Не удалось загрузить изображение.</span>'
        + (node.closest("button") ? '' : button("Загрузить изображение", "retry-image", "secondary", "image")) + '</span>';
    }
  } finally { if (node.isConnected) node.setAttribute("aria-busy", "false"); }
}
function postCards(posts) {
  return '<div class="post-list">' + posts.map((post) => {
    const title = post.text.split("\n")[0];
    return '<button class="post-card" data-action="open-post" data-id="' + safe(post.id) + '">'
      + postArt(post) + '<div class="post-body"><h3>' + safe(title.slice(0, 85)) + '</h3>'
      + '<div class="post-meta">' + statusLabel(post.status)
      + '<span class="date">' + safe(formatDate(post.scheduled_at || post.created_at)) + '</span></div>'
      + '</div>' + icon("next") + '</button>';
  }).join("") + '</div>';
}
const editorialSteps = [
  {art: "draft", kicker: "01 / ПОДГОТОВКА", title: "Черновик с AI",
    text: "Опишите тему и формат. После подключения AI студия подготовит текст с учётом профиля компании.",
    action: "new-post", label: "Создать черновик", icon: "plus"},
  {art: "calendar", kicker: "02 / РАСПИСАНИЕ", title: "План публикаций",
    text: "Проверьте черновик, выберите дату и согласуйте версию. Студия опубликует её в назначенное время.",
    action: "filter", status: "approved", label: "Открыть расписание", icon: "calendar"},
  {art: "send", kicker: "03 / ПУБЛИКАЦИЯ", title: "Посты в Telegram",
    text: "Откройте отправленные посты и проверьте, что уже вышло в вашем канале.",
    action: "filter", status: "published", label: "Смотреть публикации", icon: "telegram"},
];
const editorialStatuses = [
  ["review", "На проверке", "clock", "Черновики ждут вашего решения."],
  ["approved", "В расписании", "calendar", "Согласованные посты с датой выхода."],
  ["published", "Опубликовано", "check", "Посты, которые уже вышли в канале."],
];

function pressArt(kind, className = "") {
  const number = {draft: 1, calendar: 2, send: 3}[kind] || 1;
  return '<div class="brand-hero-art ' + className + '" aria-hidden="true"><img src="./brand-pattern-'
    + number + '.png" alt=""></div>';
}
function pressHeading(id, title) {
  return '<h2 class="press-heading" id="' + id + '"><span>' + title + '</span></h2>';
}
function stepButton(step, label = step.label) {
  return button(label, step.action, "outline", step.icon, step.status ? 'data-status="' + step.status + '"' : "");
}
function stepContent(step, compact = false) {
  return pressArt(step.art) + '<div class="step-copy"><p class="press-kicker">' + step.kicker + '</p>'
    + '<h3>' + step.title + '</h3>' + (compact ? "" : '<p class="step-description">' + step.text + '</p>')
    + stepButton(step, compact ? "Открыть" : step.label) + '</div>';
}
function pressCarousel(compact) {
  const label = compact ? "Инструменты редакции" : "Этапы публикации";
  return '<div class="press-carousel ' + (compact ? "spotlight" : "guide") + '" data-slide="0"'
    + (compact ? ' data-compact' : '') + ' role="group" aria-label="' + label + '">'
    + '<div class="slide-surface glass-card" aria-live="polite">' + stepContent(editorialSteps[0], compact) + '</div>'
    + '<div class="slide-controls">'
    + button("Назад", "slide-prev", "slide-arrow", "prev")
    + '<span class="slide-dots">' + editorialSteps.map((step, index) =>
      '<button type="button" class="slide-dot" data-action="slide-to" data-index="' + index
      + '" aria-label="' + step.title + '" aria-pressed="' + (index === 0) + '"></button>').join("") + '</span>'
    + button("Вперёд", "slide-next", "slide-arrow", "next") + '</div></div>';
}
function switchSlide(control, action) {
  const carousel = control.closest(".press-carousel");
  const current = Number(carousel.dataset.slide);
  const count = editorialSteps.length;
  const next = action === "slide-to" ? Number(control.dataset.index)
    : (current + (action === "slide-next" ? 1 : -1) + count) % count;
  if (current === next) return;
  carousel.dataset.slide = next;
  const surface = carousel.querySelector(".slide-surface");
  surface.innerHTML = stepContent(editorialSteps[next], carousel.hasAttribute("data-compact"));
  accessRules.apply(surface, currentAccess());
  carousel.querySelectorAll(".slide-dot").forEach((dot, index) => {
    dot.setAttribute("aria-pressed", String(index === next));
  });
  selectionFeedback();
}
function setupProgress() {
  const b = state.business;
  const steps = [
    [state.sources.length > 0, "Материалы", "add-source", "Добавьте описание, сайт или PDF"],
    [Boolean(b.profile_confirmed), "Профиль", b.profile ? "confirm-profile" : "manual-profile", "Проверьте сведения о компании"],
    [Boolean(b.channel_id), "Канал", "channel", "Подключите Telegram-канал"],
  ];
  const done = steps.filter(s => s[0]).length;
  const next = steps.find(step => !step[0]);
  const nextDetail = next?.[1] === "Канал" ? "Подключите Telegram-канал, чтобы создавать посты. В AI-диалоге уже можно задавать вопросы о компании."
    : next?.[1] === "Профиль" ? "Проверьте сведения о компании и подтвердите профиль перед подготовкой постов."
      : "Добавьте описание, страницу сайта или PDF. На их основе AI подготовит профиль компании.";
  return '<section class="setup-panel panel"><div class="section-top"><div><p class="eyebrow">НАСТРОЙКА КОМПАНИИ</p>'
    + '<h2>' + (done === 3 ? "Всё готово к работе" : "Ещё " + (3 - done) + (done === 2 ? " шаг" : " шага") + " до первого поста")
    + '</h2></div><span class="setup-count">' + done + '/3</span></div>'
    + (next ? '<p class="setup-next-step"><strong>Следующий шаг: ' + safe(next[1].toLocaleLowerCase("ru")) + '.</strong> ' + nextDetail + '</p>' : '')
    + '<div class="setup-steps">'
    + steps.map(([complete, title, action, detail], i) => '<' + (complete ? 'div' : 'button type="button"') + ' class="setup-step ' + (complete ? "complete" : "")
      + '"' + (complete ? '' : ' data-action="' + action + '"') + '><span class="setup-number">' + (complete ? icon("check") : i + 1)
      + '</span><span><strong>' + title + '</strong><small>' + (complete ? "Готово" : detail) + '</small></span>'
      + (complete ? '' : icon("next")) + '</' + (complete ? 'div' : 'button') + '>').join("") + '</div></section>';
}
function overview() {
  const b = state.business;
  const upcoming = state.upcoming;
  const ready = b.profile_confirmed && b.channel_id;
  return '<div class="workspace-home"><section class="workspace-hero"><div><p class="press-kicker">КОНТЕНТ-СТУДИЯ</p>'
    + '<h1>От идеи к публикации.</h1><p class="hero-description">' + safe(b.name) + ' · '
    + (ready ? "Всё для контента в одном пространстве." : "Давайте настроим пространство компании.") + '</p>'
    + '<div class="press-actions">' + button("Создать пост с AI", "new-post", "primary", "spark")
    + button("Создать вручную", "manual-post", "secondary", "plus") + '</div>'
    + '<p class="approval-note">' + icon("check") + 'Каждый пост выходит только после вашего согласования.</p></div>'
    + pressArt("draft", "workspace-illustration") + '</section>'
    + visualStudioCard()
    + studioEntryCard()
    + (!ready && canWrite() ? setupProgress() : '')
    + '<div class="dashboard-metrics">' + editorialStatuses.map(([status, label, glyph]) =>
      '<button class="metric-card panel" data-action="filter" data-status="' + status + '"><span class="metric-heading">'
      + icon(glyph) + label + '</span><strong>' + (state.counts[status] || 0) + '</strong>'
      + '<span class="metric-link">Открыть ' + icon("next") + '</span></button>').join("") + '</div>'
    + '<section class="next-publication panel"><span class="press-badge">' + icon(b.publications_paused ? "clock" : "calendar")
    + '</span><div><p class="eyebrow">' + (b.publications_paused ? "ПУБЛИКАЦИИ НА ПАУЗЕ" : "СЛЕДУЮЩАЯ ПУБЛИКАЦИЯ")
    + '</p><strong>' + safe(upcoming?.text.split("\n")[0] || "В расписании пока пусто") + '</strong><p>'
    + (upcoming ? safe(formatDate(upcoming.scheduled_at)) + ' · ' + safe(b.timezone)
      : 'Выберите время и согласуйте готовый черновик.') + '</p></div>'
    + (upcoming ? button("Открыть", "open-post", "secondary", "", 'data-id="' + safe(upcoming.id) + '"')
      : '<button class="text-button" data-view="content">К постам ' + icon("arrow") + '</button>') + '</section>'
    + '<section class="recent-section"><div class="section-top"><div><p class="eyebrow">РЕДАКЦИЯ</p><h2>Последние посты</h2></div>'
    + '<button class="text-button" data-view="content">Все посты ' + icon("arrow") + '</button></div>'
    + (state.posts.length ? '<div class="editorial-grid">' + state.posts.slice(0, 3).map(post =>
      '<button class="editorial-card panel" data-action="open-post" data-id="' + safe(post.id) + '">'
      + postArt(post) + '<div class="editorial-copy">' + statusLabel(post.status) + '<h3>'
      + safe(post.text.split("\n")[0].slice(0, 95)) + '</h3><p>'
      + safe(formatDate(post.scheduled_at || post.created_at)) + '</p></div></button>').join("") + '</div>'
      : '<div class="empty">Здесь появятся тексты и изображения, подготовленные по вашим материалам.</div>') + '</section>'
    + '<section class="assistant-strip panel"><span class="press-badge">' + icon("telegram") + '</span><div>'
    + '<strong>Можно просто написать в Telegram</strong><p>Поставьте задачу своими словами. AI учитывает профиль компании и историю диалога.</p>'
    + '</div><button class="text-button" data-view="work">AI-диалог ' + icon("arrow") + '</button></section></div>';
}
const jobLabels = {pending: "В очереди", running: "Готовится", done: "Готово", failed: "Ошибка", cancelled: "Отменено"};
const stageLabels = {queued: "Ожидает запуска", plan: "Контент-план", text: "Текст публикации", image: "Создание изображения",
  saving: "Сохранение", done: "Материалы готовы", failed: "Нужна проверка", cancelled: "Отменено"};
function conversationView() {
  return conversation.length ? conversation.map(turn => '<div class="chat-message user"><span class="chat-speaker">Вы</span>'
    + safe(turn.user_text) + '</div><div class="chat-message assistant"><span class="chat-speaker">AI-ассистент</span>'
    + safe(turn.assistant_text || 'Поручение принято.') + '</div>').join('')
    : '<p class="chat-empty">' + (canWrite()
      ? 'Спросите о компании или поручите подготовить пост. Уточняйте задачу в следующих сообщениях — AI сохранит контекст.'
      : 'История диалога пока пуста.') + '</p>';
}
function diagnosticsView() {
  const knowledge = controls.knowledge;
  const traces = Array.isArray(controls.traces) ? controls.traces.slice(0, 30) : [];
  const events = {started: "Начало операции", completed: "Операция завершена", failed: "Ошибка операции",
    cache_hit: "Ответ из кеша", model_ok: "Модель ответила", model_failed: "Модель недоступна", fallback: "Резервная локальная модель"};
  const kinds = {analyze: "Анализ компании", interpret: "Разбор запроса", plan: "Контент-план",
    text: "Текст", image: "Изображение", prepare: "Подготовка", revise_text: "Правка текста", revise_image: "Правка изображения"};
  return '<details class="panel report-detail activity-panel"><summary>Диагностика AI и базы знаний</summary>'
    + '<p class="dialog-desc">Здесь видны модель, кеш и время выполнения. Тексты запросов и документов в этот журнал не записываются.</p>'
    + (knowledge?.enabled ? '<p>Проиндексировано источников: <strong>' + safe(knowledge.sources || 0)
      + '</strong> · фрагментов: <strong>' + safe(knowledge.chunks || 0) + '</strong>.</p>'
      + '<p class="dialog-desc">Индекс обновляется при поиске и обращении AI к материалам компании.</p>'
      : '<p class="dialog-desc">База знаний пока не подключена к этому запуску.</p>')
    + (traces.length ? '<ol class="activity-list">' + traces.map(trace => {
      const anchor = 'ai-trace-' + path(String(trace.id || 'unknown'));
      const milliseconds = Number(trace.duration_ms);
      const elapsed = Number.isFinite(milliseconds) && milliseconds >= 0 ? (milliseconds / 1000).toFixed(2) + ' с' : '—';
      const created = typeof trace.created === 'number' ? new Date(trace.created * 1000) : new Date(trace.created);
      const date = Number.isNaN(created.getTime()) ? 'Время не указано' : formatDate(created);
      return '<li id="' + safe(anchor) + '"><strong>' + safe(events[trace.event] || 'Событие AI')
        + ' · ' + safe(kinds[trace.kind] || trace.kind || 'Операция') + '</strong><span>'
        + safe(trace.model || 'Обработка задания') + ' · ' + safe(elapsed) + ' · ' + safe(date) + '</span>'
        + '<small>Запись: <a href="#' + safe(anchor) + '">' + safe(trace.id || '—') + '</a></small></li>';
    }).join('') + '</ol>' : '<p class="dialog-desc">Записей пока нет. Они появятся после следующего обращения к AI.</p>')
    + '</details>';
}
function workView() {
  const b = controls.business || state.business;
  const usage = controls.usage || {};
  const jobs = controls.jobs || [];
  return headline("AI-маркетолог", "Диалог и задачи", "Задавайте вопросы о компании или поручайте подготовить пост. Ниже — очередь и расписание.",
    button("Обновить", "refresh", "secondary", "refresh"))
    + '<section class="chat-panel panel"><h2>Диалог с маркетологом</h2><p>Пишите обычным языком. История хранится отдельно для «' + safe(state.business.name) + '».</p>'
    + '<div class="conversation" aria-live="polite">' + conversationView() + '</div>'
    + (!canWrite() ? '<p class="access-note">' + safe(accessRules.reason) + '</p>' : '')
    + '<form class="chat-form" data-chat data-write><textarea name="text" maxlength="4000" required aria-label="Сообщение AI-маркетологу" placeholder="Что мы уже подготовили для компании?"></textarea>'
    + '<button type="submit" class="button primary" aria-label="Отправить сообщение">' + icon("arrow") + '</button></form>'
    + '<p class="form-error" id="chat-error" role="alert"></p></section>'
    + '<div class="control-grid"><section class="panel business-panel"><p class="eyebrow">АВТОНОМНАЯ РАБОТА</p><h2>Автоподготовка</h2><p>'
    + (b.automation_enabled ? 'Каждые ' + b.interval_hours + ' ч · следующий запуск ' + safe(formatDate(b.next_generation_at))
      : 'AI может сам готовить материалы по расписанию. Публикация остаётся за вами.') + '</p>'
    + '<span class="status ' + (b.automation_enabled ? 'published' : 'rejected') + '">'
    + (b.automation_enabled ? 'Включена' : 'Выключена') + '</span><div>'
    + button("Настроить", "automation", "secondary", "clock") + '</div></section>'
    + '<section class="panel business-panel"><p class="eyebrow">КОНТРОЛЬ ОТПРАВКИ</p><h2>'
    + (b.publications_paused ? 'Публикации на паузе' : 'Публикации разрешены') + '</h2><p>'
    + (b.publications_paused ? 'Согласованные материалы не отправляются. Автоподготовка управляется отдельно.'
      : 'В канал отправляются только согласованные версии в назначенное время.') + '</p>'
    + button(b.publications_paused ? "Возобновить" : "Поставить на паузу", "toggle-pause", "secondary", "clock") + '</section></div>'
    + '<section class="usage-strip panel"><span>' + icon("spark") + '<strong>' + (usage.used_today || 0) + ' / '
    + (usage.daily_limit || '—') + '</strong> AI-операций за сегодня</span><small>Общий лимит оператора · сутки UTC. Это число операций, не сумма расходов.</small></section>'
    + '<section class="recent-section"><div class="section-top"><h2>Очередь подготовки</h2>'
    + button("Новое задание", "new-post", "secondary", "plus") + '</div>'
    + (jobs.length ? '<div class="task-list">' + jobs.map(job => '<article class="task-card panel"><div class="task-main"><span class="status '
      + (job.status === 'done' ? 'published' : job.status === 'failed' ? 'failed' : 'review') + '">' + safe(jobLabels[job.status] || job.status)
      + '</span><h3>' + safe(job.request) + '</h3><p>' + safe(stageLabels[job.stage] || job.stage || '')
      + (job.total ? ' · ' + job.processed + '/' + job.total : '') + ' · ' + safe(formatDate(job.created_at)) + '</p>'
      + (job.error ? '<p class="form-error">' + safe(job.error) + '</p>' : '') + '</div>'
      + (job.status === 'pending' || (job.kind === 'visual' && job.status === 'running') ? button("Отменить", "cancel-job", "secondary", "close", 'data-id="' + safe(job.id) + '"') : '')
      + (job.kind === 'visual' && job.status === 'done' ? button('Открыть изображение', 'job-visual', 'secondary', 'image', 'data-id="'+safe(job.id)+'"') : '')
      + (job.kind === 'visual' && ['failed','cancelled'].includes(job.status) ? button('Повторить генерацию', 'retry-visual-job', 'secondary', 'spark', 'data-id="'+safe(job.id)+'"') : '')
      + '</article>').join('') + '</div>' : '<div class="empty">Очередь пуста. Создайте задание или включите автоподготовку.</div>') + '</section>'
    + '<details class="panel report-detail activity-panel"><summary>История операций AI</summary>'
    + ((controls.operations || []).length ? '<ol class="activity-list">' + controls.operations.map(op =>
      '<li><strong>' + safe(({interpret: 'Разбор запроса', profile: 'Анализ компании', plan: 'Контент-план', text: 'Подготовка текста', image: 'Подготовка изображения', revise_text: 'Правка текста', revise_image: 'Правка изображения'})[op.kind] || op.kind)
      + '</strong><span>' + safe(jobLabels[op.status] || op.status) + ' · ' + safe(formatDate(op.created_at)) + '</span></li>').join('') + '</ol>'
      : '<p class="dialog-desc">Операции этой компании появятся после обращения к AI.</p>') + '</details>'
    + diagnosticsView()
    + ((controls.failed_notifications || []).length ? '<div class="notice">Есть недоставленные уведомления: '
      + controls.failed_notifications.length + '. Откройте раздел уведомлений в Telegram-боте для повтора.</div>' : '');
}
function dayKey(value, timezone = state.business?.timezone || "Europe/Moscow") {
  const fields = new Intl.DateTimeFormat("en", {timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit"})
    .formatToParts(new Date(value));
  const part = type => fields.find(field => field.type === type).value;
  return part("year") + "-" + part("month") + "-" + part("day");
}
function calendarItems() {
  return (calendarData.items || []).filter(post => (!statusFilter || post.status === statusFilter)
    && (!searchQuery || post.text.toLocaleLowerCase("ru").includes(searchQuery.toLocaleLowerCase("ru"))));
}
function calendarView() {
  const timezone = calendarData.timezone || state.business.timezone;
  const [year, month] = calendarMonth.split("-").map(Number);
  const first = new Date(Date.UTC(year, month - 1, 1));
  const offset = (first.getUTCDay() + 6) % 7;
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const today = dayKey(new Date(), timezone);
  const grouped = new Map();
  for (const post of calendarItems()) {
    const key = dayKey(post.scheduled_at, timezone);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(post);
  }
  const cellCount = Math.ceil((offset + days) / 7) * 7;
  const cells = Array.from({length: cellCount}, (_, index) => {
    const day = index - offset + 1;
    if (day < 1 || day > days) return '<span class="cal-blank" aria-hidden="true"></span>';
    const key = calendarMonth + "-" + String(day).padStart(2, "0");
    const posts = grouped.get(key) || [];
    const dayLabel = new Intl.DateTimeFormat("ru-RU", {day: "numeric", month: "long", year: "numeric", timeZone: "UTC"})
      .format(new Date(Date.UTC(year, month - 1, day)));
    return '<button class="cal-day' + (key === today ? ' is-today' : '') + '" data-action="calendar-day" data-date="' + key
      + '" aria-label="' + dayLabel + ', публикаций: ' + posts.length + '" aria-pressed="' + (key === selectedDay) + '"'
      + (key === today ? ' aria-current="date"' : '') + '><span class="cal-number">' + day + '</span>'
      + (posts.length ? '<span class="cal-count">' + posts.length + '</span><span class="cal-dots" aria-hidden="true">'
        + [...new Set(posts.map(post => post.status))].slice(0, 3).map(status => '<i class="' + status + '"></i>').join('') + '</span>' : '') + '</button>';
  }).join('');
  const selectedPosts = (grouped.get(selectedDay) || []).sort((a, b) => Date.parse(a.scheduled_at) - Date.parse(b.scheduled_at));
  const selectedLabel = new Intl.DateTimeFormat("ru-RU", {day: "numeric", month: "long", timeZone: "UTC"})
    .format(new Date(selectedDay + "T12:00:00Z"));
  const monthLabel = new Intl.DateTimeFormat("ru-RU", {month: "long", year: "numeric", timeZone: "UTC"}).format(first);
  return '<section class="cal-panel panel" aria-label="Календарь публикаций"><div class="cal-header">'
    + '<div><h2 aria-live="polite">' + safe(monthLabel) + '</h2><p>' + safe(timezone) + '</p></div><div class="cal-controls">'
    + button("Сегодня", "calendar-today", "secondary")
    + '<button class="icon-button" data-action="calendar-prev" aria-label="Предыдущий месяц">' + icon("prev") + '</button>'
    + '<button class="icon-button" data-action="calendar-next" aria-label="Следующий месяц">' + icon("next") + '</button></div></div>'
    + '<div class="cal-weekdays" aria-hidden="true">' + ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'].map(day => '<span>' + day + '</span>').join('') + '</div>'
    + '<div class="cal-grid" role="group" aria-label="Дни месяца">' + cells + '</div>'
    + '<div class="cal-legend"><span><i class="approved"></i>Согласовано</span><span><i class="review"></i>На проверке</span><span><i class="published"></i>Опубликовано</span></div>'
    + '<p class="cal-footnote">Без даты: ' + (calendarData.unscheduled_count || 0) + '. Такие посты доступны в списке. Время показано в часовом поясе компании.</p></section>'
    + '<section class="cal-agenda" aria-live="polite"><div class="section-top"><div><p class="eyebrow">ВЫБРАННЫЙ ДЕНЬ</p><h2>' + safe(selectedLabel) + '</h2></div>'
    + button("Добавить вручную", "manual-post", "secondary", "plus") + '</div>'
    + (selectedPosts.length ? postCards(selectedPosts) : '<div class="cal-empty panel">' + icon("calendar")
      + '<strong>' + (searchQuery || statusFilter ? 'Нет постов с такими условиями' : 'Этот день свободен') + '</strong><p>'
      + (searchQuery || statusFilter ? 'Измените запрос или сбросьте фильтры.' : 'Создайте пост и укажите время, чтобы он появился в календаре.') + '</p>'
      + (searchQuery || statusFilter ? button("Сбросить фильтры", "clear-search", "secondary") : '') + '</div>') + '</section>';
}
function contentView() {
  const filters = [["", "Все"], ["review", "На согласовании"], ["approved", "Запланированы"], ["published", "Опубликованы"], ["failed", "Ошибки"], ["rejected", "Отклонены"], ["delivery_unknown", "Проверить доставку"]];
  return headline("Редакция", "Посты", "Ваши материалы и календарь публикаций.",
    '<div class="content-create-actions">' + button("Создать пост с AI", "new-post", "primary", "spark") + button("Создать изображение", "new-visual", "secondary", "image") + button("Создать вручную", "manual-post", "secondary", "plus") + '</div>')
    + '<div class="content-toolbar"><form class="content-search" data-search><input name="search" type="search" maxlength="200" value="' + safe(searchQuery)
    + '" aria-label="Поиск по тексту постов" placeholder="Найти пост по тексту…"><button type="submit" class="button secondary">Найти</button></form>'
    + '<div class="content-layout" aria-label="Отображение постов">'
    + ['list', 'calendar'].map(layout => '<button class="button ' + (contentLayout === layout ? 'primary' : 'secondary') + '" data-action="content-layout" data-layout="' + layout
      + '" aria-pressed="' + (contentLayout === layout) + '">' + icon(layout === 'list' ? 'posts' : 'calendar') + (layout === 'list' ? 'Список' : 'Календарь') + '</button>').join('') + '</div></div>'
    + '<div class="filters" aria-label="Статус постов">' + filters.map(([value, label]) =>
      '<button class="filter" data-action="filter" data-status="' + value + '" aria-pressed="'
      + (value === statusFilter) + '">' + label + '</button>').join("") + '</div>'
    + (contentLayout === "calendar" ? calendarView() : '<p class="content-result" aria-live="polite">'
      + (typeof content.total === 'number' ? 'Найдено: ' + content.total : 'Показано: ' + content.items.length)
      + (searchQuery ? ' · «' + safe(searchQuery) + '»' : '') + '</p>'
      + (content.items.length ? postCards(content.items) : '<div class="cal-empty panel">' + icon("posts") + '<strong>'
        + (searchQuery || statusFilter ? 'Посты не найдены' : 'Начните с первого поста') + '</strong><p>'
        + (searchQuery || statusFilter ? 'Попробуйте другой текст или сбросьте фильтры.' : 'Напишите текст и загрузите изображение — AI для этого не нужен.') + '</p>'
        + button(searchQuery || statusFilter ? "Сбросить фильтры" : "Добавить первый пост вручную", searchQuery || statusFilter ? "clear-search" : "manual-post", "secondary", "plus") + '</div>')
      + (content.more ? '<div class="pager">' + button("Показать ещё", "more", "secondary") + '</div>' : ""));
}
function reportView() {
  const series = report?.series || [];
  const max = Math.max(1, ...series.map((day) => Math.max(day.created, day.sent)));
  const bars = series.map((day, index) => {
    const x = 52 + index * 74;
    const a = Math.round(134 * day.created / max);
    const b = Math.round(134 * day.sent / max);
    return '<g><title>' + safe(day.label) + ': подготовлено ' + day.created + ', опубликовано ' + day.sent
      + '</title><rect x="' + x + '" y="' + (162 - a) + '" width="16" height="' + a + '" rx="4" class="created"/>'
      + '<rect x="' + (x + 20) + '" y="' + (162 - b) + '" width="16" height="' + b
      + '" rx="4" class="sent"/><text x="' + (x + 18) + '" y="183" text-anchor="middle">'
      + safe(day.label) + '</text></g>';
  }).join("");
  return headline("Результаты", "Отчёты", "Подготовка и публикации за последние семь дней.")
    + '<section class="panel chart"><h2>Активность по дням</h2><p>'
    + (demo ? "Демонстрационные данные" : "Данные из истории этого бизнеса") + '</p>'
    + '<svg viewBox="0 0 600 190" role="img" aria-label="График подготовки и публикаций" font-size="15">'
    + [28, 73, 118, 162].map((y) => '<path d="M36 ' + y + 'h530" class="baseline"/>').join("")
    + bars + '</svg><div class="legend"><span><i></i>Подготовлено</span><span><i></i>Опубликовано</span></div></section>'
    + '<section class="panel"><h2>Кампании и обращения</h2><p>Создайте UTM-ссылку и отмечайте пришедшие обращения. Источник задаётся явно вами или вашей CRM; просмотры и клики здесь не измеряются.</p>'
    + button('Кампании и обращения','campaigns','secondary')+'</section>'
    + (report?.detail ? '<details class="panel report-detail"><summary>Полный отчёт</summary><pre>'
      + safe(report.detail) + '</pre></details>' : "");
}
function businessView() {
  const b = state.business;
  const profile = b.profile;
  return headline("Настройки", b.name, "Источники, профиль и Telegram-канал.",
    button("Новый бизнес", "new-business", "secondary", "plus") + button("Архив компаний", "business-archive", "secondary"))
    + studioEntryCard()
    + '<div class="business-layout"><section class="panel business-panel"><h2>Профиль</h2>'
    + '<p>' + safe(profile?.description || "Добавьте материалы и соберите профиль бизнеса.") + '</p>'
    + (profile ? '<p><strong>Стиль:</strong> ' + safe(profile.tone) + '</p><p>'
      + (b.profile_confirmed ? 'Профиль подтверждён.' : 'Профиль ждёт подтверждения.') + '</p><ul>'
      + (profile.facts || []).map((fact) => '<li>' + safe(fact.text) + '</li>').join("") + '</ul>' : "")
    + button("Заполнить вручную", "manual-profile", "secondary", "posts")
    + button("Собрать с AI", "analyze", "secondary", "spark")
    + (profile && !b.profile_confirmed ? button("Подтвердить", "confirm-profile", "primary", "check") : "")
    + '</section><div><section class="panel business-panel"><h2>Источники</h2><p>Загрузите договор, регламент или брендбук; вопросы можно задать AI.</p>'
    + '<p>Текст, публичная страница, DOCX и PDF. Сканы PDF распознаются локально.</p><ul>'
    + state.sources.map((s) => '<li>' + safe(s.name) + '</li>').join("") + '</ul>'
    + button("Добавить источник", "add-source", "secondary", "plus")
    + button("PDF или Word", "upload-pdf", "secondary", "posts")
    + button("Поиск по документам", "knowledge-search", "secondary", "posts")
    + '</section><section class="panel business-panel"><h2>Маркетинг</h2><p>Стратегия на 90 дней, сравнение страниц конкурентов и сценарии роликов. Все материалы сохраняются; рекомендации требуют вашей оценки.</p>'
    + button('Подготовить материал', 'new-marketing', 'secondary', 'spark')
    + button('Сохранённые материалы', 'marketing-history', 'secondary', 'posts')
    + '</section><section class="panel business-panel"><h2>Канал</h2><p>'
    + safe(b.channel_title || b.channel_id || "Канал пока не подключён.") + '</p>'
    + button(b.channel_id ? "Изменить канал" : "Подключить канал", "channel", "secondary", "telegram")
    + '</section>' + (canAdmin() ? '<section class="panel business-panel"><h2>API для интеграций</h2><p>Ключ даёт доступ только к этой компании. Генерация создаёт черновики; согласование выполняется в студии.</p>' + button('Управлять API-ключами', 'api-keys', 'secondary') + button('Лимит AI компании', 'company-ai-limit', 'secondary') + '</section><section class="panel business-panel"><h2>Команда и доступ</h2><p>Настройте права участников отдельно для этой компании. Администраторы имеют доступ ко всей студии.</p>' + button('Управлять доступом', 'company-team', 'secondary') + button('Пригласить участника', 'company-invite', 'secondary') + '</section><section class="panel business-panel"><h2>Архив компании</h2><p>Скрыть компанию из списка и остановить подготовку и публикации. Данные сохранятся.</p>' + button("Перенести в архив", "archive-business", "secondary") + '</section>' : '') + '</div></div>';
}
let marketingSelection = null;
const marketingHistory = new Map();
const marketingLabels={observation:'Наблюдение из источников',recommendation:'Рекомендация',hypothesis:'Гипотеза для проверки'};
let videoURL = null;
const videoDocuments = new Map();
dialog.addEventListener('close',()=>{if(videoURL){URL.revokeObjectURL(videoURL);videoURL=null;}});
async function showVideo(item) {
  const company=businessId;
  if(item.asset.business_id!==company)throw new Error('Видео относится к другой компании.');
  showDialog(dialogHeading(item.title,item.duration+' с · '+item.width+' × '+item.height+' · MP4 без звука. Автоматическая публикация видео не включена.')
    + '<p data-video-progress>Загружаем видео…</p><video class="studio-video" controls playsinline aria-label="Просмотр ролика"></video>'
    +button('Скачать MP4','download-video','secondary','','disabled'));
  const element=dialogBody.querySelector('video');
  const response=await request('./api/video/'+path(item.asset.id),{headers:session.headers(),cache:'no-store',timeoutMs:60000});
  if(!response.ok)throw new Error('Не удалось загрузить видео.');
  const blob=await response.blob();
  if(!element.isConnected||company!==businessId)return;
  if(videoURL)URL.revokeObjectURL(videoURL);
  videoURL=URL.createObjectURL(blob);element.src=videoURL;
  dialogBody.querySelector('[data-video-progress]').textContent='Видео готово к просмотру.';
  dialogBody.querySelector('[data-action="download-video"]').disabled=false;
}
let campaignSelection = null;
const leadStages={new:'Новое',qualified:'Квалифицировано',won:'Сделка закрыта',lost:'Не состоялось'};
const rubles=value=>(value/100).toLocaleString('ru-RU',{style:'currency',currency:'RUB'});
function campaignOptions(items) {return '<option value="">Источник не установлен</option>'+items.map(c=>'<option value="'+safe(c.id)+'">'+safe(c.name)+'</option>').join('');}
function showCampaigns(data) {
  campaignSelection={business:businessId,data};
  const t=data.total;
  showDialog(dialogHeading('Кампании и обращения','Данные введены участниками или получены через API. Это не подтверждение оплаты и не доказательство причинного влияния публикаций на продажи.')
    + '<p><strong>'+t.total+'</strong> обращений · '+t.won+' закрытых сделок · Заявленная сумма: '+safe(rubles(t.amount_kopecks))+'</p>'
    + '<p>Без установленного источника: '+data.unattributed.total+'. Доля закрытых сделок: '+(t.total?Math.round(t.won/t.total*100)+'%':'нет данных')+'.</p>'
    + button('Создать UTM-ссылку','new-campaign','primary')+button('Добавить обращение','new-lead','secondary')
    + '<h3>Кампании</h3>'+(data.campaigns.length?data.campaigns.map(c=>'<details class="post-sources"><summary>'+safe(c.name)+' · '+c.metrics.total+' обращений</summary><p>Источник: '+safe(c.source)+' · '+safe(c.medium)+' · '+safe(c.campaign)+'</p><label class="form-row"><span>Ссылка для публикации</span><textarea readonly rows="3">'+safe(c.tracked_url)+'</textarea></label><p class="post-text">ID для CRM: '+safe(c.id)+'</p><p>Закрыто сделок: '+c.metrics.won+' · '+safe(rubles(c.metrics.amount_kopecks))+'</p></details>').join(''):'<p>Кампаний пока нет.</p>')
    + '<h3>Обращения</h3><p>Показано '+data.leads.length+' из '+data.leads_total+', пропущено '+data.offset+'.</p>'
    + data.leads.map(l=>'<article class="post-sources"><h4>'+safe(l.title)+'</h4><p>'+safe(leadStages[l.stage])+' · '+safe(formatDate(l.created_at))+' · '+(l.origin==='api'?'Импорт API':'Внесено вручную')+'</p><p>'+safe(l.note)+'</p><p>'+safe(rubles(l.amount_kopecks))+'</p>'+button('Изменить статус','edit-lead','secondary','','data-id="'+safe(l.id)+'"')+'</article>').join('')
    + (data.offset?button('Предыдущие обращения','campaigns','secondary','','data-offset="'+Math.max(0,data.offset-100)+'"'):'')
    + (data.more?button('Следующие обращения','campaigns','secondary','','data-offset="'+(data.offset+100)+'"'):''));
}
const marketingKinds = {strategy:'Стратегия на 90 дней',competitors:'Сравнение конкурентов',video_script:'Сценарий видео'};
function marketingContent(doc) {
  const r=doc.report;
  const evidence=new Map(doc.evidence.map(e=>[e.id,e]));
  return '<p class="date">'+safe(marketingKinds[doc.kind])+' · '+safe(formatDate(doc.created_at))+' · Профиль v'+doc.profile_version+'</p>'
    + (doc.profile_version!==state.business.profile_version?'<p class="notice">Профиль компании изменился после подготовки. Проверьте актуальность материала.</p>':'')
    + '<p class="post-text">'+safe(r.summary)+'</p>'
    + r.sections.map(s=>'<section class="post-sources"><small>'+safe(marketingLabels[s.kind])+'</small><h3>'+safe(s.heading)+'</h3><p class="post-text">'+safe(s.text)+'</p><p>'+safe(s.source_ids.map(id=>evidence.get(id)?.name||id).join(' · '))+'</p></section>').join('')
    + (r.scenes.length?'<h3>Сценарий · '+r.scenes.reduce((n,s)=>n+s.seconds,0)+' секунд</h3><p>Это сценарий, не готовый видеофайл.</p>'+r.scenes.map((s,i)=>'<section class="post-sources"><h4>Кадр '+(i+1)+' · '+s.seconds+' с</h4><p>'+safe(s.visual)+'</p><p><strong>Речь:</strong> '+safe(s.voiceover||'Без речи')+'</p><p><strong>Надпись:</strong> '+safe(s.screen_text||'Без надписи')+'</p></section>').join(''):'')
    + '<h3>Следующие шаги</h3><ol>'+r.next_steps.map(v=>'<li>'+safe(v)+'</li>').join('')+'</ol>'
    + (r.measurement_plan.length?'<h3>План измерений</h3><ul>'+r.measurement_plan.map(v=>'<li>'+safe(v)+'</li>').join('')+'</ul>':'')
    + (r.warnings.length?'<h3>Ограничения</h3><ul>'+r.warnings.map(v=>'<li>'+safe(v)+'</li>').join('')+'</ul>':'')
    + '<h3>Источники и выдержки</h3>'+doc.evidence.map(e=>'<details class="post-sources"><summary>'+safe(e.name)+'</summary><p class="post-text">'+safe(e.url||'Материал компании')+'</p><p>Получено: '+safe(formatDate(e.captured_at))+'</p><p class="post-text">'+safe(e.excerpt)+'</p></details>').join('');
}
function showMarketing(doc) {
  marketingSelection={business:businessId,doc};
  showDialog(dialogHeading(doc.report.title,'Материал AI. Перед использованием проверьте факты и предложения.')+marketingContent(doc)
    +button('Скачать материал','download-marketing','secondary'));
}
function updateNavigation() {
  document.querySelectorAll("nav [data-view], [data-admin-entry]").forEach((button) => {
    if (button.dataset.view === view) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });
  syncBackButton();
}
function showPageState(error = null) {
  disposeAdmin();
  disposeStudio();
  updateNavigation();
  root.setAttribute("aria-busy", error ? "false" : "true");
  root.dataset.screen = error ? "error" : "loading";
  root.dataset.business = "";
  root.dataset.requestedScreen = view;
  const company = view === "admin" ? "Рабочее пространство" : state.businesses.find(entry => entry.id === businessId)?.name || "Контент-студия";
  const message = error ? '<section class="notice navigation-error" role="alert"><h2>Раздел не загрузился</h2><p>'
    + safe(error.message) + '</p>' + (!demo ? '<p>Если связь не восстанавливается, закройте студию, отправьте боту <strong>/menu</strong> и откройте её по новой кнопке. Старая ссылка могла перестать работать.</p>' : '')
    + button("Повторить загрузку", "refresh", "primary", "refresh") + '</section>'
    : '<div class="loading" role="status"><span class="spinner" aria-hidden="true"></span>Загружаем раздел…</div>'
      + '<p class="loading-hint">Можно перейти в другой раздел, пока идёт загрузка.</p>';
  root.innerHTML = headline(company, viewTitles[view], error ? "" : view === "admin" ? "Проверяем права и загружаем управление." : "Получаем актуальные данные компании.") + message;
  applyAccess();
}
function render() {
  disposeAdmin();
  disposeStudio();
  const b = state.business;
  workspace.replaceChildren(...state.businesses.map((entry) => new Option(entry.name, entry.id)));
  workspace.disabled = !b || view === "admin";
  if (!b) workspace.append(new Option("Нет бизнеса", ""));
  else workspace.value = b.id;
  updateNavigation();
  root.setAttribute("aria-busy", "false");
  root.dataset.business = view === "admin" ? "" : b?.id || "";
  delete root.dataset.requestedScreen;
  const nextScreen = view === "admin" ? "admin" : b ? view : "empty";
  const screenChanged = root.dataset.screen !== nextScreen;
  root.dataset.screen = nextScreen;
  syncBackButton();
  if (view === "admin") {
    if (!canAdmin()) {
      root.innerHTML = headline("Рабочее пространство", "Доступ ограничен", "Администрирование доступно владельцу и назначенным администраторам. Войдите через бота под аккаунтом с такими правами.")
        + '<button class="button secondary" type="button" data-view="overview">Вернуться в студию</button>';
    } else if (!window.TirazhAdmin) {
      root.innerHTML = headline("Рабочее пространство", "Панель не загрузилась", "Обновите страницу. Если ошибка повторится, проверьте, что обновлены все файлы админ-панели.")
        + button("Повторить загрузку", "refresh", "secondary");
    } else {
      adminController = window.TirazhAdmin.mount(root, {
        api, toast: notify, demo, isOwner: canAdmin(), role: currentAccess().role,
        navigate: async (next, selectedId = "") => {
          if (!views.has(next) || next === "admin") return;
          ++postRequest;
          dialog.close();
          businessId = selectedId;
          searchQuery = ""; calendarMonth = ""; selectedDay = "";
          return navigate(next);
        },
      });
    }
  } else if (!b) {
    root.innerHTML = !canWrite() ? headline("Рабочее пространство", "Пока нет материалов", "Команда ещё не добавила компанию для просмотра.")
      : headline("Первый шаг", "Создайте бизнес", "Добавьте карточку, чтобы начать работу с контентом.")
      + '<div class="empty">Понадобятся описание бизнеса и канал Telegram.<br>'
      + button("Создать бизнес", "new-business", "primary", "plus") + button("Архив компаний", "business-archive", "secondary") + '</div>';
  } else if (view === 'studio') {
    if (!window.TirazhStudio) root.innerHTML = headline(b.name, 'Студия не загрузилась', 'Обновите страницу и проверьте, что все файлы новой версии установлены.') + button('Обновить', 'refresh', 'secondary');
    else studioController = window.TirazhStudio.mount(root, {
      api, navigate, toast: notify, demo, canWrite: canWrite(), canAdmin: canAdmin(), business: b, sources: state.sources,
      openPost: openStudioPost, openAsset: openStudioAsset,
    });
  } else {
    root.innerHTML = {overview, content: contentView, work: workView, reports: reportView, business: businessView}[view]();
  }
  applyAccess();
  if (screenChanged && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    root.animate?.([{opacity: .65, transform: "translateY(5px)"}, {opacity: 1, transform: "none"}],
      {duration: 210, easing: "ease-out"});
  }
  void loadImages(root);
}
function postQuery(page) {
  return new URLSearchParams({page: String(page), ...(statusFilter ? {status: statusFilter} : {}), ...(searchQuery ? {search: searchQuery} : {})});
}
async function loadPage({transition = false} = {}) {
  const epoch = ++pageRequest;
  const id = businessId;
  const screen = view;
  const current = () => epoch === pageRequest && id === businessId && screen === view;
  if (transition) showPageState();
  if (!id || screen === "admin" || screen === 'studio') {
    render();
    await adminController?.ready;
    await studioController?.ready;
    return current();
  }
  try {
    if (screen === "content") {
      if (contentLayout === "calendar") {
        if (!calendarMonth) calendarMonth = dayKey(new Date()).slice(0, 7);
        if (!selectedDay || !selectedDay.startsWith(calendarMonth)) selectedDay = calendarMonth + "-01";
        const result = await api("/business/" + path(id) + "/calendar?month=" + path(calendarMonth));
        if (!current()) return false;
        calendarData = result;
      } else {
        const result = await api("/business/" + path(id) + "/posts?" + postQuery(0));
        if (!current()) return false;
        content = {...result, page: 0};
      }
    }
    if (screen === "work") {
      const [result, history] = await Promise.all([api("/business/" + path(id) + "/control"), api("/business/" + path(id) + "/history")]);
      if (!current()) return false;
      controls = result;
      conversation = history.items;
    }
    if (screen === "reports") {
      const result = await api("/business/" + path(id) + "/report");
      if (!current()) return false;
      report = result;
    }
    if (!current()) return false;
    render();
    return true;
  } catch (error) { if (!current()) return false; if (transition) showPageState(error); throw error; }
}
async function refresh({transition = false} = {}) {
  const epoch = ++stateRequest;
  // Invalidate page responses immediately, including while the new state is in flight.
  ++pageRequest;
  if (transition) showPageState();
  try {
    const result = await api("/state" + (businessId ? "?business=" + path(businessId) : ""));
    if (epoch !== stateRequest) return false;
    if (!Array.isArray(result?.businesses)) throw new Error("Не удалось прочитать данные приложения. Откройте студию по новой кнопке в меню бота.");
    if (!demo && result.runtime_mode !== "live") throw new Error("Рабочий сервер не подтвердил режим live. Обратитесь к администратору.");
    state = result;
    applyAccess();
    businessId = state.business?.id || "";
    persistDemo();
    return await loadPage();
  } catch (error) { if (epoch !== stateRequest) return false; if (transition) showPageState(error); throw error; }
}
async function navigate(next, filter = "") {
  if (!views.has(next)) return;
  if (next === "admin" && !canAdmin()) {
    notify("Администрирование доступно владельцу и назначенным администраторам.");
    session.navigateHash(view);
    return false;
  }
  view = next;
  ++postRequest;
  dialog.close();
  disposePassport();
  statusFilter = filter;
  selectionFeedback();
  session.navigateHash(next);
  root.focus({preventScroll: true});
  window.scrollTo({top: 0, behavior: "instant"});
  if (!await refresh({transition: true})) return;
}
function showDialog(html) {
  ++dialogVersion;
  disposePassport();
  dialogBody.innerHTML = html;
  accessRules.apply(dialogBody, currentAccess());
  if (!dialog.open) dialog.showModal();
  syncBackButton();
  void loadImages(dialogBody);
}
function dialogHeading(title, detail = "") {
  return '<h2 id="dialog-title">' + safe(title) + '</h2>' + (detail ? '<p>' + safe(detail) + '</p>' : "");
}
function formField(label, name, kind, options = "") {
  const tag = kind === "textarea" ? '<textarea name="' + name + '" required ' + options + '></textarea>'
    : '<input name="' + name + '" type="' + kind + '" required ' + options + '>';
  return '<label class="form-row"><span>' + safe(label) + '</span>' + tag + '</label>';
}
function openForm(action, title, detail, fields, submit, id = businessId, revision = 0, secondarySubmit = '') {
  requireWrite();
  showDialog(dialogHeading(title, detail) + '<form data-write data-form="' + action + '" data-id="' + safe(id)
    + '" data-revision="' + revision + '">' + fields
    + '<p class="form-error" id="form-error" role="alert"></p><div class="dialog-actions">'
    + '<button class="button primary" type="submit">' + safe(submit) + '</button>'
    + (secondarySubmit ? '<button class="button secondary" type="submit" data-submit-intent="publish">' + safe(secondarySubmit) + '</button>' : '')
    + button("Отмена", "close", "secondary") + '</div></form>');
  const form = dialogBody.querySelector('form');
  if (!demo && ['manual-post','visual','manual-profile','source','prepare','automation'].includes(action)) attachFormSave(form);
}
function attachFormSave(form) {
  const status = document.createElement('p'); status.className = 'manual-hint'; status.dataset.draftStatus = '1';
  status.setAttribute('aria-live','polite'); form.append(status);
  const record = {revision:0, chain:Promise.resolve(), active:true, touched:false, loaded:false};
  formSaves.set(form, record);
  record.url = '/business/' + path(form.dataset.id) + '/form-draft/' + path(form.dataset.form);
  record.ready = api(record.url).then(saved => {
    record.revision = saved.revision; record.loaded = true;
    if (saved.data && !record.touched && form.isConnected) {
      if (saved.data.context_revision && saved.data.context_revision !== Number(form.dataset.revision || 0)) {
        status.textContent='Сохранённая форма относится к прежней версии. Актуальные поля оставлены без изменений.'; return;
      }
      for(const [name,value] of Object.entries(saved.data.fields || {})) {
        const field=form.elements[name]; if(!field || field.type==='file')continue;
        if(field.type==='checkbox')field.checked=value==='on';else field.value=value;
      }
      if (form.elements.text_only) { form.elements.text_only.checked = saved.data.text_only === true; syncPostFormat(form); }
      for (const name of ['text','request','scheduled_at']) if (form.elements[name] && saved.data[name]) form.elements[name].value = saved.data[name];
      for (const [property,key] of [['assetId','asset_id'],['requestId','request_id'],['imageCaption','image_caption'],['imageRequestId','image_request_id'],['imageRequestText','image_request_text']]) {
        if (saved.data[key]) form.dataset[property] = saved.data[key];
      }
      const preview = form.querySelector('.manual-image-preview');
      if (preview && saved.data.asset_id) { preview.innerHTML=postArt({business_id:form.dataset.id,image_asset_id:saved.data.asset_id});preview.hidden=false;void loadImages(preview); }
      const counter = form.querySelector('.manual-text-count');
      if (counter) counter.textContent = (form.elements.text?.value.length || 0) + ' / 900';
      status.textContent='Черновик восстановлен. Невыгруженный файл нужно выбрать заново.';
    } else status.textContent='Текст автоматически сохраняется на сервере.';
  }).catch(() => { status.textContent='Автосохранение недоступно. Не закрывайте форму до сохранения поста.'; });
}
function saveForm(form, {clear=false}={}) {
  const record=formSaves.get(form);
  if (!record || !record.active || (!record.touched && !clear)) return Promise.resolve();
  clearTimeout(record.timer);
  if (clear) record.active=false;
  record.chain=record.chain.catch(()=>{}).then(async()=>{
    await record.ready;
    if (!record.loaded) throw new Error('Автосохранение не подключено.');
    const data=clear ? null : {
      fields:Object.fromEntries([...form.elements].filter(field=>['description','products','audience','tone','constraints','request','kind','value','enabled','interval_hours','first_run_at'].includes(field.name)).map(field=>[field.name,field.type==='checkbox'?(field.checked?'on':''):field.value])),
      context_revision:Number(form.dataset.revision||0),
      text_only:form.elements.text_only?.checked===true, text:form.elements.text?.value||'', request:form.elements.request?.value||'', scheduled_at:form.elements.scheduled_at?.value||'',
      asset_id:form.dataset.assetId||'', request_id:form.dataset.requestId||'', image_caption:form.dataset.imageCaption||'',
      image_request_id:form.dataset.imageRequestId||'',image_request_text:form.dataset.imageRequestText||'',
    };
    const saved=await api(record.url,{revision:record.revision,data}); record.revision=saved.revision;
    const status=form.querySelector('[data-draft-status]'); if(status)status.textContent=clear?'Черновик перенесён в пост.':'Черновик сохранён на сервере.';
  }).catch(error=>{const status=form.querySelector('[data-draft-status]');if(status)status.textContent='Автосохранение: '+error.message; if(!form.isConnected)notify('Черновик формы не сохранён: '+error.message);});
  return record.chain;
}
dialog.addEventListener('close',()=>{const form=dialogBody.querySelector('form');if(form)void saveForm(form);});
function knowledgeResults(result) {
  if (result?.preview) return '<p class="notice">В предпросмотре документы не индексируются. Настоящий поиск доступен в рабочей студии.</p>';
  if (!Array.isArray(result?.items)) throw new Error("Не удалось прочитать результаты поиска. Повторите запрос.");
  if (!result.items.length) return '<p class="dialog-desc">Подходящих фрагментов нет. Уточните формулировку или добавьте документ с нужным условием.</p>';
  return '<p class="dialog-desc">Фрагменты исходных документов. Проверьте полный пункт перед использованием; это ещё не ответ AI.</p>'
    + result.items.slice(0, 6).map(hit => '<article class="post-sources"><h3>' + safe(hit.source_name || 'Документ')
      + '</h3><p class="post-text">' + safe(hit.text) + '</p><details><summary>Ссылка на источник</summary><p>Источник: '
      + safe(hit.source_id) + '</p><p>Фрагмент: ' + safe(hit.chunk_id) + '</p></details></article>').join('');
}
function showPost(post, {publishNow = false} = {}) {
  if (post.business_id !== businessId) { notify("Пост относится к другой компании. Переключитесь на неё, чтобы продолжить."); return; }
  const attrs = 'data-id="' + safe(post.id) + '" data-revision="' + post.revision + '"';
  const staleProfile = post.profile_version !== state.business.profile_version;
  const staleChannel = post.channel_id !== state.business.channel_id;
  const canApprove = post.status === "review" && post.scheduled_at && new Date(post.scheduled_at) > new Date()
    && !staleProfile && !staleChannel;
  const canPublishNow = canWrite() && ['review', 'approved'].includes(post.status) && Boolean(state.business.channel_id)
    && !staleProfile && !staleChannel && state.business.profile_confirmed;
  const confirmation = publishNow && canPublishNow;
  let actions = "";
  if (confirmation) {
    actions += button('Опубликовать сейчас · версия ' + post.revision, 'confirm-publish-now', 'primary', 'telegram', attrs + (post.image_asset_id ? ' disabled data-requires-image' : ''));
    actions += button('Вернуться к проверке', 'open-post', 'secondary', '', attrs);
  } else if (editable.has(post.status)) {
    if (canPublishNow) actions += button('Опубликовать сейчас', 'review-publish-now', 'primary', 'telegram', attrs);
    if (canApprove) actions += button("Согласовать версию " + post.revision, "approve", "primary", "check", attrs + (demo || !post.image_asset_id ? "" : ' disabled data-requires-image'));
    actions += button("Текст и время", "edit-post", "secondary", "calendar", attrs);
    actions += button("Правка текста AI", "revise-text", "secondary", "spark", attrs);
    if (post.image_asset_id) actions += button("Убрать изображение", "remove-post-image", "secondary", "", attrs);
    actions += button(post.image_asset_id ? "Заменить изображение" : "Добавить изображение", "replace-image", "secondary", "image", attrs);
    actions += button("Правка изображения AI", "revise-image", "secondary", "spark", attrs);
    if (staleProfile) actions += button("Проверил по новому профилю", "refresh-context", "secondary", "check", attrs);
    if (["review", "approved"].includes(post.status)) actions += button("Отклонить", "reject", "secondary danger", "", attrs);
  }
  const text = !canWrite() ? accessRules.reason : canApprove ? "Согласование относится к этой версии: тексту, изображению, каналу и времени."
    : post.status === "review" ? "Проверьте материал и опубликуйте сейчас или выберите будущее время для согласования." : "Любая правка снимает прежнее согласование.";
  const link = /^https:\/\/t\.me\//.test(post.message_url || "")
    ? '<a class="text-button" target="_blank" rel="noopener noreferrer" href="' + safe(post.message_url)
      + '">Открыть публикацию ' + icon("arrow") + '</a>' : "";
  showDialog(dialogHeading(confirmation ? 'Опубликовать сейчас?' : "Проверка публикации") + '<div class="publication-target">' + icon("telegram") + '<div><strong>Telegram · '
    + safe(post.channel_id || 'Канал не выбран') + '</strong><span>' + (confirmation ? 'Сейчас' : safe(formatDate(post.scheduled_at))) + ' · '
    + safe(state.business.timezone) + '</span></div></div>' + postArt(post, "preview-art") + '<div class="post-details">'
    + statusLabel(post.status) + '<span class="date">Версия ' + post.revision + ' · Профиль v' + (post.profile_version ?? '—')
    + '</span>' + (post.content_origin === 'manual' ? '<span class="date">Создан вручную</span>' : '') + '</div><p class="post-text">' + safe(post.text) + '</p>'
    + (confirmation ? '<div class="publish-now-summary"><strong>Проверяется версия ' + post.revision + '</strong>Вы согласуете показанные текст, изображение и канал на отправку сейчас. Прежнее время заменится текущим; появится новая версия с тем же содержимым. Результат отправки нужно дождаться отдельно.</div>' : '')
    + (confirmation && state.business.publications_paused ? '<p class="notice">Публикации компании на паузе. Возобновите отправку в разделе «AI-диалог», затем вернитесь к проверке.</p>' : '')
    + (staleProfile ? '<div class="notice approval-warning">Профиль бизнеса изменился. Проверьте факты и обновите контекст перед согласованием.</div>' : '')
    + (staleChannel ? '<div class="notice approval-warning">Канал изменился. Создайте новый черновик для текущего канала.</div>' + (state.business.channel_id ? button('Привязать к текущему каналу', 'assign-channel', 'secondary', '', 'data-id="'+safe(post.id)+'" data-revision="'+post.revision+'"') : '') : '')
    + ((post.warnings || []).length ? '<div class="notice approval-warning"><strong>Перед публикацией</strong><ul>'
      + post.warnings.map(w => '<li>' + safe(w) + '</li>').join('') + '</ul></div>' : '')
    + '<details class="post-sources"><summary>Источники фактов · ' + (post.used_source_ids || []).length + '</summary><ul>'
    + (post.used_source_ids || []).map(id => '<li>' + safe(state.sources.find(s => s.id === id)?.name || id) + '</li>').join('') + '</ul></details>'
    + '<div data-fact-passport></div>'
    + '<p class="dialog-desc">' + safe(post.last_error || text) + '</p>'
    + (post.status === 'delivery_unknown' ? '<div class="notice">Сначала проверьте канал и уточните доставку в Telegram-боте. Автоматического повтора нет.</div>' : '')
    + link + '<p class="form-error" id="form-error" role="alert"></p><div class="dialog-actions">'
    + (['approved', 'publishing', 'published', 'failed', 'delivery_unknown'].includes(post.status) ? button('Обновить статус', 'open-post', 'secondary', 'refresh', attrs) : '')
    + button("История и сравнение версий", "post-revisions", "secondary", "", attrs)
    + (post.image_asset_id ? button("Скачать изображение", "download-image", "secondary", "image", demo ? "" : 'disabled data-requires-image') : "")
    + actions + '</div>');
  postReview = {post: {...post}, id: post.id, revision: post.revision, business: businessId, version: dialogVersion, confirmation};
  const passport = dialogBody.querySelector('[data-fact-passport]');
  if (passport && window.TirazhStudio?.mountPassport) passportController = window.TirazhStudio.mountPassport(passport, {
    api, businessId, post: {...post}, canWrite: canWrite(), demo, toast: notify,
  });
  if (demo && post.image_asset_id) {
    const image = dialogBody.querySelector('.preview-art img'), version = dialogVersion;
    const ready = () => {
      if (!dialog.open || version !== dialogVersion || !reviewedImageReady(post)) return;
      dialogBody.querySelectorAll('[data-requires-image]').forEach(control => {
        if (!accessRules.requiresWrite(control.dataset.action) || canWrite()) control.disabled = false;
      });
    };
    image?.addEventListener('load', ready, {once: true});
    if (image?.decode) void image.decode().then(ready).catch(() => {});
    ready();
  }
}
function reviewedImageReady(post) {
  if (!post.image_asset_id) return true;
  const image = dialogBody.querySelector('.preview-art img');
  return Boolean(image && image.naturalWidth > 0 && image.naturalHeight > 0 && image.complete !== false);
}
async function publishReviewedPost(id, revision) {
  requireWrite();
  const review = postReview;
  if (!review?.confirmation || !dialog.open || review.version !== dialogVersion || review.business !== businessId
      || review.id !== id || review.revision !== revision) throw new Error('Откройте проверку актуальной версии поста.');
  if (!reviewedImageReady(review.post)) throw new Error('Дождитесь загрузки изображения и проверьте его перед отправкой.');
  const key = id + ':' + revision;
  if (publishingReviews.has(key)) return;
  publishingReviews.add(key);
  try {
    const result = await api('/post/' + path(id) + '/publish-now', {revision});
    if (postReview !== review || !dialog.open || review.version !== dialogVersion || businessId !== review.business) return;
    showPost(result);
    notify(result.status === 'published' ? (demo ? 'Демо: публикация имитирована.' : 'Пост опубликован.')
      : ['approved', 'publishing'].includes(result.status) ? 'Публикация согласована на сейчас. Дождитесь отправки и обновите статус.'
      : result.status === 'delivery_unknown' ? 'Доставка не подтверждена. Проверьте канал; повторная отправка не запускалась.'
      : 'Отправка не подтверждена. Проверьте статус и сообщение в карточке.');
  } catch (error) {
    if (postReview === review && dialog.open && review.version === dialogVersion && businessId === review.business) throw error;
  } finally { publishingReviews.delete(key); }
}

function visualStudioCard() {
  const local = state.capabilities?.image_local;
  return '<section class="visual-studio panel"><div><p class="eyebrow">'
    + (local ? 'FLUX · НА ВАШЕМ ПК' : 'ГЕНЕРАЦИЯ ИЗОБРАЖЕНИЙ')
    + '</p><h2>Опишите идею — получите картинку</h2><p>Пишите по-русски. AI подберёт сцену, композицию и свет'
    + (local ? ', а локальный FLUX создаст изображение.' : ' и подготовит изображение.')
    + ' Можно скачать результат или использовать его в посте.</p></div><div class="press-actions">'
    + button("Создать изображение", "new-visual", "primary", "image")
    + button("Мои изображения", "visual-gallery", "secondary")
    + button('Собрать видео','new-video','secondary')+button('Мои видео','videos','secondary')+'</div></section>';
}
function studioEntryCard() {
  return '<section class="studio-entry"><div><p class="eyebrow">ИСТОЧНИКИ → СЕРИЯ → ПРОВЕРКА</p><h2>Материалы и кампании</h2>'
    + '<p>Сохраните свою заметку или идею из браузера. Подготовьте серию постов и проверьте каждое утверждение по источнику.</p></div>'
    + '<button type="button" class="button secondary" data-view="studio">Открыть студию ' + icon('arrow') + '</button></section>';
}
async function openStudioPost(id) {
  const company = businessId, page = pageRequest, epoch = ++postRequest;
  const post = await api('/post/' + path(id));
  if (page === pageRequest && epoch === postRequest && company === businessId && post.business_id === company) showPost(post);
}
async function openStudioAsset(asset) {
  if (!asset?.asset_id || view !== 'studio') return;
  showDialog(dialogHeading(asset.format === 'story' ? 'Вертикальная карточка' : 'Карточка серии', 'Файл для версии ' + asset.revision + '. Проверьте текст и оформление перед использованием.')
    + postArt({business_id: businessId, image_asset_id: asset.asset_id}, 'preview-art')
    + '<div class="dialog-actions">' + button('Скачать PNG', 'download-image', 'primary', 'image', 'disabled data-requires-image')
    + button('Закрыть', 'close', 'secondary') + '</div>');
}
function showVisual(visual) {
  if (visual.asset.business_id !== businessId) throw new Error("Изображение относится к другой компании.");
  visualDrafts.set(visual.asset.id, visual);
  showDialog(dialogHeading("Изображение готово", "Сохранено в «Моих изображениях». Публикация требует отдельного согласования.")
    + postArt({business_id: businessId, image_asset_id: visual.asset.id}, "preview-art")
    + '<p class="post-text">' + safe(visual.request) + '</p>'
    + '<details><summary>Как AI понял идею</summary><p class="post-text">' + safe(visual.draft.image_brief) + '</p></details>'
    + (visual.draft.warnings.length ? '<p class="notice">' + visual.draft.warnings.map(safe).join('<br>') + '</p>' : '')
    + '<div class="dialog-actions">'
    + button("Скачать изображение", "download-image", "secondary", "image", 'disabled data-requires-image')
    + button("Создать пост с картинкой", "visual-post", "primary", "plus", 'data-id="' + safe(visual.asset.id) + '"')
    + button(visual.asset.archived ? 'Восстановить в галерею' : 'Перенести в архив', 'archive-visual', 'secondary', '', 'data-id="'+safe(visual.asset.id)+'"')
    + button("Другая идея", "new-visual", "secondary", "spark") + button("Закрыть", "close", "secondary") + '</div>');
}
function editableDate(value) {
  if (!value) return "";
  const when = new Date(value);
  return new Date(when - when.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}
async function watchJob(job, business, {openReview = false} = {}) {
  const watch = ++watchedJob;
  const originPage = pageRequest;
  for (let index = 0; index < 25; index++) {
    if (watch !== watchedJob || businessId !== business) return;
    if (job.status === "done") {
      if (businessId !== business || watch !== watchedJob) return;
      if (openReview && originPage === pageRequest && !dialog.open) {
        await navigate('content', 'review');
        const readyPage = pageRequest;
        try {
          const result = await api('/studio/business/' + path(business) + '/jobs/' + path(job.id));
          if (watch !== watchedJob || businessId !== business || view !== 'content' || pageRequest !== readyPage || dialog.open) return;
          if (result.post_ids?.length === 1) await openStudioPost(result.post_ids[0]);
          else if (result.post_ids?.length) showDialog(dialogHeading('Черновики готовы', 'Откройте каждый пост, проверьте текст и изображение. «Опубликовать сейчас» доступно после этой проверки.')
            + '<div class="dialog-actions">' + result.post_ids.map((id, index) => button('Проверить пост ' + (index + 1), 'open-post', 'secondary', '', 'data-id="' + safe(id) + '"')).join('') + '</div>');
        } catch { if (businessId === business && pageRequest === readyPage) notify('Черновики готовы. Откройте их в списке постов.'); }
      } else if (originPage === pageRequest && !dialog.open) await refresh();
      if (businessId === business && watch === watchedJob) notify('Черновики готовы. Проверьте материал перед публикацией.');
      return;
    }
    if (job.status === "failed") { notify(job.error || "Подготовка не завершилась."); return; }
    if (job.status === 'cancelled') { notify('Подготовка отменена.'); return; }
    await new Promise((resolve) => setTimeout(resolve, 3500));
    try { job = await api("/job/" + path(job.id)); }
    catch { notify("Проверьте статус подготовки в чате бота."); return; }
  }
  notify("Задание в работе. Бот сообщит о результате.");
}
async function queuedVisual(business, payload, progress) {
  let job = await api('/business/' + path(business) + '/visual-jobs', payload);
  notify('Задание сохранено. Можно закрыть студию: результат останется в «Моих изображениях», статус — в «Задачах».');
  for (let count = 0; count < 240; count++) {
    if (job.status === 'done' && job.visual_result) return job.visual_result;
    if (['failed','cancelled'].includes(job.status)) throw new Error(job.error || 'Задание отменено.');
    if (business !== businessId) throw new Error('Генерация продолжится. Откройте «Мои изображения» исходной компании.');
    if (progress?.isConnected) progress.textContent = job.status === 'pending' ? 'Изображение в очереди. Ожидающее задание можно отменить в разделе «Задачи».' : 'Изображение создаётся: ' + (stageLabels[job.stage] || job.stage);
    await new Promise(resolve => setTimeout(resolve, 2500));
    try { job = await api('/job/' + path(job.id)); }
    catch { throw new Error('Не удалось получить статус. Задание сохранено: проверьте «Задачи» или «Мои изображения».'); }
  }
  throw new Error('Задание ещё выполняется. Его статус сохранён в разделе «Задачи».');
}
document.addEventListener("click", async (event) => {
  const control = event.target.closest("[data-view], [data-action]");
  if (!control || control.disabled) return;
  event.preventDefault();
  if (control.dataset.view) {
    try { await navigate(control.dataset.view); } catch (error) { announceError(error); }
    return;
  }
  const {action, id, revision} = control.dataset;
  if (accessRules.requiresWrite(action) && !canWrite()) { notify(accessRules.reason); return; }
  if (action === "close") { dialog.close(); return; }
  if (action === "slide-prev" || action === "slide-next" || action === "slide-to") {
    switchSlide(control, action);
    return;
  }
  if (action === "show-workflow") {
    const heading = $("#press-workflow");
    heading.setAttribute("tabindex", "-1");
    heading.focus({preventScroll: true});
    heading.scrollIntoView();
    return;
  }
  if (action === "theme") {
    themeOverride = document.body.dataset.theme === "light" ? "dark" : "light";
    useTheme();
    selectionFeedback();
    return;
  }
  // Keep read-only recovery available; other actions must target the rendered business.
  if (action !== "refresh" && (root.dataset.business || "") !== businessId) { notify("Дождитесь загрузки выбранного бизнеса."); return; }
  control.disabled = true;
  try {
    if (action === "content-layout") {
      contentLayout = control.dataset.layout;
      if (contentLayout === "calendar" && !calendarMonth) { selectedDay = dayKey(new Date()); calendarMonth = selectedDay.slice(0, 7); }
      await loadPage({transition: true});
    } else if (action === "calendar-day") {
      selectedDay = control.dataset.date; render();
      root.querySelector('[data-date="' + selectedDay + '"]')?.focus({preventScroll:true});
    } else if (["calendar-prev", "calendar-next", "calendar-today"].includes(action)) {
      if (action === "calendar-today") { selectedDay = dayKey(new Date()); calendarMonth = selectedDay.slice(0, 7); }
      else {
        const [year, month] = calendarMonth.split("-").map(Number);
        const next = new Date(Date.UTC(year, month - 1 + (action === "calendar-next" ? 1 : -1), 1));
        calendarMonth = next.toISOString().slice(0, 7); selectedDay = calendarMonth + "-01";
      }
      await loadPage({transition: true});
    } else if (action === "clear-search") {
      searchQuery = ""; statusFilter = ""; await loadPage({transition: true});
    } else if (action === "reset-demo") {
      showDialog(dialogHeading("Сбросить демо?", "Созданные в этом браузере тестовые компании, посты, изображения и диалоги будут удалены. Откроются исходные примеры.")
        + '<div class="dialog-actions">' + button("Сбросить тестовые данные", "confirm-reset-demo", "primary") + button("Отмена", "close", "secondary") + '</div>');
    } else if (action === "confirm-reset-demo" && demo) {
      if (!preview.clear()) throw new Error("Браузер не разрешает очистить локальное хранилище.");
      location.reload();
    } else if (action === 'job-visual') {
      const job = await api('/job/' + path(id));
      if (!job.visual_result) throw new Error('Изображение ещё не готово.');
      showVisual(job.visual_result);
    } else if (action === 'retry-visual-job') {
      const requestId=control.dataset.requestId || (control.dataset.requestId=crypto.randomUUID());
      await api('/job/' + path(id) + '/retry-visual',{request_id:requestId});
      await refresh(); notify('Создано новое задание. Этот явный повтор расходует лимит генерации.');
    } else if (action === 'new-video') {
      const company=businessId;const result=await api('/business/'+path(company)+'/visuals');
      if(company!==businessId)return;
      if(!result.items.length)throw new Error('Сначала создайте изображения в студии.');
      const options=result.items.map(v=>'<option value="'+safe(v.asset.id)+'">'+safe(v.request.slice(0,80))+'</option>').join('');
      openForm('video','Видео из изображений','Сборка MP4 на сервере: до 6 кадров, без звука. Изображения сохранятся целиком. Сборка учитывается как одна операция в дневном лимите.',
        formField('Название ролика','title','text','maxlength="100"')
        +'<label class="form-row"><span>Формат</span><select name="format"><option value="portrait">Вертикальный 9:16</option><option value="square">Квадрат 1:1</option></select></label>'
        +'<label class="form-row"><span>Секунд на кадр</span><input name="seconds" type="number" min="2" max="10" value="5" required></label>'
        +Array.from({length:6},(_,i)=>'<label class="form-row"><span>Кадр '+(i+1)+(i?' — необязательно':'')+'</span><select name="frame'+i+'" '+(i?'':'required')+'><option value="">Выберите изображение</option>'+options+'</select></label><label class="form-row"><span>Подпись кадра '+(i+1)+'</span><input name="caption'+i+'" maxlength="80"></label>').join(''),'Собрать MP4');
    } else if (action === 'videos') {
      const company=businessId;const result=await api('/business/'+path(company)+'/videos');
      if(company!==businessId)return;
      videoDocuments.clear();result.items.forEach(v=>videoDocuments.set(v.asset.id,v));
      showDialog(dialogHeading('Мои видео','Последние 50 роликов текущей компании.')
        +(result.items.length?result.items.map(v=>'<article class="post-sources"><h3>'+safe(v.title)+'</h3><p>'+v.duration+' с · '+v.width+' × '+v.height+'</p>'+button('Посмотреть видео','open-video','secondary','','data-id="'+safe(v.asset.id)+'"')+'</article>').join(''):'<p>Видео пока нет. Нажмите «Собрать видео».</p>'));
    } else if (action === 'open-video') {
      const video=videoDocuments.get(id);if(!video)throw new Error('Откройте список видео заново.');await showVideo(video);
    } else if (action === 'download-video') {
      if(!videoURL)throw new Error('Видео ещё загружается.');
      const link=document.createElement('a');link.href=videoURL;link.download='studio-video.mp4';link.click();
    } else if (action === 'campaigns') {
      const company=businessId;const data=await api('/business/'+path(company)+'/campaigns?offset='+(Number(control.dataset.offset)||0));
      if(company===businessId)showCampaigns(data);
    } else if (action === 'new-campaign') {
      openForm('campaign','Новая UTM-ссылка','Метка связывает ссылку с кампанией. Само создание ссылки не включает сбор кликов.',
        formField('Название кампании','name','text','maxlength="120"')+formField('Публичная страница','url','url','maxlength="2000"')
        +formField('Источник, например telegram или vk','source','text','pattern="[a-zA-Z0-9_-]{1,80}" maxlength="80"')
        +formField('Метка кампании латиницей','campaign','text','pattern="[a-zA-Z0-9_-]{1,80}" maxlength="80"'),'Создать ссылку');
    } else if (action === 'new-lead') {
      if(campaignSelection?.business!==businessId)throw new Error('Откройте список обращений заново.');
      openForm('lead','Новое обращение','Укажите внутренний номер заявки или краткое название. Контактные и платёжные реквизиты не нужны; эти данные не передаются модели.',
        formField('Название или номер заявки','title','text','maxlength="160"')
        +'<label class="form-row"><span>Кампания</span><select name="campaign_id">'+campaignOptions(campaignSelection.data.campaigns)+'</select></label>'
        +'<label class="form-row"><span>Заметка</span><textarea name="note" maxlength="1000" rows="3"></textarea></label>','Добавить');
    } else if (action === 'edit-lead') {
      const lead=campaignSelection?.business===businessId&&campaignSelection.data.leads.find(l=>l.id===id);
      if(!lead)throw new Error('Откройте список обращений заново.');
      openForm('lead-edit','Статус обращения',lead.title,
        '<input type="hidden" name="lead_id" value="'+safe(lead.id)+'"><input type="hidden" name="revision" value="'+lead.revision+'">'
        +'<label class="form-row"><span>Статус</span><select name="stage">'+Object.entries(leadStages).map(([k,v])=>'<option value="'+k+'" '+(k===lead.stage?'selected':'')+'>'+v+'</option>').join('')+'</select></label>'
        +'<label class="form-row"><span>Заявленная сумма, ₽ — только для закрытой сделки</span><input name="amount" type="number" min="0" max="1000000000" step="0.01" value="'+lead.amount_kopecks/100+'" required></label>','Сохранить статус');
    } else if (action === 'new-marketing') {
      if(demo)throw new Error('Маркетинговые материалы доступны в рабочей студии.');
      openForm('marketing','Подготовить маркетинговый материал','Используем подтверждённый профиль компании. Для сравнения укажите до трёх публичных страниц, по одной ссылке в строке.',
        '<label class="form-row"><span>Тип материала</span><select name="kind">'+Object.entries(marketingKinds).map(([k,v])=>'<option value="'+k+'">'+v+'</option>').join('')+'</select></label>'
        + '<label class="form-row"><span>Задача и ограничения</span><textarea name="request" maxlength="4000" required rows="4" placeholder="Цель, аудитория, доступные ресурсы и период"></textarea></label>'
        + '<label class="form-row"><span>Страницы конкурентов — только для сравнения</span><textarea name="urls" maxlength="6002" rows="3" placeholder="https://example.com"></textarea></label>', 'Подготовить');
    } else if (action === 'marketing-history') {
      const company=businessId;
      const result=await api('/business/'+path(company)+'/marketing');
      if(company!==businessId)return;
      marketingHistory.clear();result.items.forEach(d=>marketingHistory.set(d.id,{company,doc:d}));
      showDialog(dialogHeading('Сохранённые материалы','Последние 50 документов текущей компании.')
        + (result.items.length?result.items.map(d=>'<details class="post-sources"><summary>'+safe(d.report.title)+'</summary>'+marketingContent(d)+button('Открыть и скачать','open-marketing','secondary','','data-id="'+safe(d.id)+'"')+'</details>').join(''):'<p>Материалов пока нет. Нажмите «Подготовить материал» в разделе «Маркетинг».</p>'));
    } else if (action === 'open-marketing') {
      const saved=marketingHistory.get(id);
      if(saved?.company!==businessId)throw new Error('Откройте список материалов заново.');
      showMarketing(saved.doc);
    } else if (action === 'download-marketing') {
      if(marketingSelection?.business!==businessId)throw new Error('Откройте материал текущей компании заново.');
      const d=marketingSelection.doc,r=d.report;
      const text=[r.title,'Материал AI · '+d.created_at+' · Профиль v'+d.profile_version,r.summary,...r.sections.map(s=>marketingLabels[s.kind]+' · '+s.heading+'\n'+s.text+'\nИсточники: '+s.source_ids.join(', ')),...r.scenes.map((s,i)=>'Кадр '+(i+1)+' ('+s.seconds+' с)\n'+s.visual+'\nРечь: '+s.voiceover+'\nНадпись: '+s.screen_text),
        'Следующие шаги',...r.next_steps,'План измерений',...r.measurement_plan,'Ограничения',...r.warnings,'Источники',...d.evidence.map(e=>e.id+' · '+e.name+' · '+(e.url||'материал компании')+'\n'+e.excerpt)].join('\n\n');
      const url=URL.createObjectURL(new Blob([text],{type:'text/plain;charset=utf-8'}));
      const link=document.createElement('a');link.href=url;link.download='marketing-'+d.kind+'.txt';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
    } else if (action === 'company-ai-limit') {
      const targetBusiness = businessId, targetPage = pageRequest;
      const usage=await api('/business/'+path(targetBusiness)+'/ai-limit');
      if (targetBusiness !== businessId || targetPage !== pageRequest) return;
      openForm('company-ai-limit','Лимит AI компании','Сегодня: '+usage.used_today+' операций. Сутки UTC. Это количество действий, не денежная стоимость. 0 останавливает новые AI-вызовы, пустое поле оставляет общий лимит.',
        '<label class="form-row"><span>Операций в сутки</span><input type="number" name="limit" min="0" max="10000" value="'+(usage.daily_limit??'')+'"></label>','Сохранить лимит',targetBusiness);
    } else if (action === 'api-keys') {
      const result=await api('/business/'+path(businessId)+'/api-keys');
      showDialog(dialogHeading('API-ключи компании', 'Доступ только к выбранной компании. Ключи показываются один раз; их можно отозвать.')
        + '<p class="post-text">Адрес API: '+safe(location.origin+'/mini/integration/v1')+'</p>'
        + result.items.map(key=>'<article class="post-sources"><h3>'+safe(key.name)+'</h3><p>'+safe(key.scopes.join(', '))+' · До '+safe(formatDate(key.expires_at))+'</p>'
          +(key.revoked_at?'<p>Отозван</p>':button('Отозвать','revoke-api-key','secondary','','data-id="'+safe(key.id)+'"'))+'</article>').join('')
        + button('Создать API-ключ','new-api-key','primary'));
    } else if (action === 'new-api-key') {
      openForm('api-key','Новый API-ключ','Ключ не сможет согласовывать или отправлять публикации.',
        formField('Название интеграции','name','text','maxlength="80"')
        + '<label class="form-row"><span>Доступ</span><select name="scope"><option value="read">Только чтение</option><option value="generate">Чтение и генерация</option><option value="leads">Чтение и приём обращений CRM</option></select></label>'
        + '<label class="form-row"><span>Срок в днях</span><input name="days" type="number" min="1" max="90" value="30" required></label>', 'Создать ключ');
    } else if (action === 'revoke-api-key') {
      await api('/business/'+path(businessId)+'/api-keys/'+path(id)+'/revoke',{});
      control.closest('article').querySelector('p').textContent='Ключ отозван';control.remove();notify('Доступ этого ключа закрыт.');
    } else if (action === 'post-revisions') {
      const result = await api('/post/' + path(id) + '/revisions');
      showDialog(dialogHeading('История публикации', 'Сравните версии текста, изображения, времени и канала. Любая правка требует нового согласования.')
        + result.items.map((item,index) => {
          const previous=result.items[index+1];
          const changes=previous ? [['text','Текст'],['image_asset_id','Изображение'],['scheduled_at','Время'],['channel_id','Канал'],['profile_version','Профиль']].filter(([key])=>item[key]!==previous[key]).map(([,label])=>label).join(', ') : 'Первоначальная версия';
          return '<details class="post-sources" '+(index===0?'open':'')+'><summary>Версия '+item.revision+' · '+safe(changes || 'Статус редактирования')+'</summary>'
            + '<p class="date">'+safe(formatDate(item.updated_at))+' · '+safe(item.channel_id || 'Без канала')+' · '+safe(formatDate(item.scheduled_at))+'</p>'
            + '<p class="post-text">'+safe(item.text)+'</p>'
            + (previous && item.text!==previous.text ? '<details><summary>Предыдущий текст</summary><p class="post-text">'+safe(previous.text)+'</p></details>' : '')
            + postArt(item)+'</details>';
        }).join(''));
    } else if (action === 'remove-post-image') {
      const post=await api('/post/'+path(id)+'/edit',{revision:Number(revision),remove_image:true});
      await refresh(); showPost(post); notify('Пост стал текстовым. Согласуйте новую версию.');
    } else if (action === 'assign-channel') {
      const post = await api('/post/' + path(id) + '/edit', {revision:Number(revision),channel_id:state.business.channel_id});
      await refresh(); if (post.business_id === businessId) showPost(post);
    } else if (action === "new-visual") {
      if (demo) throw new Error("Настоящая генерация изображений доступна в рабочей студии из меню бота.");
      if ([state.capabilities?.text_generation, state.capabilities?.image_generation].includes("unconfigured")) {
        throw new Error("Для этой функции подключите текстовый AI и генератор изображений.");
      }
      openForm("visual", "Создать изображение", "Опишите идею своими словами. AI сам подготовит промпт на английском; изображение создаст "
        + (state.capabilities?.image_local ? "локальный FLUX на вашем ПК." : "подключённая модель изображений.")
        + " Канал для этого не нужен.",
        formField("Что должно быть на картинке?", "request", "textarea", 'maxlength="4000" placeholder="Например: современный дом со стеклянным фасадом в сосновом лесу, мягкий утренний свет"')
        + '<p class="manual-hint">Можно описать сцену или тему поста. Учитываются материалы и стиль выбранной компании. Разбор идеи выполняет текстовый AI.</p>',
        "Сгенерировать изображение");
    } else if (action === "visual-gallery" || action === "visual-archive") {
      if (demo) throw new Error("Галерея сгенерированных изображений доступна в рабочей студии.");
      const requestedBusiness = businessId;
      const result = await api("/business/" + path(requestedBusiness) + "/visuals" + (action === "visual-archive" ? "?archived=true" : ""));
      if (businessId !== requestedBusiness) return;
      for (const visual of result.items) visualDrafts.set(visual.asset.id, visual);
      showDialog(dialogHeading(action === "visual-archive" ? "Архив изображений" : "Мои изображения", "Последние 30 изображений выбранной компании. Архив не удаляет файлы из существующих постов.")
        + button(action === "visual-archive" ? "Обычная галерея" : "Архив", action === "visual-archive" ? "visual-gallery" : "visual-archive", "secondary")
        + (result.items.length ? '<div class="visual-gallery">' + result.items.map(visual =>
          '<button type="button" class="visual-tile" data-action="open-visual" data-id="' + safe(visual.asset.id) + '">'
          + postArt({business_id: businessId, image_asset_id: visual.asset.id}) + '<span>' + safe(visual.request) + '</span></button>').join('') + '</div>'
          : '<p class="dialog-desc">Изображений пока нет. Опишите первую идею — она сохранится здесь после генерации.</p>')
        + '<div class="dialog-actions">' + button("Создать изображение", "new-visual", "primary", "image") + button("Закрыть", "close", "secondary") + '</div>');
    } else if (action === 'archive-visual') {
      const visual=visualDrafts.get(id); if(!visual)throw new Error('Откройте галерею заново.');
      const asset=await api('/asset/'+path(id)+'/archive',{archived:!visual.asset.archived});
      visual.asset=asset;showVisual(visual);notify(asset.archived?'Изображение перемещено в архив.':'Изображение восстановлено.');
    } else if (action === "open-visual") {
      const visual = visualDrafts.get(id);
      if (!visual) throw new Error("Откройте галерею ещё раз.");
      showVisual(visual);
    } else if (action === "visual-post") {
      const visual = visualDrafts.get(id);
      if (!visual || visual.asset.business_id !== businessId) throw new Error("Откройте изображение заново.");
      if (!state.business.profile_confirmed) {
        dialog.close(); await navigate("business");
        notify("Картинка сохранена. Для поста подтвердите профиль и подключите канал, затем выберите её в «Моих изображениях»."); return;
      }
      openForm("visual-post", "Пост с готовой картинкой", "Проверьте предложенный текст. Результат сохранится черновиком.",
        postArt({business_id: businessId, image_asset_id: id}, "preview-art")
        + '<label class="form-row"><span>Текст публикации</span><textarea name="text" required maxlength="900">' + safe(visual.draft.text)
        + '</textarea></label><input type="hidden" name="asset_id" value="' + safe(id) + '">', "Сохранить черновик");
    } else if (action === "generate-post-image") {
      const form = control.closest('form[data-form="manual-post"]');
      if (!form) return;
      await generateImageForForm(form, form.dataset.id);
    } else if (action === "manual-profile") {
      const b = state.business, profile = b.profile || {};
      openForm("manual-profile", "Профиль без AI", "Заполните сведения о компании. После сохранения проверьте и подтвердите профиль.",
        '<label class="form-row"><span>Что делает компания</span><textarea name="description" required maxlength="2000">' + safe(profile.description || '') + '</textarea></label>'
        + '<label class="form-row"><span>Продукты и услуги — по одному на строку</span><textarea name="products" maxlength="3000">' + safe((profile.products || []).join("\n")) + '</textarea></label>'
        + '<label class="form-row"><span>Для кого</span><input name="audience" maxlength="1000" value="' + safe(profile.audience || '') + '"></label>'
        + '<label class="form-row"><span>Тон общения</span><input name="tone" required maxlength="400" value="' + safe(profile.tone || 'Понятно и по делу') + '"></label>'
        + '<label class="form-row"><span>Правила бренда — до 20, по одному на строку</span><textarea name="constraints" maxlength="10000">' + safe((profile.constraints || []).join("\n")) + '</textarea></label>',
        "Сохранить профиль", b.id, b.profile_version);
    } else if (action === "replace-image") {
      openForm("replace-image", "Заменить изображение", "Выберите своё изображение. Будет создана новая версия поста, требующая согласования.",
        formField("Изображение PNG или JPEG", "image", "file", 'accept="image/png,image/jpeg"')
        + '<div class="manual-image-preview" hidden></div><p class="manual-hint">' + imageUploadHint() + '</p>',
        "Сохранить новую версию", id, Number(revision));
    } else if (action === "manual-post") {
      if (!state.business.profile_confirmed) {
        await navigate("business"); notify("Заполните и подтвердите профиль. Канал можно подключить позже, перед согласованием."); return;
      }
      openForm("manual-post", "Новый пост", "Напишите текст. Если своего изображения нет, AI создаст его по смыслу поста. Публикация требует отдельного согласования.",
        formField("Текст публикации", "text", "textarea", 'maxlength="900" placeholder="О чём расскажем аудитории?"')
        + '<span class="manual-text-count" aria-live="polite">0 / 900</span>'
        + '<label class="form-row"><span><input name="text_only" type="checkbox"> Только текст — без изображения и генерации</span></label><div data-image-fields>'
        + button("Сгенерировать по тексту поста", "generate-post-image", "secondary", "spark")
        + '<label class="form-row"><span>Или загрузите своё изображение — необязательно</span><input name="image" type="file" accept="image/png,image/jpeg"></label>'
        + '<div class="manual-image-preview" hidden></div><p class="manual-hint">' + imageUploadHint() + '</p>'
        + '<p class="manual-hint" data-image-progress aria-live="polite">Если файл не выбран, при сохранении изображение сгенерируется автоматически.</p></div>'
        + '<label class="form-row"><span>Дата и время (необязательно)</span><input name="scheduled_at" type="datetime-local"></label>'
        + '<p class="manual-hint">Ввод в часовом поясе устройства. Календарь покажет время в ' + safe(state.business.timezone) + '.</p>'
        + '<p class="manual-hint">«К публикации» сначала сохранит черновик и откроет проверку версии. Отправка выполняется отдельным подтверждением.</p>', "Сохранить черновик", businessId, 0, 'К публикации');
    } else if (action === "refresh") {
      if (await refresh({transition: true})) notify("Данные обновлены.");
    } else if (action === "retry-image") {
      const node = control.closest("[data-asset]");
      imageUrls.delete(node.dataset.asset);
      imageTypes.delete(node.dataset.asset);
      await loadImage(node);
    } else if (action === "download-image") {
      const image = dialogBody.querySelector(".preview-art img");
      if (!image?.src) throw new Error("Дождитесь загрузки изображения.");
      const download = document.createElement("a");
      const mime = imageTypes.get(image.closest("[data-asset]")?.dataset.asset);
      download.href = image.src;
      download.download = mime === "image/jpeg" || image.src.startsWith("data:image/jpeg") ? "post-image.jpg" : "post-image.png";
      document.body.append(download); download.click(); download.remove();
    } else if (action === "automation") {
      const b = state.business;
      openForm("automation", "Автоподготовка", "AI готовит материалы по расписанию. Каждый готовый пост ждёт отдельного согласования.",
        '<label class="checkbox-row"><input type="checkbox" name="enabled" ' + (b.automation_enabled ? 'checked' : '') + '> Включить автоподготовку</label>'
        + '<label class="form-row"><span>Поручение</span><textarea name="request" required maxlength="4000">'
        + safe(b.automation_request || 'Подготовь один полезный пост о бизнесе') + '</textarea></label>'
        + formField("Интервал, часов", "interval_hours", "number", 'min="1" max="720" value="' + (b.interval_hours || 24) + '"')
        + '<label class="form-row"><span>Первый запуск (часовой пояс устройства)</span><input name="first_run_at" type="datetime-local" value="'
        + editableDate(b.next_generation_at && new Date(b.next_generation_at) > new Date() ? b.next_generation_at : new Date(Date.now() + 3600000).toISOString()) + '"></label>', "Сохранить расписание");
    } else if (action === "toggle-pause") {
      await api("/business/" + path(businessId) + "/pause", {paused: !state.business.publications_paused});
      await refresh(); notify(state.business.publications_paused ? "Отправка публикаций приостановлена." : "Публикации возобновлены.");
    } else if (action === "cancel-job") {
      await api("/job/" + path(id) + "/cancel", {}); await refresh(); notify("Задание отменено.");
    } else if (action === "upload-pdf") {
      openForm("pdf", "PDF или Word", "PDF с текстовым слоем или DOCX, до 8 МБ. После загрузки соберите и подтвердите профиль.",
        formField("Документ", "file", "file", 'accept="application/pdf,.pdf,.docx"'), "Загрузить");
    } else if (action === "revise-text" || action === "revise-image") {
      openForm(action, action === "revise-text" ? "Доработать текст с AI" : "Доработать изображение",
        "Опишите изменения. Прежнее согласование сразу снимается; результат появится в новой версии.",
        formField("Комментарий для AI", "feedback", "textarea", 'maxlength="4000" placeholder="Например: сделай тон спокойнее, сохрани факты"'),
        "Подготовить новую версию", id, Number(revision));
    } else if (action === "refresh-context") {
      showPost(await api("/post/" + path(id) + "/refresh-context", {revision: Number(revision)}));
      await refresh();
    } else if (action === "new-post") {
      if (state.capabilities?.text_generation === "unconfigured" || state.capabilities?.image_generation === "unconfigured") {
        showDialog(dialogHeading("AI пока не подключён", "Администратору нужно проверить подключение модели. Можно сохранить материал вручную.")
          + '<div class="dialog-actions">' + button("Создать вручную", "manual-post", "primary", "plus") + button("Закрыть", "close", "secondary") + '</div>'); return;
      }
      if (!state.business.profile_confirmed) {
        await navigate("business"); notify("Подтвердите профиль, чтобы создать первый пост. Канал понадобится перед согласованием."); return;
      }
      openForm("prepare", "Пост с текстом и изображением", "Опишите тему. AI подготовит текст и подберёт сцену, затем генератор создаст картинку. Оба материала появятся в черновике.",
        formField("Задание для AI", "request", "textarea", 'maxlength="4000" placeholder="Например: два поста о стекле в архитектуре"')
        + '<p class="manual-hint">AI использует уместные эмодзи. Готовый текст и изображение нужно проверить.</p>'
        + '<label class="checkbox-row"><input type="checkbox" name="open_review" checked> Открыть проверку после генерации, если я остаюсь в этом разделе</label>',
        "Поставить в очередь");
    } else if (action === 'company-invite') {
      openForm('company-invite', 'Пригласить в эту компанию', 'Одноразовое приглашение действует 24 часа. Новый участник получит доступ только к выбранной компании.',
        '<label class="form-row"><span>Роль</span><select name="role"><option value="reviewer">Наблюдатель</option><option value="operator">Оператор</option></select></label>', 'Создать приглашение');
    } else if (action === 'company-team') {
      const targetBusiness = businessId, targetPage = pageRequest;
      const result = await api('/business/' + path(targetBusiness) + '/team');
      if (targetBusiness !== businessId || targetPage !== pageRequest) return;
      const members = result.items.filter(member => !['owner', 'admin'].includes(member.workspace_role) && !['owner', 'admin'].includes(member.role));
      if (!members.length) { notify('Нет участников для ограничения по компаниям. Владелец и администраторы имеют доступ ко всей студии.'); return; }
      openForm('company-team', 'Доступ к компании', '«Только назначенные» закрывает остальные компании, кроме ранее назначенных. Изменение прав отменяет прежние согласования участника. Права администраторов меняются в разделе «Команда» админ-панели.',
        '<label class="form-row"><span>Участник (Telegram ID)</span><select name="actor_id">' + members.map(m => '<option value="'+m.actor_id+'">'+m.actor_id+' · '+safe(m.workspace_role)+' · '+safe(m.scope)+' · '+safe(m.role)+'</option>').join('') + '</select></label>'
        + '<label class="form-row"><span>Область доступа</span><select name="scope"><option value="selected">Только назначенные компании</option><option value="all">Все компании, кроме явно закрытых</option></select></label>'
        + '<label class="form-row"><span>Эта компания</span><select name="role"><option value="reviewer">Только просмотр</option><option value="operator">Редактирование и согласование</option><option value="none">Нет доступа</option></select></label>', 'Сохранить права',targetBusiness);
    } else if (action === "business-archive") {
      if (demo) throw new Error("Архив доступен в рабочей студии.");
      const result = await api("/business-archive");
      showDialog(dialogHeading("Архив компаний", "После восстановления публикации остаются на паузе, автоподготовка отключена.")
        + result.items.map(b => '<p><strong>' + safe(b.name) + '</strong></p>'
          + (canAdmin() ? button("Восстановить", "restore-business", "secondary", "", 'data-id="'+safe(b.id)+'" data-name="'+safe(b.name)+'"') : '')).join('')
        + (!result.items.length ? '<p>Архив пуст.</p>' : '') + button("Закрыть", "close", "secondary"));
    } else if (action === "archive-business" || action === "restore-business") {
      const restoring = action === "restore-business", name = restoring ? control.dataset.name : state.business.name;
      openForm("business-archive", restoring ? "Восстановить компанию" : "Перенести компанию в архив",
        "Для подтверждения введите название: " + name,
        formField("Название компании", "confirmation", "text", 'maxlength="200"')
        + '<input type="hidden" name="archived" value="'+(!restoring)+'">', restoring ? "Восстановить" : "В архив", restoring ? id : businessId);
    } else if (action === "new-business") {
      openForm("business", "Новый бизнес", "Укажите название. Материалы можно добавить после создания.",
        formField("Название", "name", "text", 'maxlength="150" placeholder="Название компании"'), "Создать бизнес");
    } else if (action === "add-source") {
      openForm("source", "Добавить источник", "Используйте описание бизнеса или конечный URL публичной страницы.",
        '<label class="form-row"><span>Тип источника</span><select name="kind"><option value="text">Описание</option>'
        + '<option value="url">Страница сайта</option></select></label>'
        + formField("Материал", "value", "textarea", 'maxlength="16000"'), "Сохранить источник");
    } else if (action === "knowledge-search") {
      openForm("knowledge-search", "Поиск по документам", "Ищем только в материалах выбранной компании. Текст не отправляется в облачную модель.",
        formField("Что найти в документах?", "query", "textarea", 'maxlength="2000" placeholder="Например: срок уведомления о расторжении договора"')
        + '<section data-knowledge-results aria-live="polite" aria-busy="false"></section>', "Найти фрагменты");
    } else if (action === "channel") {
      openForm("channel", "Подключить канал", "Добавьте бота администратором канала с правом публикации.",
        formField("Канал", "value", "text", 'maxlength="128" placeholder="@channel или -100…"'), "Проверить канал");
    } else if (action === "analyze" || action === "confirm-profile") {
      if (action === "analyze" && state.capabilities?.text_generation === "unconfigured") {
        showDialog(dialogHeading("AI пока не подключён", "Заполните профиль вручную — это откроет работу с черновиками без обращения к модели.")
          + '<div class="dialog-actions">' + button("Заполнить профиль", "manual-profile", "primary") + button("Закрыть", "close", "secondary") + '</div>'); return;
      }
      if (action === "analyze") notify("AI изучает материалы. Это может занять несколько минут; дождитесь результата.");
      await api("/business/" + path(businessId) + "/profile/" + (action === "analyze" ? "analyze" : "confirm"),
        action === "analyze" ? {request_id: crypto.randomUUID()} : {revision: state.business.profile_version});
      await refresh();
      notify(action === "analyze" ? "Профиль готов к проверке." : "Профиль подтверждён.");
    } else if (action === "filter") {
      await navigate("content", control.dataset.status);
    } else if (action === "more") {
      const epoch = pageRequest;
      const next = content.page + 1;
      const result = await api("/business/" + path(businessId) + "/posts?" + postQuery(next));
      if (epoch !== pageRequest) return;
      content = {...result, items: content.items.concat(result.items), page: next};
      render();
    } else if (action === "open-post") {
      const epoch = ++postRequest;
      const post = await api("/post/" + path(id));
      if (epoch === postRequest && post.business_id === businessId) showPost(post);
    } else if (action === "edit-post") {
      const epoch = ++postRequest;
      const editingBusiness = businessId;
      const post = await api("/post/" + path(id));
      if (epoch !== postRequest || businessId !== editingBusiness || post.business_id !== editingBusiness) return;
      openForm("edit", "Текст и время", "Время указывается в часовом поясе вашего устройства. Правка создаёт новую версию.",
        '<label class="form-row"><span>Текст</span><textarea name="text" required maxlength="900">'
        + safe(post.text) + '</textarea></label>'
        + '<label class="form-row"><span>' + (post.scheduled_at ? 'Дата и время' : 'Дата и время (необязательно)')
        + '</span><input name="scheduled_at" type="datetime-local" ' + (post.scheduled_at ? 'required ' : '')
        + 'value="' + editableDate(post.scheduled_at) + '"></label>',
        "Сохранить версию", id, post.revision);
    } else if (action === 'review-publish-now') {
      const epoch = ++postRequest, company = businessId, page = pageRequest;
      let post;
      try { post = await api('/post/' + path(id)); }
      catch (error) { if (epoch === postRequest && company === businessId && page === pageRequest) throw error; return; }
      if (epoch === postRequest && company === businessId && page === pageRequest && post.business_id === company) showPost(post, {publishNow: true});
    } else if (action === 'confirm-publish-now') {
      await publishReviewedPost(id, Number(revision));
    } else if (action === "approve" || action === "reject") {
      const post = await api("/post/" + path(id) + "/" + action, {revision: Number(revision)});
      showPost(post);
      await refresh();
      notify(action === "approve" ? "Версия согласована и поставлена в расписание." : "Пост отклонён.");
    }
  } catch (error) { announceError(error); }
  finally { control.disabled = false; accessRules.apply(root, currentAccess()); accessRules.apply(dialogBody, currentAccess()); }
});
dialog.addEventListener("submit", async (event) => {
  if (!event.target.dataset?.form) return;
  event.preventDefault();
  if (!canWrite()) { announceError(new Error(accessRules.reason)); return; }
  const form = event.target;
  const submit = event.submitter || form.querySelector('[type="submit"]');
  if (submit.disabled || form.dataset.submitting) return;
  form.dataset.submitting = '1';
  const publishIntent = submit.dataset?.submitIntent === 'publish';
  submit.disabled = true;
  const submitLabel = submit.textContent;
  submit.textContent = "Выполняется…";
  const values = Object.fromEntries(new FormData(form));
  const fieldStates = [...form.elements].filter(field => field !== submit).map(field => [field, field.disabled]);
  for (const [field] of fieldStates) field.disabled = true;
  const {form: action, id, revision} = form.dataset;
  let submittingBusiness = businessId;
  const currentForm = () => form.isConnected && dialog.open && businessId === submittingBusiness;
  try {
    if (action === 'video') {
      submit.textContent='Собираем MP4 на сервере…';
      const requestId=form.dataset.requestId||(form.dataset.requestId=crypto.randomUUID());
      const frames=Array.from({length:6},(_,i)=>({asset_id:values['frame'+i],caption:values['caption'+i]})).filter(f=>f.asset_id);
      const video=await api('/business/'+path(id)+'/videos',{title:values.title,frames,portrait:values.format==='portrait',seconds_per_frame:Number(values.seconds),request_id:requestId});
      if(currentForm())await showVideo(video);
    } else if (['campaign','lead','lead-edit'].includes(action)) {
      const requestId=form.dataset.requestId||(form.dataset.requestId=crypto.randomUUID());
      if(action==='campaign')await api('/business/'+path(id)+'/campaigns',{...values,request_id:requestId});
      else if(action==='lead')await api('/business/'+path(id)+'/leads',{...values,campaign_id:values.campaign_id||null,request_id:requestId});
      else await api('/business/'+path(id)+'/leads/'+path(values.lead_id),{revision:Number(values.revision),stage:values.stage,amount_kopecks:Math.round(Number(values.amount)*100)});
      const data=await api('/business/'+path(id)+'/campaigns');
      if(currentForm())showCampaigns(data);
    } else if (action === 'marketing') {
      submit.textContent='Изучаем материалы и готовим документ…';
      const requestId=form.dataset.requestId||(form.dataset.requestId=crypto.randomUUID());
      const doc=await api('/business/'+path(id)+'/marketing',{kind:values.kind,request:values.request,urls:values.urls.split(/\r?\n/).map(v=>v.trim()).filter(Boolean),request_id:requestId});
      if(currentForm())showMarketing(doc);
    } else if (action === 'company-ai-limit') {
      await api('/business/'+path(id)+'/ai-limit',{limit:values.limit===''?null:Number(values.limit)});
      if(currentForm())dialog.close();notify('Лимит компании сохранён.');
    } else if (action === 'api-key') {
      const key=await api('/business/'+path(id)+'/api-keys',{name:values.name,days:Number(values.days),scopes:values.scope==='read'?['read']:['read',values.scope]});
      if(currentForm())showDialog(dialogHeading('Сохраните API-ключ', 'Он показан только сейчас. Храните его в переменной окружения сервера, не в коде сайта или GitHub.')
        + '<label class="form-row"><span>Ключ</span><input readonly type="text" value="'+safe(key.token)+'" autocomplete="off" spellcheck="false"></label>'
        + '<p>Заголовок запроса: Authorization: Bearer &lt;ключ&gt;</p><p>Адрес: '+safe(location.origin+'/mini/integration/v1')+'</p>'+button('Закрыть','close','secondary'));
    } else if (action === 'company-invite') {
      const invitation = await api('/business/' + path(id) + '/team/invite', {role:values.role});
      showDialog(dialogHeading('Приглашение готово', 'Передайте участнику эту команду. Её нужно отправить нашему Telegram-боту. Действует 24 часа, один вход.')
        + '<textarea readonly rows="4" aria-label="Команда приглашения">/start '+safe(invitation.start_parameter)+'</textarea>'
        + '<p>После входа участник может связать свой аккаунт ВК командой /link_vk.</p>' + button('Закрыть','close','secondary'));
    } else if (action === 'company-team') {
      await api('/business/' + path(id) + '/team', {actor_id:Number(values.actor_id),role:values.role,scope:values.scope});
      if (currentForm()) dialog.close(); notify('Права обновлены. Старые согласования участника больше не действуют.');
    } else if (action === "business-archive") {
      await api("/business/"+path(id)+"/archive", {archived:values.archived === "true",confirmation:values.confirmation});
      if (currentForm()) dialog.close();
      businessId = ""; await refresh(); notify("Изменение сохранено. Публикации этой компании на паузе.");
    } else if (action === "visual") {
      const requestId = form.dataset.requestId || (form.dataset.requestId = crypto.randomUUID());
      submit.textContent = "Создаём изображение…";
      const pendingForm=formSaves.get(form);if(pendingForm)pendingForm.touched=true;
      await saveForm(form);
      notify("AI подбирает сцену, затем создаётся изображение. Дождитесь результата — это может занять несколько минут.");
      const result = await queuedVisual(id, {request: values.request, request_id: requestId});
      await saveForm(form, {clear:true});
      if (currentForm()) showVisual(result);
      else notify("Изображение готово. Откройте «Мои изображения» нужной компании.");
    } else if (action === "visual-post") {
      const requestId = form.dataset.requestId || (form.dataset.requestId = crypto.randomUUID());
      const visual = visualDrafts.get(values.asset_id);
      if (visual && visual.profile_version !== state.business.profile_version) throw new Error("Профиль изменился после генерации. Создайте изображение с актуальным стилем компании.");
      const post = await api("/business/" + path(id) + "/draft", {text: values.text, image_asset_id: values.asset_id,
        source_ids: visual?.draft.used_source_ids || [], request_id: requestId});
      if (currentForm()) showPost(post);
      await refresh(); notify("Черновик сохранён. Проверьте и согласуйте публикацию отдельно.");
    } else if (action === "knowledge-search") {
      const results = form.querySelector('[data-knowledge-results]');
      results.setAttribute("aria-busy", "true");
      results.textContent = "Ищем в документах…";
      const errorNode = form.querySelector('#form-error'); if (errorNode) errorNode.textContent = "";
      try {
        const response = await api("/business/" + path(id) + "/knowledge/search", {query: values.query, limit: 4});
        if (currentForm()) results.innerHTML = knowledgeResults(response);
      } finally {
        if (currentForm()) { results.setAttribute("aria-busy", "false"); if (results.textContent === "Ищем в документах…") results.textContent = ""; }
      }
    } else if (action === "manual-profile") {
      await api("/business/" + path(id) + "/profile/manual", {revision: Number(revision), description: values.description,
        products: profileLines(values.products, 19, "продуктов"), audience: values.audience, tone: values.tone,
        constraints: profileLines(values.constraints, 20, "правил бренда")});
      if (currentForm()) dialog.close(); await refresh(); notify("Профиль сохранён. Проверьте сведения и подтвердите его.");
    } else if (action === "manual-post") {
      const requestId = form.dataset.requestId || (form.dataset.requestId = crypto.randomUUID());
      const textOnly = values.text_only === "on";
      if (!textOnly && !values.image?.size && !form.dataset.assetId) await generateImageForForm(form, id);
      const assetId = textOnly ? null : await uploadManualImage(values.image, id, form);
      const pendingForm=formSaves.get(form);if(pendingForm)pendingForm.touched=true;
      await saveForm(form);
      const payload = {text: values.text, image_asset_id: assetId, request_id: requestId};
      if (values.scheduled_at) payload.scheduled_at = new Date(values.scheduled_at).toISOString();
      const post = await api("/business/" + path(id) + "/draft", payload);
      await saveForm(form, {clear:true});
      if (currentForm()) { showPost(post, {publishNow: publishIntent}); await refresh(); }
      notify(publishIntent ? 'Черновик сохранён. Проверьте текст, изображение и канал перед подтверждением отправки.' : 'Черновик сохранён. Он не согласован к публикации.');
    } else if (action === "replace-image") {
      const post = await api("/post/" + path(id));
      const assetId = await uploadManualImage(values.image, post.business_id, form);
      const updated = await api("/post/" + path(id) + "/edit", {revision: Number(revision), image_asset_id: assetId});
      if (currentForm()) showPost(updated); await refresh(); notify("Изображение обновлено. Требуется новое согласование.");
    } else if (action === "automation") {
      const payload = {enabled: values.enabled === "on", interval_hours: Number(values.interval_hours), request: values.request};
      if (values.first_run_at) payload.first_run_at = new Date(values.first_run_at).toISOString();
      await api("/business/" + path(id) + "/automation", payload); if (currentForm()) dialog.close(); await refresh(); notify("Расписание сохранено.");
    } else if (action === "revise-text" || action === "revise-image") {
      const requestId = form.dataset.requestId || (form.dataset.requestId = crypto.randomUUID());
      const post = await api("/post/" + path(id) + "/" + action, {revision: Number(revision), feedback: values.feedback, request_id: requestId});
      if (currentForm()) showPost(post); await refresh(); notify("Новая версия готова. Проверьте и согласуйте её отдельно.");
    } else if (action === "pdf") {
      const file = values.file;
      if (!file?.size || file.size > 8388608) throw new Error("Выберите PDF или DOCX размером до 8 МБ.");
      if (demo) {
        preview.addPdf(id, file.name);
        persistDemo();
      } else {
        const data = new FormData(); data.append("file", file);
        const response = await request("./api/business/" + path(id) + "/pdf", {method: "POST", headers: session.headers(), body: data});
        if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || "Не удалось загрузить документ.");
      }
      if (currentForm()) dialog.close(); await refresh(); notify(demo ? "Демонстрационный источник добавлен. Файл не отправлялся." : "Документ добавлен. Обновите профиль бизнеса.");
    } else if (action === "business") {
      const business = form.dataset.createdBusiness ? {id: form.dataset.createdBusiness} : await api("/business", values);
      form.dataset.createdBusiness = business.id;
      if (currentForm()) {
        businessId = business.id; submittingBusiness = business.id; view = "business";
      }
      await refresh();
      if (currentForm() && businessId === business.id) dialog.close();
      notify("Бизнес создан.");
    } else if (action === "edit") {
      const edit = {revision: Number(revision), text: values.text};
      if (values.scheduled_at) edit.scheduled_at = new Date(values.scheduled_at).toISOString();
      const post = await api("/post/" + path(id) + "/edit", edit);
      if (currentForm()) showPost(post);
      await refresh();
      notify("Новая версия сохранена.");
    } else if (action === "prepare") {
      const requestId = form.dataset.requestId || (form.dataset.requestId = crypto.randomUUID());
      const {open_review: openReview, ...payload} = values;
      const job = await api("/business/" + path(id) + "/prepare", {...payload, request_id: requestId});
      if (currentForm()) dialog.close();
      notify(demo ? "Демонстрационный черновик создан." : "Задание в очереди.");
      void watchJob(job, id, {openReview: openReview === 'on'});
    } else {
      await api("/business/" + path(id) + "/" + action, values);
      if (currentForm()) dialog.close();
      await refresh();
      notify(action === "channel" ? "Канал подключён." : "Источник добавлен.");
    }
    if (['manual-profile','source','prepare','automation'].includes(action)) await saveForm(form,{clear:true});
  } catch (error) { if (currentForm()) announceError(error); else notify(error.message); }
  finally { delete form.dataset.submitting; for (const [field, disabled] of fieldStates) field.disabled = disabled; submit.disabled = false; submit.textContent = submitLabel; accessRules.apply(dialogBody, currentAccess()); }
});
root.addEventListener("submit", async (event) => {
  const form = event.target;
  if (form.matches("[data-search]")) {
    event.preventDefault(); searchQuery = form.elements.search.value.trim();
    try { await loadPage({transition: true}); } catch (error) { announceError(error); }
    return;
  }
  if (!form.matches("[data-chat]")) return;
  event.preventDefault();
  if ((root.dataset.business || "") !== businessId) { notify("Дождитесь загрузки выбранного бизнеса."); return; }
  if (!canWrite()) { announceError(new Error(accessRules.reason)); return; }
  const submit = form.querySelector("button");
  if (submit.disabled) return;
  const text = form.elements.text.value.trim();
  if (!text) return;
  const id = businessId;
  submit.disabled = true; form.elements.text.disabled = true;
  const requestId = form.dataset.requestId || (form.dataset.requestId = crypto.randomUUID());
  const errorNode = $("#chat-error"); errorNode.textContent = "";
  try {
    const result = await api("/business/" + path(id) + "/chat", {text, request_id: requestId});
    if (id !== businessId) return;
    await refresh();
    const scroll = $(".conversation"); if (scroll) scroll.scrollTop = scroll.scrollHeight;
    if (result.job) { notify("Задание создано. Готовые материалы придут на согласование."); void watchJob(result.job, id); }
    if (result.report) showDialog(dialogHeading("Отчёт по компании") + '<pre class="chat-report">' + safe(result.report) + '</pre>');
    if (["revise_text", "revise_image"].includes(result.intent?.action)) {
      if (result.intent.post_id) showPost(await api("/post/" + path(result.intent.post_id)));
      notify("Откройте нужный пост и подтвердите правку отдельной кнопкой.");
    }
  } catch (error) { if (errorNode.isConnected) errorNode.textContent = error.message; else announceError(error); }
  finally { submit.disabled = false; form.elements.text.disabled = false; accessRules.apply(root, currentAccess()); }
});
async function uploadManualImage(file, business, form) {
  requireWrite();
  if (form.dataset.assetId) return form.dataset.assetId;
  await validateManualImage(file);
  let assetId;
  if (demo) {
    assetId = crypto.randomUUID(); preview.addAsset({id: assetId, business_id: business, data_url: await fileData(file)});
  } else {
    const data = new FormData(); data.append("file", file);
    const response = await request("./api/business/" + path(business) + "/image", {method: "POST", headers: session.headers(), body: data});
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || "Не удалось сохранить изображение.");
    assetId = (await response.json()).id;
  }
  form.dataset.assetId = assetId;
  return assetId;
}
async function generateImageForForm(form, business) {
  requireWrite();
  const text = form.elements.text.value.trim();
  if (!text) throw new Error("Сначала напишите текст поста — по нему AI подберёт изображение.");
  if (demo) throw new Error("Для генерации по тексту откройте рабочую студию из меню бота.");
  if (form.dataset.imageBusy) throw new Error("Дождитесь уже запущенной генерации.");
  const saved = [...form.elements].map(field => [field, field.disabled]);
  for (const [field] of saved) field.disabled = true;
  form.dataset.imageBusy = "1";
  const progress = form.querySelector('[data-image-progress]');
  progress.textContent = "AI подбирает сцену по тексту, затем создаётся картинка. Дождитесь результата — это может занять несколько минут."
    + (state.capabilities?.image_local ? " Если FLUX занят, запрос дождётся своей очереди." : "");
  if (form.dataset.imageRequestText !== text || !form.dataset.imageRequestId) {
    form.dataset.imageRequestId = crypto.randomUUID(); form.dataset.imageRequestText = text;
  }
  try {
    const pendingForm=formSaves.get(form);if(pendingForm)pendingForm.touched=true;
    await saveForm(form);
    const result = await queuedVisual(business, {
      request: "Создай подходящую иллюстрацию к этому посту, без надписей на изображении:\n" + text,
      caption: text,
      request_id: form.dataset.imageRequestId,
    }, progress);
    if (!form.isConnected || business !== businessId) { notify("Картинка сохранена в «Моих изображениях»."); return; }
    form.dataset.assetId = result.asset.id;
    form.dataset.imageCaption = text;
    const record=formSaves.get(form);if(record)record.touched=true;
    void saveForm(form);
    delete form.dataset.imageRequestId;
    form.elements.image.value = "";
    const target = form.querySelector('.manual-image-preview');
    target.innerHTML = postArt({business_id: business, image_asset_id: result.asset.id}); target.hidden = false;
    await loadImages(target);
    progress.textContent = "Картинка готова и прикреплена к посту. Можно сохранить черновик или сгенерировать другую.";
  } catch (error) {
    progress.textContent = "Картинка не прикреплена. Проверьте «Мои изображения» перед повтором или загрузите свой файл.";
    throw error;
  } finally {
    delete form.dataset.imageBusy;
    for (const [field, disabled] of saved) field.disabled = disabled;
  }
}
function fileData(file) {
  return new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("Не удалось прочитать изображение.")); reader.readAsDataURL(file); });
}
function profileLines(text, maximum, label) {
  const lines = String(text || "").split("\n").map(value => value.trim()).filter(Boolean);
  if (lines.length > maximum || lines.some(value => value.length > 500)) throw new Error("Допускается до " + maximum + " " + label + ", каждый пункт — до 500 символов.");
  return lines;
}
function imageUploadLimit() {
  const configured = state.capabilities?.image_upload?.max_bytes;
  return demo ? 1_000_000 : Number.isSafeInteger(configured) && configured > 0 ? Math.min(configured, 10_000_000) : 10_000_000;
}
function imageUploadHint() {
  const size = (imageUploadLimit() / 1_000_000).toLocaleString("ru-RU", {maximumFractionDigits: 2});
  return (demo ? "Для локального демо — до " : "До ") + size + " МБ. PNG или JPEG, до 4096 × 4096 пикселей.";
}
async function validateManualImage(file) {
  if (!file || !file.size || !["image/png", "image/jpeg"].includes(file.type)) throw new Error("Выберите изображение PNG или JPEG.");
  if (file.size > imageUploadLimit()) throw new Error(imageUploadHint());
  const url = URL.createObjectURL(file);
  try { const image = new Image(); image.src = url; await image.decode(); if (!image.naturalWidth || image.naturalWidth > 4096 || image.naturalHeight > 4096) throw new Error(); }
  catch { throw new Error("Нужен исправный PNG или JPEG размером до 4096 × 4096 пикселей."); } finally { URL.revokeObjectURL(url); }
}
dialog.addEventListener("change", async event => {
  if (event.target.name !== "image") return;
  const form = event.target.form; delete form.dataset.assetId; delete form.dataset.imageCaption;
  const progress = form.querySelector('[data-image-progress]');
  if (progress) progress.textContent = '';
  const preview = form.querySelector('.manual-image-preview');
  if (manualPreviewUrl) URL.revokeObjectURL(manualPreviewUrl);
  preview.hidden = true; preview.replaceChildren();
  const file = event.target.files[0];
  try {
    await validateManualImage(file);
    if (!preview.isConnected || event.target.files[0] !== file) return;
    manualPreviewUrl = URL.createObjectURL(file);
    const image = new Image(); image.src = manualPreviewUrl; image.alt = "Предпросмотр выбранного изображения";
    preview.append(image); preview.hidden = false; $("#form-error").textContent = "";
  } catch (error) { if (preview.isConnected && event.target.files[0] === file) announceError(error); }
});
root.addEventListener("focusin", event => {
  if (event.target.matches('.filters .filter:focus-visible')) event.target.scrollIntoView({block:"nearest", inline:"center", behavior:"instant"});
  const target = event.target;
  if (!target.matches("input,textarea,select,button,a,summary") || !target.matches(":focus-visible")) return;
  const reveal = () => {
    if (!target.isConnected || document.activeElement !== target) return;
    const rect = target.getBoundingClientRect();
    const top = Math.max(0, $(".topbar").getBoundingClientRect().bottom) + 8;
    const dock = $(".dock").getBoundingClientRect();
    const bottom = (dock.height ? Math.min(innerHeight, dock.top) : innerHeight) - 8;
    if (rect.bottom > bottom) window.scrollBy({top: Math.min(rect.bottom - bottom, rect.top - top), behavior: "instant"});
    else if (rect.top < top) window.scrollBy({top: rect.top - top, behavior: "instant"});
  };
  reveal();
  requestAnimationFrame(reveal);
});
root.addEventListener("keydown", async event => {
  const day = event.target.closest('[data-action="calendar-day"]');
  const shifts = {ArrowLeft:-1, ArrowRight:1, ArrowUp:-7, ArrowDown:7};
  if (!day || !(event.key in shifts)) return;
  event.preventDefault();
  const next = new Date(day.dataset.date + 'T12:00:00Z'); next.setUTCDate(next.getUTCDate() + shifts[event.key]);
  selectedDay = next.toISOString().slice(0,10);
  if (!selectedDay.startsWith(calendarMonth)) { calendarMonth = selectedDay.slice(0,7); await loadPage({transition: true}); } else render();
  root.querySelector('[data-date="' + selectedDay + '"]')?.focus({preventScroll:true});
});
document.addEventListener("input", event => {
  const form = event.target.closest("form");
  const saving=form && formSaves.get(form);
  if (saving && saving.active) {saving.touched=true;clearTimeout(saving.timer);saving.timer=setTimeout(()=>void saveForm(form),800);}
  if (event.target.name === "text" && form?.dataset.form === "manual-post") form.querySelector('.manual-text-count').textContent = event.target.value.length + " / 900";
  if (event.target.name === "text" && form?.dataset.imageCaption && event.target.value.trim() !== form.dataset.imageCaption) {
    form.querySelector('[data-image-progress]').textContent = "Текст изменён после генерации. Проверьте картинку и её заголовок или сгенерируйте новую.";
  }
  if (form && !form.querySelector('button[type="submit"]')?.disabled) delete form.dataset.requestId;
});
workspace.addEventListener("change", async () => {
  if (view === "admin") return;
  ++postRequest;
  dialog.close();
  businessId = workspace.value;
  searchQuery = ""; calendarMonth = ""; selectedDay = ""; persistDemo();
  try { await refresh({transition: true}); } catch (error) { announceError(error); }
});
window.addEventListener("pagehide", () => {
  disposeAdmin();
  disposeStudio();
  disposePassport();
  for (const pending of imageUrls.values()) void pending.then((url) => { if (url) URL.revokeObjectURL(url); });
  imageUrls.clear();
  imageTypes.clear();
});
window.addEventListener("hashchange", () => {
  const next = location.hash.slice(1);
  if (views.has(next) && next !== view) void navigate(next).catch(announceError);
});
dialog.addEventListener("close", () => { ++postRequest; ++dialogVersion; disposePassport(); syncBackButton(); if (manualPreviewUrl) { URL.revokeObjectURL(manualPreviewUrl); manualPreviewUrl = null; } });
let attachedBridge = null;
function attachTelegramBridge() {
  telegram = session.sdk();
  insideTelegram = Boolean(!demo && telegram && session.initData());
  if (!insideTelegram || attachedBridge === telegram) return;
  attachedBridge = telegram;
  try {
    session.ready();
    telegram.expand();
    telegram.onEvent("themeChanged", () => {
      themeOverride = null;
      useTheme();
    });
    if (telegram.isVersionAtLeast("6.1")) {
      telegram.BackButton.onClick(() => {
        if (dialog.open) dialog.close();
        else void navigate("overview").catch(announceError);
      });
    }
    useTheme();
    syncBackButton();
  } catch { /* Optional Telegram chrome cannot block the application. */ }
}
session.onBridge(attachTelegramBridge);
if (demo) {
  const banner = $("#mode-banner"); banner.hidden = false;
  banner.innerHTML = '<span class="demo-pill">ДЕМО</span><span>AI, отправка и расписание имитируются. <span id="demo-storage-note">Изменения сохраняются в этом браузере.</span></span>' + button("Сбросить", "reset-demo", "demo-reset");
  if (preview.storageIssue) notify(preview.storageIssue);
}
useTheme();
session.ready();
void session.waitForInitData().then(() => {
  attachTelegramBridge();
  return refresh({transition: true});
}).catch(() => {}); // Persistent recovery is rendered by refresh; mutations are never replayed.

function syncPostFormat(form) {
  const fields=form?.querySelector('[data-image-fields]');
  if (fields) fields.hidden=form.elements.text_only?.checked===true;
}
dialogBody.addEventListener('change', event=>{
  if(event.target.name==='text_only') syncPostFormat(event.target.closest('form'));
});
