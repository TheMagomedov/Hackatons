/* Owner/admin administration. The host supplies the authenticated transport; no session is stored here. */
(function () {
  'use strict';

  const tabs = {
    overview: {name: 'Обзор', detail: 'Состояние компаний, подготовка материалов и подключения.', icon: 'overview'},
    companies: {name: 'Компании', detail: 'Профили, публикации и лимиты каждой компании.', icon: 'company'},
    team: {name: 'Команда', detail: 'Приглашения, роли и доступ к компаниям.', icon: 'team'},
    jobs: {name: 'Очередь', detail: 'Задания подготовки и их текущее состояние.', icon: 'queue'},
    audit: {name: 'Журнал', detail: 'Последние действия в студии без содержимого материалов.', icon: 'audit'},
  };
  const roles = {owner: 'Владелец', admin: 'Администратор', operator: 'Оператор', reviewer: 'Наблюдатель', none: 'Доступ отозван'};
  const statuses = {pending: 'В очереди', running: 'В работе', done: 'Готово', failed: 'Ошибка', cancelled: 'Отменено'};
  const kinds = {prepare: 'Подготовка поста', post: 'Подготовка поста', visual: 'Изображение', image: 'Изображение',
    video: 'Видео', marketing: 'Маркетинговый материал', automation: 'Автоподготовка', text: 'Текст'};
  const events = {created: 'Создание', updated: 'Изменение', archived: 'В архив', restored: 'Восстановление',
    approved: 'Согласование', rejected: 'Отклонение', published: 'Публикация', failed: 'Ошибка', cancelled: 'Отмена',
    invited: 'Приглашение', revoked: 'Отзыв доступа', role_changed: 'Изменение роли',
    ai_limit_changed: 'Изменение лимита AI', company_access_changed: 'Доступ к компании',
    publications_paused: 'Публикации приостановлены', publications_resumed: 'Публикации возобновлены'};
  const iconPaths = {
    overview: ['M3 3h7v7H3z', 'M14 3h7v7h-7z', 'M3 14h7v7H3z', 'M14 14h7v7h-7z'],
    company: ['M4 21V5l8-3 8 3v16', 'M2 21h20', 'M8 7v2m8-2v2M8 12v2m8-2v2M10 21v-4h4v4'],
    team: ['M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2', 'M15 3a4 4 0 0 1 0 8', 'M22 21v-2a4 4 0 0 0-3-3.87', 'M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0'],
    queue: ['M8 6h13M8 12h13M8 18h13', 'M3 6h.01M3 12h.01M3 18h.01'],
    audit: ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6M8 13h8M8 17h5'],
    refresh: ['M20 7v5h-5', 'M4 17v-5h5', 'M6 7a7 7 0 0 1 12-1l2 3M4 15l2 3a7 7 0 0 0 12-1'],
    arrow: ['M5 12h14M13 6l6 6-6 6'],
    shield: ['M12 3l8 3v6c0 5-8 9-8 9s-8-4-8-9V6z', 'M8 12l3 3 5-6'],
    close: ['M6 6l12 12M18 6L6 18'],
  };
  let nextInstance = 0;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    for (const [key, value] of Object.entries({viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      'stroke-width': '1.65', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false'})) svg.setAttribute(key, value);
    svg.classList.add('ta-icon');
    for (const d of iconPaths[name] || iconPaths.overview) {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', d); svg.append(path);
    }
    return svg;
  }
  function button(label, action, data, className) {
    const node = el('button', 'ta-button' + (className ? ' ' + className : ''), label);
    node.type = 'button';
    node.dataset.adminAction = action;
    for (const [key, value] of Object.entries(data || {})) node.dataset[key] = String(value);
    return node;
  }
  function pill(label, tone) { return el('span', 'ta-pill ta-pill--' + (tone || 'neutral'), label); }
  function muted(text) { return el('p', 'ta-muted', text); }
  function count(value) { return Number.isFinite(value) && value >= 0 ? value.toLocaleString('ru-RU') : '—'; }
  function date(value) {
    if (!value) return '—';
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? '—' : parsed.toLocaleString(undefined, {day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit'});
  }
  function timeNode(value) {
    const node = el('time', 'ta-time', date(value));
    if (value && !Number.isNaN(new Date(value).getTime())) node.dateTime = new Date(value).toISOString();
    return node;
  }
  function roleFor(member, id) {
    if (member.role === 'owner') return 'owner';
    if (!member.active || member.role === 'none') return 'none';
    if (member.role === 'admin') return 'admin';
    const specific = (member.companies || []).find(company => String(company.id) === String(id));
    if (specific) return specific.role === 'none' ? 'none' : member.role === 'reviewer' ? 'reviewer' : specific.role;
    return member.scope === 'selected' ? 'none' : member.role;
  }
  function field(label, name, type, value, choices) {
    const wrap = el('label', 'ta-field');
    wrap.append(el('span', 'ta-label', label));
    const input = el(type === 'select' ? 'select' : 'input', 'ta-input');
    input.name = name;
    if (type === 'select') {
      for (const [key, text] of choices || []) {
        const option = el('option', '', text); option.value = String(key); input.append(option);
      }
    } else input.type = type;
    input.value = value == null ? '' : String(value);
    wrap.append(input);
    return {wrap, input};
  }
  function errorText(error) {
    if (error && (error.status === 401 || error.status === 403)) return 'Доступ администратора недоступен. Обновите сессию в студии.';
    return error && typeof error.message === 'string' ? error.message.slice(0, 500) : 'Не удалось получить ответ. Проверьте соединение и повторите действие.';
  }

  function mount(container, options) {
    if (!container || typeof container.replaceChildren !== 'function') throw new TypeError('Admin container is required.');
    if (!options || typeof options.api !== 'function') throw new TypeError('Admin api transport is required.');
    const uid = 'ta-' + (++nextInstance);
    const root = el('section', 'ta-admin');
    root.setAttribute('aria-label', 'Администрирование студии');
    container.replaceChildren(root);
    let destroyed = false;
    let sequence = 0;
    let dialogSequence = 0;
    let currentDialog = null;
    let overview = null;
    let data = null;
    const state = {tab: 'overview', company: '', status: '', companyStatus: 'active', search: '', limit: 50,
      loading: false, error: null, loadedAt: null};
    const api = (path, body) => options.api(path, body);
    const toast = message => { if (!destroyed && typeof options.toast === 'function') options.toast(message); };
    if (options.isOwner !== true) {
      root.append(el('h1', '', 'Доступ ограничен'), muted('Панель доступна владельцу и назначенным администраторам студии.'));
      return {ready: Promise.resolve(), refresh: () => Promise.resolve(), destroy() { destroyed = true; root.remove(); }};
    }

    const sidebar = el('aside', 'ta-sidebar');
    const sideHead = el('div', 'ta-side-head');
    sideHead.append(icon('shield'), el('span', '', 'Управление'));
    const nav = el('nav', 'ta-nav'); nav.setAttribute('aria-label', 'Разделы администрирования');
    for (const [id, tab] of Object.entries(tabs)) {
      const item = button('', 'tab', {tab: id}, 'ta-nav-item');
      item.append(icon(tab.icon), el('span', '', tab.name)); nav.append(item);
    }
    const sideNote = el('div', 'ta-side-note');
    sideNote.append(pill(options.role === 'admin' ? 'Администратор' : 'Владелец', 'accent'), muted('Управление всеми компаниями студии.'));
    sidebar.append(sideHead, nav, sideNote);
    const main = el('div', 'ta-main');
    const header = el('header', 'ta-header');
    const heading = el('div', 'ta-heading');
    const eyebrow = el('p', 'ta-eyebrow', 'Администрирование');
    const title = el('h1', 'ta-title'); title.id = uid + '-title';
    const subtitle = el('p', 'ta-subtitle');
    heading.append(eyebrow, title, subtitle);
    const headerActions = el('div', 'ta-header-actions');
    const updated = el('span', 'ta-updated');
    const refreshButton = button('Обновить', 'refresh', null, 'ta-button--quiet');
    refreshButton.prepend(icon('refresh'));
    headerActions.append(updated, refreshButton); header.append(heading, headerActions);
    const demoNotice = el('div', 'ta-notice');
    demoNotice.hidden = options.demo !== true;
    demoNotice.append(pill('ДЕМО', 'accent'), el('span', '', 'Демонстрационные данные. Изолированный просмотр: рабочая студия не изменяется.'));
    const toolbar = el('div', 'ta-toolbar');
    const area = el('div', 'ta-data'); area.setAttribute('aria-labelledby', title.id);
    const live = el('div', 'ta-sr-only'); live.setAttribute('aria-live', 'polite'); live.setAttribute('aria-atomic', 'true');
    main.append(header, demoNotice, toolbar, area, live);
    const dialog = el('dialog', 'ta-dialog');
    root.append(sidebar, main, dialog);

    function companies() { return overview && Array.isArray(overview.companies) ? overview.companies : []; }
    function findCompany(id) { return companies().find(company => String(company.id) === String(id)); }
    function selectedCompanies() {
      const query = state.search.trim().toLocaleLowerCase('ru-RU');
      return companies().filter(company => (!query || String(company.name).toLocaleLowerCase('ru-RU').includes(query))
        && (state.companyStatus === 'all' || Boolean(company.archived) === (state.companyStatus === 'archived')));
    }
    function filterSelect(label, name, value, choices) {
      const result = field(label, name, 'select', value, choices);
      result.input.dataset.adminFilter = name;
      return result.wrap;
    }
    function companyFilter() {
      return filterSelect('Компания', 'company', state.company,
        [['', 'Все компании'], ...companies().map(company => [company.id, company.name + (company.archived ? ' · архив' : '')])]);
    }
    function renderToolbar() {
      toolbar.replaceChildren();
      if (state.tab === 'companies') {
        const search = field('Поиск компании', 'search', 'search', state.search);
        search.input.placeholder = 'Название компании'; search.input.dataset.adminFilter = 'search';
        search.input.maxLength = 150; search.wrap.classList.add('ta-field--search');
        toolbar.append(search.wrap, filterSelect('Показывать', 'companyStatus', state.companyStatus,
          [['active', 'Активные'], ['archived', 'В архиве'], ['all', 'Все компании']]),
        button('Новая компания', 'create-company', null, 'ta-button--primary'));
      } else if (['team', 'jobs', 'audit'].includes(state.tab)) {
        toolbar.append(companyFilter());
        if (state.tab === 'team') toolbar.append(button('Пригласить участника', 'invite', null, 'ta-button--primary'));
        if (state.tab === 'jobs') toolbar.append(filterSelect('Состояние', 'status', state.status,
          [['', 'Все состояния'], ...Object.entries(statuses)]));
        if (state.tab !== 'team') toolbar.append(filterSelect('Записей', 'limit', state.limit, [[25, '25 последних'], [50, '50 последних'], [100, '100 последних']]));
      }
      toolbar.hidden = !toolbar.childElementCount;
    }
    function empty(titleText, detail, action) {
      const card = el('div', 'ta-empty'); card.append(icon(tabs[state.tab].icon), el('h2', '', titleText), muted(detail));
      if (action) card.append(action); return card;
    }
    function section(titleText, detail) {
      const card = el('section', 'ta-card');
      const head = el('div', 'ta-card-head'); head.append(el('h2', '', titleText));
      if (detail) head.append(muted(detail)); card.append(head); return card;
    }
    function metric(label, value, note, tab, tone) {
      const card = button('', 'tab', {tab}, 'ta-metric' + (tone ? ' ta-metric--' + tone : ''));
      card.append(el('span', 'ta-metric-label', label), el('strong', 'ta-metric-value', count(value)),
        el('span', 'ta-metric-note', note), icon('arrow'));
      return card;
    }
    function renderOverview() {
      const counts = overview.counts || {};
      const metrics = el('div', 'ta-metrics');
      metrics.append(metric('Активных компаний', counts.active_companies, count(counts.archived_companies) + ' в архиве', 'companies'),
        metric('На согласовании', counts.posts_review, 'Материалы ждут решения', 'companies', 'coral'),
        metric('В очереди', counts.jobs_pending, count(counts.jobs_running) + ' в работе', 'jobs', 'sky'),
        metric('Ошибок заданий', counts.jobs_failed, 'Проверить последние задания', 'jobs', 'coral'));
      const grid = el('div', 'ta-overview-grid');
      const usage = overview.usage || {};
      const usageCard = section('Использование AI', 'Общий лимит студии · сутки UTC');
      const used = el('div', 'ta-usage-value'); used.append(el('strong', '', count(usage.used_today)), el('span', '', ' / ' + count(usage.daily_limit) + ' операций'));
      usageCard.append(used);
      if (Number.isFinite(usage.used_today) && Number.isFinite(usage.daily_limit) && usage.daily_limit > 0) {
        const progress = el('progress', 'ta-progress'); progress.max = usage.daily_limit; progress.value = usage.used_today;
        progress.setAttribute('aria-label', 'Использовано операций AI из общего суточного лимита'); usageCard.append(progress);
      }
      const line = el('div', 'ta-inline-stats');
      line.append(el('span', '', 'В работе: ' + count(usage.running)), el('span', '', 'Одновременно: до ' + count(usage.parallel_limit)));
      usageCard.append(line, muted('Это количество операций, а не денежная стоимость. Лимиты компаний настраиваются отдельно.'));
      const publishing = section('Публикации', 'Сохранённые состояния материалов');
      for (const [label, value, tone] of [['Согласованы', counts.posts_approved, 'accent'], ['Опубликованы', counts.posts_published, 'good'], ['Ошибки отправки', counts.posts_failed, 'warning']]) {
        const row = el('div', 'ta-stat-row'); row.append(el('span', '', label), pill(count(value), tone)); publishing.append(row);
      }
      const integrations = section('Подключения', 'Показана конфигурация, а не проверка доступности внешних сервисов.');
      const source = overview.integrations || {};
      const modes = {unconfigured: 'Не настроен', demo: 'Демо-режим', configured_unverified: 'Настроен · не проверен'};
      const lines = [
        ['Текстовый AI', modes[source.text] || 'Нет сведений', source.text !== 'unconfigured'],
        ['Изображения', modes[source.images] || 'Нет сведений', source.images !== 'unconfigured'],
        ['Telegram', source.telegram ? 'Настроен · не проверен' : 'Не настроен', source.telegram],
        ['ВК', source.vk ? 'Настроен · не проверен' : 'Не настроен', source.vk],
      ];
      for (const [label, value, configured] of lines) {
        const row = el('div', 'ta-stat-row'); row.append(el('span', '', label), pill(value, configured ? 'neutral' : 'warning')); integrations.append(row);
      }
      const local = el('div', 'ta-local-features');
      for (const [key, label] of [['knowledge', 'Поиск по документам'], ['moderation', 'Модерация'], ['video', 'Видео']]) {
        local.append(pill(label + (source[key] ? ' · включено' : ' · выключено'), 'neutral'));
      }
      integrations.append(local);
      const readiness = section('Компании в студии', 'Проверьте настройки перед подготовкой и отправкой.');
      const active = companies().filter(company => !company.archived);
      for (const [label, value] of [['Без подтверждённого профиля', active.filter(company => !company.profile_confirmed).length],
        ['Без канала', active.filter(company => !company.channel_connected).length], ['Публикации на паузе', active.filter(company => company.publications_paused).length]]) {
        const row = el('div', 'ta-stat-row'); row.append(el('span', '', label), el('strong', '', count(value))); readiness.append(row);
      }
      readiness.append(button('Открыть компании', 'tab', {tab: 'companies'}, 'ta-button--quiet'));
      grid.append(usageCard, publishing, integrations, readiness); area.append(metrics);
      if (counts.posts_delivery_unknown > 0) {
        const delivery = el('div', 'ta-notice ta-notice--warning');
        delivery.append(pill('Проверить доставку: ' + count(counts.posts_delivery_unknown), 'warning'),
          el('span', '', 'Для этих публикаций нет однозначного подтверждения доставки. Сверьте их с каналом перед повторной отправкой.'),
          button('Компании', 'tab', {tab: 'companies'}));
        area.append(delivery);
      }
      area.append(grid);
    }
    function renderCompanies() {
      const list = selectedCompanies();
      if (!list.length) {
        area.append(empty(state.search ? 'Компании не найдены' : state.companyStatus === 'archived' ? 'Архив пуст' : 'Пока нет компаний',
          state.search ? 'Попробуйте другое название или измените фильтр.' : state.companyStatus === 'archived'
            ? 'Компании появятся здесь после переноса в архив.' : 'Создайте компанию, чтобы добавить её материалы и команду.',
          state.search || state.companyStatus === 'archived' ? null : button('Создать компанию', 'create-company', null, 'ta-button--primary'))); return;
      }
      const summary = el('p', 'ta-list-summary', 'Компаний: ' + count(list.length));
      const listNode = el('div', 'ta-company-list');
      for (const company of list) {
        const card = el('article', 'ta-company');
        const top = el('div', 'ta-company-top');
        const name = el('div', 'ta-company-title'); name.append(el('h2', '', company.name));
        const tags = el('div', 'ta-tags');
        tags.append(pill(company.archived ? 'В архиве' : company.publications_paused ? 'Публикации на паузе' : 'Публикации разрешены', company.archived ? 'neutral' : company.publications_paused ? 'warning' : 'good'));
        if (company.automation_enabled && !company.archived) tags.append(pill('Автоподготовка', 'accent'));
        name.append(tags); top.append(name);
        if (!company.archived) top.append(button('Открыть студию', 'open-company', {id: company.id}, 'ta-button--quiet'));
        const meta = el('div', 'ta-company-meta');
        meta.append(el('span', '', company.profile_confirmed ? 'Профиль подтверждён' : 'Профиль не подтверждён'),
          el('span', '', company.channel_connected ? 'Канал подключён' : 'Канал не подключён'));
        const stats = el('dl', 'ta-company-stats');
        for (const [label, value] of [['На согласовании', company.posts_review], ['В очереди', company.jobs_pending], ['AI сегодня', company.ai_used_today]]) {
          const item = el('div'); item.append(el('dt', '', label), el('dd', '', count(value))); stats.append(item);
        }
        const limit = el('div'); limit.append(el('dt', '', 'Лимит AI в сутки'), el('dd', '', company.ai_daily_limit == null ? 'Общий' : count(company.ai_daily_limit))); stats.append(limit);
        const actions = el('div', 'ta-row-actions');
        if (!company.archived && company.posts_delivery_unknown > 0) actions.append(button('Проверить доставку: ' + count(company.posts_delivery_unknown), 'open-delivery', {id: company.id}, 'ta-button--danger'));
        if (!company.archived) actions.append(button(company.publications_paused ? 'Возобновить публикации' : 'Поставить на паузу', 'pause-company', {id: company.id}),
          button('Лимит AI', 'company-limit', {id: company.id}), button('В архив', 'archive-company', {id: company.id}, 'ta-button--danger'));
        else actions.append(button('Восстановить компанию', 'archive-company', {id: company.id}));
        card.append(top, meta, stats, actions); listNode.append(card);
      }
      area.append(summary, listNode);
    }
    function table(headers, className) {
      const wrap = el('div', 'ta-table-wrap');
      const node = el('table', 'ta-table ' + (className || ''));
      const head = el('thead'); const row = el('tr');
      for (const header of headers) { const cell = el('th', '', header); cell.scope = 'col'; row.append(cell); }
      head.append(row); const body = el('tbody'); node.append(head, body); wrap.append(node);
      return {wrap, body};
    }
    function cell(row, label, ...children) {
      const item = el('td'); item.dataset.label = label; item.append(...children); row.append(item); return item;
    }
    function renderTeam() {
      const all = Array.isArray(data.items) ? data.items : [];
      const members = all.filter(member => !state.company || roleFor(member, state.company) !== 'none');
      if (!members.length) { area.append(empty('Участников пока нет', 'Пригласите участника или выберите другую компанию.')); return; }
      const view = table(['Участник', 'Роль', 'Область доступа', 'Действия'], 'ta-team-table');
      for (const member of members) {
        const row = el('tr');
        const identity = el('div', 'ta-identity');
        identity.append(el('strong', '', member.role === 'owner' ? 'Владелец студии' : 'Участник ' + member.actor_id), el('span', 'ta-muted', 'Telegram ID: ' + member.actor_id));
        cell(row, 'Участник', identity);
        cell(row, 'Роль', pill(roles[member.role] || 'Нет доступа', ['owner', 'admin'].includes(member.role) ? 'accent' : member.active ? 'neutral' : 'warning'));
        const access = el('div', 'ta-access-summary');
        if (member.role === 'owner') access.append(el('span', '', 'Все компании'));
        else if (member.role === 'admin' && member.active) access.append(el('span', '', 'Все компании'), el('span', 'ta-muted', 'Административный доступ из настроек сервера'));
        else if (!member.active) access.append(el('span', '', 'Доступ отозван'));
        else if (state.company) access.append(el('span', '', roles[roleFor(member, state.company)] || 'Нет доступа'), el('span', 'ta-muted', 'в выбранной компании'));
        else {
          const assigned = (member.companies || []).filter(company => company.role !== 'none');
          access.append(el('span', '', member.scope === 'selected' ? 'Назначенные компании: ' + assigned.length : 'Все компании, кроме исключений'));
          if (assigned.length && member.scope === 'selected') access.append(el('span', 'ta-muted', assigned.map(company => company.name).slice(0, 3).join(', ') + (assigned.length > 3 ? '…' : '')));
        }
        cell(row, 'Область доступа', access);
        const actions = el('div', 'ta-row-actions');
        if (member.role === 'owner' || String(member.actor_id) === String(data.owner_id)) actions.append(el('span', 'ta-muted', 'Роль владельца неизменна'));
        else {
          actions.append(button(member.active ? 'Изменить роль' : 'Вернуть доступ', 'member-role', {id: member.actor_id}));
          if (member.active && member.role !== 'admin') actions.append(button('Компании', 'member-companies', {id: member.actor_id}));
          if (member.active) actions.append(button('Отозвать', 'member-revoke', {id: member.actor_id}, 'ta-button--danger'));
        }
        cell(row, 'Действия', actions); view.body.append(row);
      }
      area.append(view.wrap, muted('Администратор управляет всей студией. Оператор работает с доступными ему компаниями, наблюдатель — только просматривает. Административные права назначаются в настройках сервера и действуют при активной роли «Оператор».'));
    }
    function boundedNotice() {
      if (!data.more) return;
      const note = el('div', 'ta-more');
      note.append(muted('Показаны последние ' + state.limit + ' записей. Для более точного списка используйте фильтры.'));
      if (state.limit < 100) note.append(button('Показать до 100 записей', 'expand-limit'));
      area.append(note);
    }
    function renderJobs() {
      const jobs = Array.isArray(data.items) ? data.items : [];
      if (!jobs.length) { area.append(empty('Заданий не найдено', state.company || state.status ? 'Измените фильтры или обновите список.' : 'Новые задания появятся после запуска подготовки материалов.')); return; }
      const view = table(['Задание', 'Компания', 'Состояние', 'Обновлено', 'Действия'], 'ta-jobs-table');
      for (const job of jobs) {
        const row = el('tr');
        const identity = el('div', 'ta-identity'); identity.append(el('strong', '', kinds[job.kind] || job.kind || 'Задание'), el('code', 'ta-id', String(job.id).slice(0, 12)));
        cell(row, 'Задание', identity); cell(row, 'Компания', el('span', '', job.business_name || '—'));
        const status = el('div', 'ta-job-status');
        status.append(pill(statuses[job.status] || job.status, job.status === 'failed' ? 'warning' : job.status === 'done' ? 'good' : job.status === 'running' ? 'accent' : 'neutral'));
        if (job.total > 0 && job.processed >= 0) status.append(el('span', 'ta-muted', count(job.processed) + ' из ' + count(job.total)));
        if (job.stage) status.append(el('span', 'ta-job-stage', job.stage));
        cell(row, 'Состояние', status); cell(row, 'Обновлено', timeNode(job.updated_at || job.created_at));
        const actions = el('div', 'ta-row-actions');
        if (job.can_cancel === true) actions.append(button('Отменить', 'cancel-job', {id: job.id}, 'ta-button--danger'));
        else actions.append(el('span', 'ta-muted', '—'));
        cell(row, 'Действия', actions); view.body.append(row);
      }
      area.append(view.wrap); boundedNotice();
    }
    function renderAudit() {
      const entries = Array.isArray(data.items) ? data.items : [];
      if (!entries.length) { area.append(empty('Журнал пока пуст', state.company ? 'Для этой компании нет доступных записей.' : 'Здесь появятся действия с материалами, компаниями и доступом.')); return; }
      const view = table(['Когда', 'Действие', 'Компания', 'Кто'], 'ta-audit-table');
      for (const entry of entries) {
        const row = el('tr'); cell(row, 'Когда', timeNode(entry.at));
        const action = el('div', 'ta-identity');
        action.append(el('strong', '', events[entry.action] || entry.action || 'Действие'),
          el('span', 'ta-muted', [entry.entity_type, entry.entity_id ? String(entry.entity_id).slice(0, 12) : ''].filter(Boolean).join(' · ')));
        cell(row, 'Действие', action); cell(row, 'Компания', el('span', '', entry.business_name || 'Студия'));
        cell(row, 'Кто', el('span', '', entry.actor_id ? 'ID ' + entry.actor_id : 'Система')); view.body.append(row);
      }
      area.append(view.wrap); boundedNotice();
    }
    function renderData() {
      area.replaceChildren(); area.setAttribute('aria-busy', String(state.loading));
      if (state.loading) {
        const loading = el('div', 'ta-loading'); loading.setAttribute('role', 'status');
        loading.append(el('span', 'ta-spinner'), el('span', '', 'Загружаем ' + tabs[state.tab].name.toLocaleLowerCase('ru-RU') + '…'));
        area.append(loading); return;
      }
      if (state.error) {
        const card = empty('Не удалось загрузить раздел', state.error, button('Повторить загрузку', 'refresh', null, 'ta-button--primary'));
        card.setAttribute('role', 'alert'); area.append(card); return;
      }
      if (!overview) return;
      if (state.tab === 'overview') renderOverview();
      else if (state.tab === 'companies') renderCompanies();
      else if (state.tab === 'team') renderTeam();
      else if (state.tab === 'jobs') renderJobs();
      else renderAudit();
    }
    function render() {
      if (destroyed) return;
      const focusedFilter = document.activeElement && document.activeElement.dataset && document.activeElement.dataset.adminFilter;
      for (const item of nav.querySelectorAll('[data-admin-action="tab"]')) {
        if (item.dataset.tab === state.tab) item.setAttribute('aria-current', 'page'); else item.removeAttribute('aria-current');
      }
      title.textContent = tabs[state.tab].name; subtitle.textContent = tabs[state.tab].detail;
      updated.textContent = state.loadedAt ? 'Обновлено ' + date(state.loadedAt) : '';
      refreshButton.disabled = state.loading;
      renderToolbar(); renderData();
      if (focusedFilter) {
        const next = Array.from(toolbar.querySelectorAll('[data-admin-filter]')).find(input => input.dataset.adminFilter === focusedFilter);
        if (next) next.focus();
      }
    }
    async function load() {
      if (destroyed) return;
      const token = ++sequence;
      const tab = state.tab;
      const company = state.company;
      const status = state.status;
      const limit = state.limit;
      state.loading = true; state.error = null; render();
      try {
        const params = new URLSearchParams();
        if (company && tab !== 'team') params.set('business_id', company);
        if (tab === 'jobs' && status) params.set('status', status);
        if (tab === 'jobs' || tab === 'audit') params.set('limit', String(limit));
        const needOverview = !overview || tab === 'overview' || tab === 'companies';
        const overviewRequest = needOverview ? api('/admin/overview') : Promise.resolve(overview);
        const dataRequest = ['team', 'jobs', 'audit'].includes(tab)
          ? api('/admin/' + tab + (params.size ? '?' + params.toString() : '')) : Promise.resolve(null);
        const [snapshot, result] = await Promise.all([overviewRequest, dataRequest]);
        if (destroyed || token !== sequence) return;
        if (!snapshot || !Array.isArray(snapshot.companies)) throw new Error('Сервер вернул неполные сведения о компаниях.');
        if (['team', 'jobs', 'audit'].includes(tab) && (!result || !Array.isArray(result.items))) throw new Error('Сервер вернул неполный список.');
        overview = snapshot; data = result;
        state.loadedAt = needOverview && snapshot.generated_at ? snapshot.generated_at : new Date().toISOString();
        state.loading = false;
        render(); live.textContent = tabs[tab].name + ': данные обновлены.';
      } catch (error) {
        if (destroyed || token !== sequence) return;
        state.loading = false; state.error = errorText(error); render();
      }
    }
    function closeDialog(force) {
      if (!force && currentDialog && currentDialog.busy) return;
      const record = currentDialog;
      currentDialog = null; dialogSequence++;
      if (typeof dialog.close === 'function' && dialog.open) dialog.close(); else dialog.removeAttribute('open');
      dialog.replaceChildren();
      if (!destroyed && record && record.opener && record.opener.isConnected && typeof record.opener.focus === 'function') record.opener.focus();
    }
    function showDialog(titleText, detail, submitLabel, onSubmit, danger) {
      closeDialog(true);
      const id = ++dialogSequence;
      const opener = document.activeElement;
      const form = el('form', 'ta-dialog-form'); form.dataset.adminForm = 'true';
      const top = el('div', 'ta-dialog-top');
      const title = el('h2', '', titleText); title.id = uid + '-dialog-title';
      const close = button('', 'close-dialog', null, 'ta-icon-button'); close.append(icon('close')); close.setAttribute('aria-label', 'Закрыть диалог');
      top.append(title, close);
      const description = el('p', 'ta-dialog-description', detail); description.id = uid + '-dialog-description';
      const fields = el('div', 'ta-dialog-fields');
      const error = el('p', 'ta-form-error'); error.setAttribute('role', 'alert'); error.hidden = true;
      const actions = el('div', 'ta-dialog-actions');
      const cancel = button('Отмена', 'close-dialog', null, 'ta-button--quiet');
      const submit = el('button', 'ta-button ' + (danger ? 'ta-button--danger-solid' : 'ta-button--primary'), submitLabel || 'Сохранить'); submit.type = 'submit';
      actions.append(cancel); if (onSubmit) actions.append(submit);
      form.append(top, description, fields, error, actions); dialog.replaceChildren(form);
      dialog.setAttribute('aria-labelledby', title.id); dialog.setAttribute('aria-describedby', description.id);
      const record = {id, opener, form, fields, error, submit, actions, description, onSubmit, busy: false}; currentDialog = record;
      if (typeof dialog.showModal === 'function') dialog.showModal(); else dialog.setAttribute('open', '');
      return record;
    }
    function sameDialog(record) { return !destroyed && currentDialog === record && record.id === dialogSequence; }
    function focusField(record) {
      if (!sameDialog(record)) return;
      const input = record.fields.querySelector('input:not([type="checkbox"]), select, textarea');
      if (input) input.focus();
    }
    function confirmBox(record, text) {
      const wrap = el('label', 'ta-checkbox'); const input = el('input'); input.type = 'checkbox'; input.required = true;
      wrap.append(input, el('span', '', text)); record.fields.append(wrap); return input;
    }
    function changed(message) {
      closeDialog(true); overview = null; toast(message); return load();
    }
    function openCreate() {
      const record = showDialog('Новая компания', 'После создания добавьте материалы компании, подтвердите профиль и подключите канал.', 'Создать компанию', async () => {
        const value = name.input.value.trim();
        if (!value) throw new Error('Введите название компании.');
        await api('/business', {name: value});
        if (!sameDialog(record)) return;
        state.companyStatus = 'active'; state.search = ''; await changed('Компания создана.');
      });
      const name = field('Название компании', 'name', 'text', ''); name.input.required = true; name.input.maxLength = 150; name.input.autocomplete = 'organization';
      record.fields.append(name.wrap); focusField(record);
    }
    function openPause(company) {
      const id = company.id, name = company.name, paused = !company.publications_paused;
      const record = showDialog(paused ? 'Приостановить публикации?' : 'Возобновить публикации?',
        name + '. ' + (paused ? 'Согласованные материалы останутся в студии. Автоподготовка управляется отдельно.'
          : 'Согласованные материалы смогут отправляться по расписанию, в том числе если назначенное время уже прошло.'),
        paused ? 'Поставить на паузу' : 'Возобновить', async () => {
          await api('/business/' + encodeURIComponent(id) + '/pause', {paused});
          if (sameDialog(record)) await changed(name + ': публикации ' + (paused ? 'приостановлены.' : 'возобновлены.'));
        });
      record.fields.append(pill(name, 'accent'));
    }
    function openArchive(company) {
      const id = company.id, name = company.name, archived = !company.archived;
      const record = showDialog(archived ? 'Перенести компанию в архив?' : 'Восстановить компанию?',
        archived ? 'Подготовка и публикации будут остановлены. Материалы компании сохранятся.'
          : 'Компания вернётся в активный список. Публикации останутся на паузе, автоподготовка будет выключена.',
        archived ? 'Перенести в архив' : 'Восстановить', async () => {
          if (confirmation.input.value !== name) throw new Error('Название должно полностью совпадать: ' + name);
          await api('/business/' + encodeURIComponent(id) + '/archive', {archived, confirmation: confirmation.input.value});
          if (sameDialog(record)) await changed(name + (archived ? ': компания в архиве.' : ': компания восстановлена, публикации на паузе.'));
        }, archived);
      const confirmation = field('Введите название: ' + name, 'confirmation', 'text', '');
      confirmation.input.required = true; confirmation.input.maxLength = 200; confirmation.input.autocomplete = 'off';
      record.fields.append(confirmation.wrap); focusField(record);
    }
    async function openLimit(company) {
      const id = company.id, name = company.name;
      const record = showDialog('Лимит AI · ' + name, 'Загружаем текущий лимит…', 'Сохранить лимит', null);
      record.fields.append(el('p', '', 'Подождите…'));
      try {
        const usage = await api('/business/' + encodeURIComponent(id) + '/ai-limit');
        if (!sameDialog(record)) return;
        record.fields.replaceChildren(); record.description.textContent = 'Сегодня: ' + count(usage.used_today)
          + ' операций. Сутки UTC. 0 останавливает новые AI-вызовы; пустое поле оставляет только общий лимит студии.';
        const limit = field('Операций в сутки', 'limit', 'number', usage.daily_limit);
        limit.input.min = '0'; limit.input.max = '10000'; limit.input.step = '1'; limit.input.placeholder = 'Общий лимит';
        record.fields.append(limit.wrap); record.actions.append(record.submit);
        record.onSubmit = async () => {
          const value = limit.input.value.trim(); const amount = value === '' ? null : Number(value);
          if (amount !== null && (!Number.isInteger(amount) || amount < 0 || amount > 10000)) throw new Error('Укажите целое число от 0 до 10 000 или оставьте поле пустым.');
          await api('/business/' + encodeURIComponent(id) + '/ai-limit', {limit: amount});
          if (sameDialog(record)) await changed(name + ': лимит AI сохранён.');
        }; focusField(record);
      } catch (error) {
        if (!sameDialog(record)) return;
        record.fields.replaceChildren(); record.description.textContent = 'Не удалось получить лимит компании.';
        record.error.hidden = false; record.error.textContent = errorText(error);
      }
    }
    function openInvite() {
      const active = companies().filter(company => !company.archived);
      const initial = active.some(company => String(company.id) === state.company) ? state.company : '';
      const record = showDialog('Пригласить участника', 'Приглашение одноразовое и действует 24 часа. Передайте его участнику самостоятельно.', 'Создать приглашение', async () => {
        const payload = {role: role.input.value, hours: 24, max_uses: 1};
        if (company.input.value) payload.business_id = company.input.value;
        const invitation = await api('/admin/team/invite', payload);
        if (!sameDialog(record)) return;
        if (!invitation || typeof invitation.start_parameter !== 'string' || !invitation.start_parameter) throw new Error('Сервер не вернул приглашение. Обновите журнал перед повторным созданием.');
        record.onSubmit = null; record.actions.replaceChildren(button('Готово', 'close-dialog', null, 'ta-button--primary'));
        record.description.textContent = 'Приглашение создано. Скопируйте команду сейчас: после закрытия она больше не будет показана.';
        record.fields.replaceChildren();
        const label = el('label', 'ta-field'); label.append(el('span', 'ta-label', 'Команда для бота студии'));
        const value = el('textarea', 'ta-input ta-invite-value'); value.value = '/start ' + invitation.start_parameter;
        value.readOnly = true; value.rows = 3; value.autocomplete = 'off'; value.spellcheck = false;
        label.append(value); record.fields.append(label, muted('Действует до ' + date(invitation.expires_at)),
          button('Скопировать команду', 'copy-invite'));
        record.invitation = value; toast('Одноразовое приглашение создано.');
      });
      const role = field('Роль', 'role', 'select', 'reviewer', [['reviewer', 'Наблюдатель · только просмотр'], ['operator', 'Оператор · редактирование и согласование']]);
      const company = field('Доступ', 'company', 'select', initial, [['', 'Все компании студии'], ...active.map(item => [item.id, item.name])]);
      record.fields.append(role.wrap, company.wrap); focusField(record);
    }
    function openMemberRole(member, revoke) {
      const actorId = member.actor_id;
      const configuredAdmin = member.configured_admin === true || member.role === 'admin';
      const adminDetail = configuredAdmin ? ' Аккаунт указан в настройках администраторов сервера. «Оператор» даёт полный административный доступ ко всем компаниям; «Наблюдатель» или отзыв доступа отключают эти права.' : '';
      const record = showDialog(revoke ? 'Отозвать доступ участника?' : 'Изменить роль участника',
        'Telegram ID: ' + actorId + '.' + adminDetail + ' Прежние согласования перестанут действовать. Старые приглашения не вернут участнику доступ.',
        revoke ? 'Отозвать доступ' : 'Сохранить роль', async () => {
          await api('/admin/team/' + encodeURIComponent(actorId), {role: revoke ? 'none' : role.input.value});
          if (sameDialog(record)) await changed(revoke ? 'Доступ участника отозван.' : 'Роль участника обновлена.');
        }, revoke);
      const role = field('Новая роль', 'role', 'select', ['operator', 'admin'].includes(member.role) ? 'operator' : 'reviewer',
        [['reviewer', 'Наблюдатель · только просмотр'], ['operator', configuredAdmin ? 'Оператор · полный административный доступ' : 'Оператор · редактирование и согласование']]);
      if (!revoke) record.fields.append(role.wrap);
      confirmBox(record, revoke ? 'Подтверждаю отзыв доступа ко всей студии.' : configuredAdmin
        ? 'Подтверждаю выбранный уровень доступа: роль «Оператор» включает права администратора.' : 'Подтверждаю изменение прав участника.'); focusField(record);
    }
    function openMemberCompanies(member) {
      if (['owner', 'admin'].includes(member.role)) return;
      const actorId = member.actor_id;
      const available = companies().filter(company => !company.archived);
      if (!available.length) { toast('Сначала создайте активную компанию.'); return; }
      const initial = available.some(company => String(company.id) === state.company) ? state.company : String(available[0].id);
      const record = showDialog('Доступ к компаниям', 'Telegram ID: ' + actorId + '. «Только назначенные» сохраняет прежние назначения. Изменение прав отменяет прежние согласования участника.', 'Сохранить доступ', async () => {
        const business = company.input.value;
        await api('/business/' + encodeURIComponent(business) + '/team', {actor_id: Number(actorId), role: role.input.value, scope: scope.input.value});
        if (sameDialog(record)) await changed('Доступ участника к компании обновлён.');
      });
      const company = field('Компания', 'company', 'select', initial, available.map(item => [item.id, item.name]));
      const scope = field('Область доступа ко всей студии', 'scope', 'select', member.scope === 'selected' ? 'selected' : 'all',
        [['selected', 'Только назначенные компании'], ['all', 'Все компании, кроме явно закрытых']]);
      const role = field('Права в выбранной компании', 'role', 'select', roleFor(member, initial),
        [['reviewer', 'Только просмотр'], ['operator', 'Редактирование и согласование'], ['none', 'Нет доступа']]);
      if (member.role === 'reviewer') {
        const operator = Array.from(role.input.options).find(option => option.value === 'operator');
        operator.disabled = true;
        record.description.textContent += ' Чтобы разрешить редактирование, сначала измените общую роль на «Оператор».';
      }
      company.input.addEventListener('change', () => { role.input.value = roleFor(member, company.input.value); });
      record.fields.append(company.wrap, scope.wrap, role.wrap);
      confirmBox(record, 'Подтверждаю область доступа и права в этой компании.'); focusField(record);
    }
    function openCancel(job) {
      const id = job.id;
      const record = showDialog('Отменить задание?', (kinds[job.kind] || 'Задание') + ' · ' + (job.business_name || 'Компания')
        + '. Уже начатый внешний вызов может завершиться. Повторный запуск не создаётся.', 'Отменить задание', async () => {
          await api('/job/' + encodeURIComponent(id) + '/cancel', {});
          if (sameDialog(record)) await changed('Запрос на отмену задания отправлен.');
        }, true);
    }
    async function handleClick(event) {
      const control = event.target.closest && event.target.closest('[data-admin-action]');
      if (!control || !root.contains(control) || control.disabled || destroyed) return;
      event.preventDefault(); event.stopPropagation();
      const action = control.dataset.adminAction;
      try {
        if (action === 'tab') {
          if (!tabs[control.dataset.tab]) return;
          closeDialog(true); state.tab = control.dataset.tab; data = null; await load();
        } else if (action === 'refresh') { overview = null; await load(); }
        else if (action === 'expand-limit') { state.limit = 100; await load(); }
        else if (action === 'close-dialog') closeDialog();
        else if (action === 'create-company') openCreate();
        else if (action === 'invite') openInvite();
        else if (action === 'copy-invite' && currentDialog && currentDialog.invitation) {
          const record = currentDialog;
          try {
            if (!window.navigator.clipboard || !window.navigator.clipboard.writeText) throw new Error('clipboard');
            await window.navigator.clipboard.writeText(record.invitation.value);
            if (sameDialog(record)) toast('Команда скопирована.');
          } catch (_) { if (sameDialog(record)) { record.invitation.focus(); record.invitation.select(); toast('Команда выделена. Скопируйте её вручную.'); } }
        } else if (['pause-company', 'archive-company', 'company-limit', 'open-company', 'open-delivery'].includes(action)) {
          const company = findCompany(control.dataset.id); if (!company) return;
          if (action === 'pause-company' && !company.archived) openPause({...company});
          else if (action === 'archive-company') openArchive({...company});
          else if (action === 'company-limit' && !company.archived) await openLimit({...company});
          else if (action === 'open-company' && !company.archived && typeof options.navigate === 'function') await options.navigate('business', company.id);
          else if (action === 'open-delivery' && !company.archived && typeof options.navigate === 'function') await options.navigate('content', company.id);
        } else if (['member-role', 'member-revoke', 'member-companies'].includes(action)) {
          const member = (data && data.items || []).find(item => String(item.actor_id) === control.dataset.id);
          if (!member || member.role === 'owner' || String(member.actor_id) === String(data.owner_id)) return;
          if (action === 'member-companies' && member.active && member.role !== 'admin') openMemberCompanies(member);
          else if (action === 'member-revoke' && member.active) openMemberRole(member, true);
          else if (action === 'member-role') openMemberRole(member, false);
        } else if (action === 'cancel-job') {
          const job = (data && data.items || []).find(item => String(item.id) === control.dataset.id);
          if (job && job.can_cancel === true) openCancel({...job});
        }
      } catch (error) { toast(errorText(error)); }
    }
    function handleFilter(event) {
      const input = event.target;
      if (!input.dataset || !input.dataset.adminFilter || destroyed) return;
      const name = input.dataset.adminFilter;
      if (name === 'search') { state.search = input.value; if (!state.loading && !state.error) renderData(); return; }
      if (event.type !== 'change') return;
      closeDialog(true);
      if (name === 'companyStatus') { state.companyStatus = input.value; renderData(); }
      else if (name === 'company') { state.company = input.value; void load(); }
      else if (name === 'status') { state.status = input.value; void load(); }
      else if (name === 'limit') { state.limit = [25, 50, 100].includes(Number(input.value)) ? Number(input.value) : 50; void load(); }
    }
    async function handleSubmit(event) {
      if (!event.target.matches('[data-admin-form]')) return;
      event.preventDefault(); event.stopPropagation();
      const record = currentDialog;
      if (destroyed || !record || record.busy || !record.onSubmit || record.form !== event.target) return;
      if (!record.form.reportValidity()) return;
      record.busy = true; record.error.hidden = true; record.error.textContent = '';
      const label = record.submit.textContent; record.submit.textContent = 'Сохраняем…';
      const controls = Array.from(record.form.querySelectorAll('button, input, select, textarea'));
      controls.forEach(control => { control.disabled = true; });
      try { await record.onSubmit(); }
      catch (error) {
        if (sameDialog(record)) { record.error.textContent = errorText(error); record.error.hidden = false; }
      } finally {
        record.busy = false;
        if (sameDialog(record)) {
          controls.forEach(control => { control.disabled = false; }); record.submit.textContent = label;
          if (!record.error.hidden) record.error.scrollIntoView({block: 'nearest'});
        }
      }
    }
    function handleCancel(event) { if (currentDialog && currentDialog.busy) event.preventDefault(); else { event.preventDefault(); closeDialog(); } }
    root.addEventListener('click', handleClick);
    root.addEventListener('input', handleFilter);
    root.addEventListener('change', handleFilter);
    root.addEventListener('submit', handleSubmit);
    dialog.addEventListener('cancel', handleCancel);
    const controller = {
      ready: null,
      refresh() { if (destroyed) return Promise.resolve(); overview = null; return load(); },
      destroy() {
        if (destroyed) return;
        destroyed = true; sequence++; closeDialog(true);
        root.removeEventListener('click', handleClick); root.removeEventListener('input', handleFilter);
        root.removeEventListener('change', handleFilter); root.removeEventListener('submit', handleSubmit);
        dialog.removeEventListener('cancel', handleCancel); root.remove(); overview = null; data = null;
      },
    };
    controller.ready = load();
    return controller;
  }
  window.TirazhAdmin = Object.freeze({mount});
})();
