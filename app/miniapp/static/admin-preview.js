"use strict";

// Explicit development preview only. The live server never serves this file.
// Reads use demo workspaces; administrative mutations are deliberately unavailable.
if (document.body.dataset.mode === "preview") window.TirazhAdminPreview = (() => {
  const stamp = () => new Date().toISOString();
  const ownerId = 10001;
  function snapshot(preview, dayKey) {
    const initial = preview.api('/state', 'GET', undefined, dayKey);
    const states = initial.businesses.map(item => preview.api('/state?business=' + encodeURIComponent(item.id), 'GET', undefined, dayKey));
    const jobs = states.flatMap(entry => {
      const control = preview.api('/business/' + encodeURIComponent(entry.business.id) + '/control', 'GET', undefined, dayKey);
      return (control.jobs || []).map(job => ({
        id: job.id, business_id: entry.business.id, business_name: entry.business.name,
        kind: job.kind || 'prepare', status: job.status, stage: job.stage || '',
        processed: job.processed || 0, total: job.total || 1, created_at: job.created_at || stamp(),
        updated_at: job.updated_at || job.created_at || stamp(), started_at: job.started_at || null,
        finished_at: job.finished_at || null, requested_by: ownerId,
        can_cancel: ['pending', 'running'].includes(job.status),
      }));
    });
    const companies = states.map(entry => {
      const b = entry.business, counts = entry.counts || {}, queue = jobs.filter(j => j.business_id === b.id);
      return {
        id: b.id, name: b.name, archived: false, profile_confirmed: Boolean(b.profile_confirmed),
        channel_connected: Boolean(b.channel_id), publications_paused: Boolean(b.publications_paused),
        automation_enabled: Boolean(b.automation_enabled), ai_daily_limit: null, ai_used_today: queue.length,
        posts_total: counts.total || 0, posts_review: counts.review || 0, posts_approved: counts.approved || 0,
        posts_published: counts.published || 0, posts_failed: counts.failed || 0,
        posts_delivery_unknown: counts.delivery_unknown || 0,
        jobs_pending: queue.filter(j => j.status === 'pending').length,
        jobs_running: queue.filter(j => j.status === 'running').length,
        jobs_failed: queue.filter(j => j.status === 'failed').length,
      };
    });
    return {companies, jobs};
  }
  function api(url, method, body, preview, dayKey) {
    if (method !== 'GET') throw new Error('Это демонстрационный просмотр. Управление доступом и заданиями доступно в рабочей студии владельцу и назначенным администраторам.');
    const [pathname, query] = url.split('?'), params = new URLSearchParams(query);
    const {companies, jobs} = snapshot(preview, dayKey);
    const total = key => companies.reduce((sum, company) => sum + company[key], 0);
    if (pathname === '/admin/overview') return {
      generated_at: stamp(), runtime_mode: 'preview',
      counts: {companies: companies.length, active_companies: companies.length, archived_companies: 0,
        ...Object.fromEntries(['posts_total', 'posts_review', 'posts_approved', 'posts_published', 'posts_failed', 'posts_delivery_unknown', 'jobs_pending', 'jobs_running', 'jobs_failed'].map(key => [key, total(key)]))},
      usage: {used_today: jobs.length, running: total('jobs_running'), done_today: jobs.filter(j => j.status === 'done').length,
        failed_today: total('jobs_failed'), day_start: stamp().slice(0, 10) + 'T00:00:00+00:00', daily_limit: 100,
        parallel_limit: 1, period_timezone: 'UTC'},
      integrations: {telegram: false, vk: false, text: 'demo', images: 'demo', moderation: false,
        knowledge: false, video: false, external_access_checked: false}, companies,
    };
    if (pathname === '/admin/team') return {owner_id: ownerId, items: [
      {actor_id: ownerId, role: 'owner', active: true, scope: 'all', granted_at: null, revoked_at: null, companies: []},
      {actor_id: 10002, role: 'operator', active: true, scope: 'selected', granted_at: stamp(), revoked_at: null,
        companies: companies.slice(0, 1).map(b => ({id: b.id, name: b.name, role: 'operator'}))},
      {actor_id: 10003, role: 'reviewer', active: true, scope: 'all', granted_at: stamp(), revoked_at: null, companies: []},
    ]};
    if (pathname === '/admin/jobs') {
      const filtered = jobs.filter(j => (!params.get('business_id') || params.get('business_id') === j.business_id)
        && (!params.get('status') || params.get('status') === j.status));
      const limit = Math.min(100, Math.max(1, Number(params.get('limit')) || 50));
      return {items: filtered.slice(0, limit), more: filtered.length > limit};
    }
    if (pathname === '/admin/audit') return {items: companies.filter(b => !params.get('business_id') || params.get('business_id') === b.id)
      .map((b, index) => ({id: index + 1, at: stamp(), entity_type: 'business', entity_id: b.id,
        action: 'created', business_id: b.id, business_name: b.name, actor_id: ownerId})), more: false};
    const limit = /^\/business\/([^/]+)\/ai-limit$/.exec(pathname);
    if (limit) {
      const company = companies.find(b => b.id === decodeURIComponent(limit[1]));
      if (!company) throw new Error('Демонстрационная компания не найдена.');
      return {daily_limit: null, used_today: company.ai_used_today};
    }
    const team = /^\/business\/([^/]+)\/team$/.exec(pathname);
    if (team) return {items: [
      {actor_id: 10002, workspace_role: 'operator', role: 'operator', scope: 'selected'},
      {actor_id: 10003, workspace_role: 'reviewer', role: 'reviewer', scope: 'all'},
    ]};
    return preview.api(url, method, body, dayKey);
  }
  return Object.freeze({handles: (url, method, view) => url.startsWith('/admin/') || view === 'admin' && method === 'POST'
    || view === 'admin' && /^\/business\/[^/]+\/(ai-limit|team)$/.test(url), api});
})();
