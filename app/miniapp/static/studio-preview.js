"use strict";
// This adapter is explicitly injected only by the local preview server. No network or tokens.
if (document.body.dataset.mode === 'preview') window.TirazhStudioPreview = (() => {
  const spaces = new Map(), requests = new Map();
  const now = () => new Date().toISOString();
  const clone = value => structuredClone(value);
  function company(preview, id, dayKey) {
    const state = preview.api('/state?business=' + encodeURIComponent(id), 'GET', undefined, dayKey);
    if (state.business.id !== id) throw new Error('Демонстрационная компания не найдена.');
    if (!spaces.has(id)) spaces.set(id, {materials: [{id: 'sample-own-' + id, business_id: id,
      title: 'Пример собственного материала', purpose: 'own', text: 'Демонстрационная заметка: три шага проверки публикации — текст, изображение, канал.',
      url: '', created_at: now(), captured_at: now(), created_by: 10001, archived: false}],
      campaigns: [], devices: [], jobs: new Map(), passports: new Map(), postMaterials: new Map()});
    return {state, space: spaces.get(id)};
  }
  function idempotent(companyId, action, body, work) {
    if (!body.request_id) throw new Error('Нужен идентификатор действия.');
    const key = companyId + ':' + action + ':' + body.request_id;
    if (requests.has(key)) return clone(requests.get(key));
    const result = work(); requests.set(key, clone(result)); return clone(result);
  }
  function api(url, method, body, preview, dayKey) {
    const [pathname] = url.split('?'), parts = pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (parts[0] !== 'studio' || parts[1] !== 'business') throw new Error('Неизвестный адрес студии.');
    const id = parts[2], {state, space} = company(preview, id, dayKey), route = parts[3];
    if (route === 'materials') {
      if (method === 'GET') return {items: clone(space.materials.filter(item => !item.archived))};
      if (parts[5] === 'archive') {
        const item = space.materials.find(material => material.id === parts[4]);
        if (!item) throw new Error('Материал не найден.'); item.archived = body.archived === true; return clone(item);
      }
      return idempotent(id, 'material', body, () => {
        if (!body.title?.trim() || !body.text?.trim() || !['own', 'idea', 'competitor'].includes(body.purpose)) throw new Error('Заполните название, текст и тип материала.');
        if (body.purpose === 'competitor' && !body.url?.trim()) throw new Error('Для материала конкурента укажите исходную публичную страницу.');
        const item = {id: crypto.randomUUID(), business_id: id, title: body.title, text: body.text, url: body.url || '',
          purpose: body.purpose, created_at: now(), captured_at: now(), created_by: 10001, archived: false};
        space.materials.unshift(item); return item;
      });
    }
    if (route === 'prepare' || route === 'campaigns' && method === 'POST') {
      return idempotent(id, route, body, () => {
        const ids = route === 'prepare' ? [body.material_id] : body.material_ids;
        const materials = (ids || []).map(item => space.materials.find(material => material.id === item && !material.archived));
        if (!materials.length || materials.length > 5 || materials.some(item => !item)) throw new Error('Выберите действующий материал этой компании.');
        const count = route === 'prepare' ? 1 : 3;
        const titles = ['💡 Рассказать', '🔎 Объяснить', '💬 Обсудить'];
        const posts = preview.addStudioPosts(id, Array.from({length: count}, (_, index) => titles[index] + '\nДемонстрационный черновик для «' + state.business.name + '».\n'
          + body.brief.slice(0, 450) + '\nМатериал: ' + materials[0].title + '\nПроверьте факты и сформулируйте окончательный текст перед публикацией.'));
        for (const post of posts) space.postMaterials.set(post.id, ids);
        const job = {id: crypto.randomUUID(), business_id: id, status: 'done', stage: 'done', processed: count, total: count, created_at: now()};
        space.jobs.set(job.id, {job, post_ids: posts.map(post => post.id)});
        if (route === 'prepare') return {job, material_id: ids[0], post_ids: posts.map(post => post.id)};
        const campaign = {id: crypto.randomUUID(), business_id: id, name: body.name, brief: body.brief,
          material_ids: ids, job_id: job.id, status: 'done', created_at: now(), updated_at: now(), post_ids: posts.map(post => post.id),
          items: posts.map((post, index) => ({index, goal: ['inform', 'explain', 'engage'][index], post_id: post.id, status: 'done'})), assets: [], error: null};
        space.campaigns.unshift(campaign); return campaign;
      });
    }
    if (route === 'campaigns') {
      if (!parts[4]) return {items: clone(space.campaigns)};
      const campaign = space.campaigns.find(item => item.id === parts[4]);
      if (!campaign) throw new Error('Кампания не найдена.'); return clone(campaign);
    }
    if (route === 'jobs') {
      const job = space.jobs.get(parts[4]); if (job) return clone(job);
      const regular = preview.api('/job/' + encodeURIComponent(parts[4]), 'GET', undefined, dayKey);
      if (regular.business_id !== id) throw new Error('Задание другой компании.');
      return {job: clone(regular), post_ids: regular.status === 'done' ? [regular.id] : []};
    }
    if (route === 'posts' && parts[5] === 'passport') {
      const post = preview.api('/post/' + encodeURIComponent(parts[4]), 'GET', undefined, dayKey);
      if (post.business_id !== id) throw new Error('Пост другой компании.');
      const key = post.id + ':' + post.revision;
      if (method === 'GET') return {passport: clone(space.passports.get(key) || null)};
      if (body.revision !== post.revision) throw new Error('Откройте текущую версию поста.');
      if (parts[6] === 'claims') {
        const passport = space.passports.get(key), claim = passport?.claims.find(item => item.id === parts[7]);
        if (!claim) throw new Error('Утверждение не найдено.');
        if (!['unreviewed', 'confirmed', 'needs_changes', 'not_applicable'].includes(body.status)) throw new Error('Выберите результат проверки.');
        if (body.status === 'confirmed' && !claim.evidence.some(item => item.id === body.evidence_id && item.eligible)) throw new Error('Выберите допустимую цитату.');
        Object.assign(claim, {status: body.status, comment: body.comment || '', reviewed_by: 10001, reviewed_at: now()}); return clone(passport);
      }
      if (!space.passports.has(key)) {
        const materialIds = space.postMaterials.get(post.id) || [], materials = space.materials.filter(item => materialIds.includes(item.id));
        space.passports.set(key, {post_id: post.id, revision: post.revision, created_at: now(),
          claims: [{id: crypto.randomUUID(), text: post.text.slice(0, 250), kind: 'characteristic', status: 'unreviewed', comment: '', reviewed_by: null, reviewed_at: null,
            evidence: materials.map(item => ({id: item.id, source_type: 'material', source_id: item.id, title: item.title, url: item.url,
              excerpt: item.text.slice(0, 700), eligible: item.purpose === 'own', reason: item.purpose === 'own' ? '' : 'Идеи и материалы конкурентов не подтверждают факты компании.', captured_at: item.captured_at}))}],
          disclaimer: 'Демонстрационный паспорт. Настоящий разбор текста и проверка источников не выполнялись.'});
      }
      return clone(space.passports.get(key));
    }
    if (route === 'pairings' && parts[4] === 'approve') {
      if (!body.code?.trim()) throw new Error('Введите код для демонстрации.');
      const device = {id: crypto.randomUUID(), name: 'Демонстрационное расширение', business_id: id, actor_id: 10001,
        created_at: now(), expires_at: new Date(Date.now() + 86400000).toISOString(), revoked_at: null, last_used_at: null};
      space.devices.unshift(device);
      return {approved: true, device_name: device.name, company: {id, name: state.business.name}};
    }
    if (route === 'devices') {
      if (method === 'GET') return {items: clone(space.devices)};
      const device = space.devices.find(item => item.id === parts[4]);
      if (!device) throw new Error('Устройство не найдено.'); device.revoked_at = now(); return {revoked: true};
    }
    throw new Error('Действие недоступно в демонстрации.');
  }
  return Object.freeze({handles: url => url.startsWith('/studio/'), api});
})();
