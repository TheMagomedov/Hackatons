/* Materials, content campaigns and fact review. Authentication belongs to the host. */
(function () {
  'use strict';

  const purposes = {own: 'Свой материал', idea: 'Идея', competitor: 'Конкурент'};
  const statuses = {pending: 'В очереди', running: 'Готовится', done: 'Готово', partial: 'Готово частично', failed: 'Ошибка', cancelled: 'Отменено'};
  const goals = {inform: 'Рассказать', explain: 'Объяснить', engage: 'Вовлечь'};
  const claimStatuses = {unreviewed: 'Нужна проверка', confirmed: 'Подтверждено участником', needs_changes: 'Нужны изменения', not_applicable: 'Не требует проверки'};
  let instance = 0;
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  };
  function button(text, action, data = {}, primary = false) {
    const node = el('button', 'st-button' + (primary ? ' st-button--primary' : ''), text);
    node.type = 'button'; node.dataset.studioAction = action;
    for (const [key, value] of Object.entries(data)) node.dataset[key] = String(value);
    return node;
  }
  function field(label, name, type = 'text', value = '', choices = []) {
    const wrap = el('label', 'st-field'); wrap.append(el('span', '', label));
    const input = el(['textarea', 'select'].includes(type) ? type : 'input', 'st-input');
    input.name = name;
    if (type === 'select') for (const [key, text] of choices) {
      const option = el('option', '', text); option.value = key; input.append(option);
    }
    else if (type !== 'textarea') input.type = type;
    input.value = String(value ?? ''); wrap.append(input);
    return {wrap, input};
  }
  function publicURL(value) {
    try {
      const url = new URL(value);
      return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
    } catch { return null; }
  }
  function sourceLink(url, title = 'Открыть исходную страницу') {
    const href = publicURL(url);
    if (!href) return null;
    const a = el('a', 'st-source-link', title); a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer';
    return a;
  }
  function date(value) {
    const parsed = new Date(value);
    return value && !Number.isNaN(parsed.getTime()) ? parsed.toLocaleString(undefined, {day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'}) : '—';
  }
  function message(error) { return typeof error?.message === 'string' ? error.message.slice(0, 600) : 'Не удалось получить ответ. Повторите действие.'; }
  function pill(text, tone = '') { return el('span', 'st-pill' + (tone ? ' st-pill--' + tone : ''), text); }
  function notice(text) { return el('p', 'st-notice', text); }

  function mount(container, options) {
    if (!container || typeof options?.api !== 'function' || !options.business?.id) throw new TypeError('Studio requires a company and authenticated transport.');
    const business = {...options.business}, base = '/studio/business/' + encodeURIComponent(business.id);
    const root = el('section', 'st-studio'); container.replaceChildren(root);
    const uid = 'studio-' + (++instance);
    let destroyed = false, sequence = 0, dialogSequence = 0, currentDialog = null, pollTimer = null;
    let tab = 'materials', data = [], materialCache = [], filter = '';
    const campaignAssets = new Map();
    const api = (path, body) => options.api(base + path, body);
    const writable = () => !destroyed && options.canWrite === true;
    const toast = text => { if (!destroyed) options.toast?.(text); };
    const intro = el('header', 'st-heading');
    const title = el('div'); title.append(el('p', 'eyebrow', business.name), el('h1', '', 'Материалы и кампании'),
      el('p', 'st-muted', 'Сохраните источник, подготовьте серию и проверьте факты перед публикацией.'));
    intro.append(title, button('К постам', 'posts')); root.append(intro);
    if (options.demo) root.append(notice('Демонстрационные данные. AI, проверка источников и подключения расширения имитируются. Новые материалы этой студии сохраняются только до перезагрузки вкладки.'));
    const nav = el('nav', 'st-tabs'); nav.setAttribute('aria-label', 'Разделы материалов и кампаний');
    for (const [key, text] of [['materials', 'Материалы'], ['campaigns', 'Кампании'], ['devices', 'Расширение']]) nav.append(button(text, 'tab', {tab: key}));
    root.append(nav);
    const panel = el('div', 'st-panel'); panel.setAttribute('aria-live', 'polite'); root.append(panel);

    function clearPoll() { if (pollTimer !== null) { clearTimeout(pollTimer); pollTimer = null; } }
    function closeDialog() {
      ++dialogSequence;
      if (!currentDialog) return;
      const record = currentDialog; currentDialog = null;
      if (record.timer !== null) clearTimeout(record.timer);
      if (record.node.open) record.node.close(); record.node.remove();
      if (!destroyed && record.returnFocus?.isConnected) record.returnFocus.focus();
    }
    function sameDialog(record) { return !destroyed && currentDialog === record && dialogSequence === record.epoch; }
    function dialog(title, description) {
      closeDialog();
      const node = el('dialog', 'st-dialog');
      const heading = el('h2', '', title); heading.id = uid + '-dialog-' + dialogSequence;
      node.setAttribute('aria-labelledby', heading.id);
      const body = el('div', 'st-dialog-inner'); body.append(heading);
      if (description) body.append(el('p', 'st-muted', description));
      node.append(body);
      const record = {node, body, epoch: dialogSequence, timer: null, returnFocus: document.activeElement};
      currentDialog = record; root.append(node);
      node.addEventListener('cancel', event => { event.preventDefault(); closeDialog(); });
      node.addEventListener('close', () => { if (currentDialog === record) closeDialog(); });
      if (node.showModal) node.showModal(); else node.setAttribute('open', '');
      return record;
    }
    function addForm(record, fields, label, mutate) {
      const form = el('form', 'st-form'); form.dataset.studioForm = '1';
      for (const item of fields) form.append(item.wrap || item);
      const error = el('p', 'st-error'); error.setAttribute('role', 'alert');
      const actions = el('div', 'st-actions');
      const submit = el('button', 'st-button st-button--primary', label); submit.type = 'submit';
      actions.append(submit, button('Отмена', 'close')); form.append(error, actions); record.body.append(form);
      let busy = false, requestId = null;
      form.addEventListener('input', () => { if (!busy) requestId = null; });
      form.addEventListener('change', () => { if (!busy) requestId = null; });
      form.addEventListener('submit', async event => {
        event.preventDefault();
        if (!sameDialog(record) || busy || !writable() || !form.reportValidity()) return;
        busy = true; requestId ||= crypto.randomUUID(); error.textContent = '';
        const controls = [...form.querySelectorAll('input, select, textarea, button')].map(input => [input, input.disabled]);
        for (const [input] of controls) input.disabled = true;
        submit.textContent = 'Сохраняем…';
        try { await mutate(requestId, record); }
        catch (failure) { if (sameDialog(record)) error.textContent = message(failure); }
        finally {
          busy = false;
          if (sameDialog(record)) { for (const [input, disabled] of controls) input.disabled = disabled; submit.textContent = label; }
        }
      });
      fields.find(item => item.input)?.input.focus();
      return form;
    }
    function empty(title, detail) {
      const node = el('section', 'st-empty'); node.append(el('h3', '', title), el('p', 'st-muted', detail)); panel.append(node);
    }
    function toolbar(title, detail, action) {
      const row = el('div', 'st-toolbar'), text = el('div'); text.append(el('h2', '', title), el('p', 'st-muted', detail));
      row.append(text); if (action && writable()) row.append(action); row.append(button('Обновить', 'refresh')); panel.append(row);
    }
    function renderMaterials() {
      toolbar('Входящие материалы', 'Собственные сведения, идеи и примеры конкурентов хранятся отдельно от подтверждённых источников.', button('Добавить материал', 'new-material', {}, true));
      const selection = field('Показать', 'purpose', 'select', filter, [['', 'Все материалы'], ...Object.entries(purposes)]);
      selection.input.dataset.studioFilter = 'purpose'; panel.append(selection.wrap);
      const items = data.filter(item => !filter || item.purpose === filter);
      if (!items.length) { empty('Материалов пока нет', 'Добавьте свой текст или сохраните выбранный фрагмент страницы через расширение.'); return; }
      const list = el('div', 'st-material-grid');
      for (const item of items) {
        const card = el('article', 'st-card'); card.append(pill(purposes[item.purpose] || 'Материал'), el('h3', '', item.title),
          el('p', 'st-material-excerpt', item.text.slice(0, 260)), el('p', 'st-muted st-small', 'Сохранено ' + date(item.created_at)));
        const actions = el('div', 'st-actions'); actions.append(button('Прочитать', 'material', {id: item.id}));
        if (writable()) actions.append(button('Подготовить пост', 'prepare', {id: item.id}, true), button('В архив', 'archive', {id: item.id}));
        card.append(actions); list.append(card);
      }
      panel.append(list);
    }
    function renderCampaigns() {
      campaignAssets.clear();
      toolbar('Контент-кампании', 'Серия из трёх текстовых постов: рассказать, объяснить, вовлечь. Каждый пост проходит отдельную проверку.', button('Создать кампанию', 'new-campaign', {}, true));
      if (!data.length) { empty('Подготовьте первую серию', 'Выберите от одного до пяти материалов и задайте общую тему. AI использует уместные эмодзи.'); return; }
      for (const campaign of data) {
        const card = el('article', 'st-card st-campaign');
        card.append(pill(statuses[campaign.status] || 'Статус неизвестен', ['failed', 'partial'].includes(campaign.status) ? 'warning' : ''),
          el('h3', '', campaign.name), el('p', 'st-muted', campaign.brief), el('p', 'st-small st-muted', 'Обновлено ' + date(campaign.updated_at)));
        if (campaign.error) card.append(notice(campaign.error));
        const posts = campaign.items?.length ? campaign.items : (campaign.post_ids || []).map((id, index) => ({index, post_id: id, status: 'done'}));
        const results = el('div', 'st-campaign-results'); results.setAttribute('aria-label', 'Материалы кампании');
        for (const item of posts) {
          const result = el('section', 'st-result');
          result.append(el('span', 'st-result-number', String(Number(item.index) + 1)), el('h4', '', goals[item.goal] || 'Пост'),
            el('p', 'st-muted', item.post_id ? 'Черновик готов к проверке' : statuses[item.status] || 'Ожидает подготовки'));
          if (item.post_id) result.append(button('Проверить пост', 'post', {id: item.post_id}, true));
          results.append(result);
        }
        if (posts.length) card.append(results);
        else card.append(el('p', 'st-muted', 'Результаты появятся после обработки задания. Окно можно закрыть.'));
        if (campaign.exports_error) card.append(notice('Карточки не подготовлены: ' + campaign.exports_error + '. Готовые тексты доступны для проверки.'));
        if (campaign.assets?.length) {
          const gallery = el('div', 'st-actions');
          for (const [index, asset] of campaign.assets.entries()) {
            if (!asset.asset_id) continue;
            const key = campaign.id + ':' + index; campaignAssets.set(key, {...asset});
            gallery.append(button(asset.format === 'story' ? 'Вертикальная карточка' : 'Карточка серии ' + (index + 1), 'asset', {id: key}));
          }
          card.append(gallery, el('p', 'st-small st-muted', 'Карточки сохранены для указанных версий постов. После изменения текста старый файл сам не обновится.'));
        } else card.append(el('p', 'st-small st-muted', 'Текстовые черновики. Готовые изображения появятся здесь, если их удалось подготовить.'));
        panel.append(card);
      }
      if (data.some(item => ['pending', 'running'].includes(item.status))) pollTimer = setTimeout(() => { if (!destroyed && tab === 'campaigns') void refresh(); }, 3500);
    }
    function renderDevices() {
      toolbar('Подключение расширения', 'Расширение сохраняет выбранный вами текст и ставит подготовку в очередь. Согласование и публикация остаются здесь.', button('Ввести код расширения', 'pair', {}, true));
      panel.append(notice('Откройте установленное расширение в браузере, получите код и введите его здесь. Подключение действует для «' + business.name + '» и ограничено 24 часами.'));
      if (!data.length) { empty('Активных подключений пока нет', 'Здесь появятся устройства и кнопка отзыва доступа. Вход в ваш Telegram-аккаунт расширению не передаётся.'); return; }
      for (const device of data) {
        const card = el('article', 'st-card st-device');
        card.append(el('h3', '', device.name), pill(device.revoked_at ? 'Доступ отозван' : new Date(device.expires_at) <= new Date() ? 'Срок истёк' : 'Подключено'),
          el('p', 'st-muted', 'До ' + date(device.expires_at)), el('p', 'st-muted st-small', 'Последнее обращение: ' + date(device.last_used_at)));
        if (!device.revoked_at && writable()) card.append(button('Отозвать доступ', 'revoke', {id: device.id}));
        panel.append(card);
      }
    }
    function render() {
      if (destroyed) return;
      panel.replaceChildren(); panel.setAttribute('aria-busy', 'false');
      for (const control of nav.querySelectorAll('button')) {
        if (control.dataset.tab === tab) control.setAttribute('aria-current', 'page'); else control.removeAttribute('aria-current');
      }
      ({materials: renderMaterials, campaigns: renderCampaigns, devices: renderDevices})[tab]();
    }
    async function refresh() {
      if (destroyed) return;
      clearPoll(); const request = ++sequence, target = tab;
      panel.setAttribute('aria-busy', 'true');
      if (!data.length) panel.replaceChildren(el('p', 'st-loading', 'Загружаем…'));
      try {
        const result = await api('/' + target + (target === 'materials' ? '?archived=0' : ''));
        if (destroyed || request !== sequence || target !== tab) return;
        if (!Array.isArray(result?.items)) throw new Error('Ответ студии не содержит список материалов. Обновите приложение.');
        data = result.items; if (target === 'materials') materialCache = data; render();
      } catch (failure) {
        if (destroyed || request !== sequence || target !== tab) return;
        panel.setAttribute('aria-busy', 'false');
        const block = el('section', 'st-empty'); block.setAttribute('role', 'alert');
        block.append(el('h2', '', 'Не удалось загрузить раздел'), el('p', '', message(failure)), button('Повторить загрузку', 'refresh'));
        panel.replaceChildren(block);
      }
    }
    function openMaterial(item) {
      const record = dialog(item.title, purposes[item.purpose] || 'Материал');
      record.body.append(el('p', 'st-full-text', item.text));
      const link = sourceLink(item.url); if (link) record.body.append(link);
      record.body.append(notice(item.purpose === 'own' ? 'Свой материал — ваше указание происхождения. Факты ещё нужно проверить.' : 'Идеи и примеры конкурентов не подтверждают факты вашей компании.'), button('Закрыть', 'close'));
    }
    function newMaterial() {
      const record = dialog('Добавить материал', 'Сохраните исходный текст. Он останется доступен для кампаний и проверки цитат.');
      const title = field('Название', 'title'); title.input.required = true; title.input.maxLength = 200;
      const purpose = field('Как использовать', 'purpose', 'select', 'own', Object.entries(purposes));
      const url = field('Исходная публичная страница — необязательно', 'url', 'url'); url.input.maxLength = 2048;
      purpose.input.addEventListener('change', () => {
        url.input.required = purpose.input.value === 'competitor';
        url.wrap.querySelector('span').textContent = url.input.required ? 'Публичная страница конкурента' : 'Исходная публичная страница — необязательно';
      });
      const text = field('Текст материала', 'text', 'textarea'); text.input.required = true; text.input.maxLength = 16000; text.input.rows = 8;
      addForm(record, [title, purpose, url, text], 'Сохранить материал', async requestId => {
        if (purpose.input.value === 'competitor' && !url.input.value.trim()) throw new Error('Для материала конкурента укажите исходную публичную страницу.');
        if (url.input.value.trim() && !publicURL(url.input.value.trim())) throw new Error('Укажите HTTP(S)-ссылку без логина и пароля.');
        await api('/materials', {title: title.input.value.trim(), purpose: purpose.input.value, url: url.input.value.trim(), text: text.input.value.trim(), request_id: requestId});
        if (!sameDialog(record)) return;
        closeDialog(); toast('Материал сохранён.'); await refresh();
      });
    }
    function prepare(item) {
      const record = dialog('Подготовить пост', 'Материал: ' + item.title + '. Результат будет черновиком. AI использует уместные эмодзи.');
      const brief = field('Задача для AI', 'brief', 'textarea', 'Подготовь полезный пост по материалу. Факты о нашей компании бери только из наших источников.');
      brief.input.required = true; brief.input.maxLength = 2000; brief.input.rows = 5;
      addForm(record, [brief], 'Поставить в очередь', async requestId => {
        const result = await api('/prepare', {material_id: item.id, brief: brief.input.value.trim(), request_id: requestId});
        if (!sameDialog(record)) return;
        const progress = dialog('Подготовка поста', 'Задание сохранено. Его можно дождаться здесь или открыть «Посты» позже.');
        await jobProgress(progress, result.job, result.post_ids || []);
      });
    }
    async function jobProgress(record, job, postIds) {
      if (!sameDialog(record)) return;
      const heading = el('h2', '', 'Подготовка поста'); heading.id = record.node.getAttribute('aria-labelledby');
      record.body.replaceChildren(heading, pill(statuses[job.status] || job.status),
        el('p', 'st-muted', 'Задание ' + job.id), el('p', 'st-muted', 'Публикация выполняется только после проверки готового текста.'));
      if (job.error) record.body.append(notice(job.error));
      for (const id of postIds) record.body.append(button('Проверить готовый пост', 'post', {id}, true));
      record.body.append(button('К списку постов', 'posts'), button('Закрыть', 'close'));
      if (['pending', 'running'].includes(job.status)) record.timer = setTimeout(async () => {
        if (!sameDialog(record)) return;
        try {
          const result = await api('/jobs/' + encodeURIComponent(job.id));
          if (sameDialog(record)) await jobProgress(record, result.job, result.post_ids || []);
        } catch (failure) {
          if (sameDialog(record)) record.body.append(notice(message(failure) + ' Задание сохранено; откройте список постов позже.'));
        }
      }, 3500);
      else if (job.status === 'done' && !postIds.length) record.body.append(notice('Задание завершено. Откройте список постов компании, чтобы проверить результат.'));
    }
    async function newCampaign() {
      const record = dialog('Новая контент-кампания', 'Выберите 1–5 материалов. Получатся три отдельных текстовых поста, без автоматической публикации.');
      record.body.append(el('p', 'st-loading', 'Загружаем материалы…'));
      try {
        const result = await api('/materials?archived=0');
        if (!sameDialog(record)) return;
        materialCache = result.items || [];
        record.body.querySelector('.st-loading')?.remove();
        if (!materialCache.length) { record.body.append(notice('Сначала добавьте хотя бы один материал.'), button('Закрыть', 'close')); return; }
        const name = field('Название серии', 'name'); name.input.required = true; name.input.maxLength = 120;
        const brief = field('Цель и тема', 'brief', 'textarea'); brief.input.required = true; brief.input.maxLength = 2000; brief.input.rows = 4;
        const list = el('fieldset', 'st-choice-list'); list.append(el('legend', '', 'Материалы · выберите до пяти'));
        const choices = materialCache.map(item => {
          const label = el('label', 'st-check'), input = el('input'); input.type = 'checkbox'; input.value = item.id;
          label.append(input, el('span', '', item.title + ' · ' + (purposes[item.purpose] || 'Материал'))); list.append(label); return input;
        });
        addForm(record, [name, brief, list], 'Подготовить три поста', async requestId => {
          const ids = choices.filter(input => input.checked).map(input => input.value);
          if (ids.length < 1 || ids.length > 5) throw new Error('Выберите от одного до пяти материалов.');
          await api('/campaigns', {name: name.input.value.trim(), brief: brief.input.value.trim(), material_ids: ids, request_id: requestId});
          if (!sameDialog(record)) return;
          closeDialog(); tab = 'campaigns'; data = []; toast('Кампания поставлена в очередь.'); await refresh();
        });
      } catch (failure) { if (sameDialog(record)) record.body.append(notice(message(failure)), button('Закрыть', 'close')); }
    }
    function confirmArchive(item) {
      const record = dialog('Убрать материал в архив?', '«' + item.title + '» больше не будет доступен для новых кампаний.');
      addForm(record, [], 'В архив', async () => {
        await api('/materials/' + encodeURIComponent(item.id) + '/archive', {archived: true});
        if (!sameDialog(record)) return;
        closeDialog(); await refresh(); toast('Материал перенесён в архив.');
      });
    }
    function pair() {
      const record = dialog('Подключить расширение', 'Доступ получит расширение, которое сейчас показывает этот код. Компания: «' + business.name + '».');
      const code = field('Код из расширения', 'code'); code.input.required = true; code.input.minLength = 8; code.input.maxLength = 20; code.input.autocomplete = 'one-time-code'; code.input.spellcheck = false;
      addForm(record, [code], 'Подключить к этой компании', async () => {
        const result = await api('/pairings/approve', {code: code.input.value.trim()});
        if (!sameDialog(record)) return;
        const done = dialog('Расширение подключено', (result.device_name || 'Устройство') + ' · ' + (result.company?.name || business.name));
        done.body.append(notice('Вернитесь в расширение: оно завершит подключение. Доступ можно отозвать на этой странице.'), button('Закрыть', 'close'));
        await refresh();
      });
    }
    function revoke(device) {
      const record = dialog('Отозвать доступ расширения?', device.name + ' больше не сможет читать материалы или ставить подготовку в очередь. Уже созданные черновики сохранятся.');
      addForm(record, [], 'Отозвать доступ', async () => {
        await api('/devices/' + encodeURIComponent(device.id) + '/revoke', {});
        if (!sameDialog(record)) return;
        closeDialog(); await refresh(); toast('Доступ устройства отозван.');
      });
    }
    async function click(event) {
      const control = event.target.closest('[data-studio-action]');
      if (!control || !root.contains(control) || control.disabled || destroyed) return;
      event.preventDefault();
      const {studioAction: action, id} = control.dataset;
      if (['new-material', 'prepare', 'new-campaign', 'archive', 'pair', 'revoke'].includes(action) && !writable()) return;
      if (action === 'close') { closeDialog(); return; }
      if (action === 'tab') {
        if (!['materials', 'campaigns', 'devices'].includes(control.dataset.tab)) return;
        closeDialog(); clearPoll(); tab = control.dataset.tab; data = []; await refresh(); return;
      }
      if (action === 'refresh') { await refresh(); return; }
      if (action === 'posts') { closeDialog(); await options.navigate?.('content'); return; }
      if (action === 'post') { closeDialog(); await options.openPost?.(id); return; }
      if (action === 'asset') { const asset = campaignAssets.get(id); if (asset) await options.openAsset?.({...asset}); return; }
      if (action === 'new-material') newMaterial();
      else if (action === 'new-campaign') await newCampaign();
      else if (action === 'pair') pair();
      else if (action === 'revoke') { const device = data.find(item => item.id === id); if (device && !device.revoked_at) revoke({...device}); }
      else {
        const item = materialCache.find(entry => entry.id === id);
        if (!item) return;
        if (action === 'material') openMaterial({...item});
        else if (action === 'prepare') prepare({...item});
        else if (action === 'archive') confirmArchive({...item});
      }
    }
    const onClick = event => click(event).catch(error => toast(message(error)));
    const onChange = event => { if (event.target.dataset.studioFilter === 'purpose') { filter = event.target.value; render(); } };
    root.addEventListener('click', onClick); root.addEventListener('change', onChange);
    return {ready: refresh(), refresh, destroy() {
      if (destroyed) return;
      destroyed = true; ++sequence; clearPoll(); closeDialog(); root.removeEventListener('click', onClick); root.removeEventListener('change', onChange); root.remove();
    }};
  }

  function mountPassport(container, options) {
    const {post, businessId} = options;
    const endpoint = '/studio/business/' + encodeURIComponent(businessId) + '/posts/' + encodeURIComponent(post.id) + '/passport';
    let destroyed = false, sequence = 0, busy = false, passport = null;
    const root = el('section', 'st-passport'); root.setAttribute('aria-label', 'Паспорт фактов'); container.replaceChildren(root);
    const writable = () => !destroyed && options.canWrite === true;
    function heading() { root.replaceChildren(el('h3', '', 'Паспорт фактов'), el('p', 'st-muted', 'Цитаты — кандидаты для проверки. Совпадение слов не доказывает утверждение.')); }
    function render() {
      if (destroyed) return;
      heading();
      if (options.demo) root.append(notice('Демо: цитаты и результаты проверки смоделированы.'));
      if (!passport || passport.revision !== post.revision) {
        root.append(notice(passport ? 'Текст или контекст поста изменился. Нужен паспорт для версии ' + post.revision + '.' : 'Факты этой версии ещё не разобраны.'));
        if (writable()) root.append(button('Собрать паспорт версии ' + post.revision, 'passport-build', {}, true));
        return;
      }
      root.append(el('p', 'st-small st-muted', 'Версия ' + passport.revision + ' · ' + date(passport.created_at)));
      if (!passport.claims?.length) root.append(notice('Проверяемые утверждения автоматически не выделены. Это не подтверждение достоверности всего текста.'));
      for (const claim of passport.claims || []) {
        const card = el('article', 'st-claim'); card.append(pill(claimStatuses[claim.status] || 'Нужна проверка', claim.status === 'unreviewed' || claim.status === 'needs_changes' ? 'warning' : ''), el('p', 'st-claim-text', claim.text));
        if (claim.comment) card.append(el('p', 'st-muted', claim.comment));
        if (claim.reviewed_at) card.append(el('p', 'st-small st-muted', 'Проверил участник ' + claim.reviewed_by + ' · ' + date(claim.reviewed_at)));
        const excerpts = el('details', 'st-evidence'); excerpts.append(el('summary', '', 'Точные выдержки из источников · ' + (claim.evidence || []).length));
        for (const evidence of claim.evidence || []) {
          const entry = el('section', 'st-quote'); entry.append(el('h4', '', evidence.title || 'Источник'), el('blockquote', '', evidence.excerpt));
          entry.append(el('p', 'st-small st-muted', evidence.eligible ? 'Доступен для ручной проверки' : evidence.reason || 'Этот источник не подтверждает факты компании'));
          const link = sourceLink(evidence.url); if (link) entry.append(link); excerpts.append(entry);
        }
        if (!claim.evidence?.length) excerpts.append(notice('Подходящая цитата не найдена. Проверьте исходные материалы или исправьте текст.'));
        card.append(excerpts);
        if (writable()) card.append(button('Проверить утверждение', 'passport-review', {id: claim.id}));
        root.append(card);
      }
      if (passport.disclaimer) root.append(el('p', 'st-small st-muted', passport.disclaimer));
    }
    async function request(body, suffix = '') {
      if (destroyed || busy) return;
      const epoch = ++sequence; busy = true; root.setAttribute('aria-busy', 'true');
      const controls = [...root.querySelectorAll('input, select, textarea, button')].map(node => [node, node.disabled]);
      for (const [node] of controls) node.disabled = true;
      try {
        const result = await options.api(endpoint + suffix, body);
        if (destroyed || epoch !== sequence) return;
        passport = body === undefined ? result.passport : result; render();
      } catch (error) {
        if (destroyed || epoch !== sequence) return;
        const prior = root.querySelector('.st-error'); prior?.remove();
        const failure = el('p', 'st-error', message(error)); failure.setAttribute('role', 'alert'); root.append(failure);
        if (body === undefined) root.append(button('Повторить загрузку паспорта', 'passport-load'));
      } finally {
        if (!destroyed && epoch === sequence) {
          busy = false; root.setAttribute('aria-busy', 'false'); root.querySelector('[data-passport-loading]')?.remove();
          for (const [node, disabled] of controls) if (node.isConnected) node.disabled = disabled;
        }
      }
    }
    function review(claim, target) {
      const existing = root.querySelector('[data-claim-form]'); existing?.remove();
      const form = el('form', 'st-claim-form'); form.dataset.claimForm = claim.id;
      const status = field('Решение по утверждению', 'status', 'select', claim.status, Object.entries(claimStatuses));
      const evidence = field('Подтверждающая цитата', 'evidence', 'select', claim.selected_evidence_id || '', [['', 'Выберите источник'], ...(claim.evidence || []).filter(item => item.eligible).map(item => [item.id, item.title || 'Источник'])]);
      const comment = field('Комментарий — необязательно', 'comment', 'textarea', claim.comment || ''); comment.input.maxLength = 500; comment.input.rows = 2;
      const error = el('p', 'st-error'); error.setAttribute('role', 'alert');
      const submit = el('button', 'st-button st-button--primary', 'Сохранить проверку'); submit.type = 'submit';
      form.append(status.wrap, evidence.wrap, comment.wrap, notice('Подтверждайте факт только если выбранная цитата действительно его доказывает. Материалы конкурентов и идеи не подходят.'), error, submit);
      form.addEventListener('submit', async event => {
        event.preventDefault(); event.stopPropagation(); if (!writable() || busy || !form.isConnected) return;
        if (status.input.value === 'confirmed' && !evidence.input.value) { error.textContent = 'Выберите допустимую цитату или укажите, что нужны изменения.'; return; }
        await request({revision: post.revision, status: status.input.value, comment: comment.input.value.trim(), ...(evidence.input.value ? {evidence_id: evidence.input.value} : {})}, '/claims/' + encodeURIComponent(claim.id));
      });
      target.append(form); status.input.focus();
    }
    const onClick = event => {
      const control = event.target.closest('[data-studio-action]');
      if (!control || !root.contains(control) || control.disabled || destroyed) return;
      event.preventDefault(); event.stopPropagation();
      const action = control.dataset.studioAction;
      if (action === 'passport-load') { void request(); return; }
      if (!writable()) return;
      if (action === 'passport-build') void request({revision: post.revision});
      else if (action === 'passport-review' && passport?.revision === post.revision) {
        const claim = passport.claims.find(item => item.id === control.dataset.id); if (claim) review(claim, control.closest('.st-claim'));
      }
    };
    root.addEventListener('click', onClick); heading();
    const loading = el('p', 'st-muted', 'Загружаем паспорт…'); loading.dataset.passportLoading = '1'; root.append(loading);
    return {ready: request(), destroy() { destroyed = true; ++sequence; root.removeEventListener('click', onClick); root.remove(); }};
  }
  window.TirazhStudio = Object.freeze({mount, mountPassport});
})();
