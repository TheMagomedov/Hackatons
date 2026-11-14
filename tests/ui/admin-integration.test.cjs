// Exercise real app.js navigation/session/access boundaries with a tiny admin lifecycle stub.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {application,jsonReply,deferred,tick} = require('./app-host.cjs');

const owner = {role:'owner',can_write:true,can_admin:true};
const operator = {role:'operator',can_write:true,can_admin:false};
const reviewer = {role:'reviewer',can_write:false,can_admin:false};

function adminModule(ready = () => Promise.resolve()) {
  const mounts = [];
  const module = {mount(root,options) {
    const entry = {root,options,destroyed:0,refreshed:0};
    mounts.push(entry);
    root.innerHTML = '<section>Owner administration fixture</section>';
    return {
      ready:ready(entry),
      refresh() { entry.refreshed++; return Promise.resolve(); },
      destroy() { entry.destroyed++; root.innerHTML = ''; },
    };
  }};
  return {module,mounts};
}

function click(app,dataset) {
  const control = {dataset,disabled:false};
  return app.listeners.get('document:click')({target:{closest:() => control},preventDefault() {}});
}

test('admin entry needs an explicit live owner grant and remains outside the five-item dock',async () => {
  for (const access of [owner,operator,reviewer,null,{role:'owner',can_write:true},
    {role:'owner',can_write:false,can_admin:true},{role:'owner',can_write:true,can_admin:'true'},
    {role:'operator',can_write:true,can_admin:true},{role:'reviewer',can_write:false,can_admin:true}]) {
    const admin = adminModule();
    const app = await application(access,false,{admin:admin.module});
    const granted = access === owner;
    const entry = app.nodes.get('[data-admin-entry]');
    assert.equal(entry.hidden,!granted);
    assert.equal(entry.disabled,!granted);
    assert.equal(app.run('canAdmin()'),granted);
    assert.equal(app.nav.length,5,'Admin is a header entry, not an extra bottom navigation item');
    assert.ok(app.nav.every(item => item.dataset.view !== 'admin'));
    const before = app.requests.length;
    await click(app,{view:'admin'}); // Crafted event bypasses the hidden button.
    assert.equal(admin.mounts.length,granted ? 1 : 0);
    if (!granted) {
      assert.equal(app.requests.length,before,'Unauthorized navigation does not query admin data');
      assert.equal(app.context.location.hash,'#overview');
      assert.equal(app.nodes.get('#main').dataset.screen,'overview');
    }
  }
});

test('direct owner #admin uses the current signed session and does not require an active company',async () => {
  const admin = adminModule(entry => entry.options.api('/admin/overview'));
  const app = await application(owner,false,{hash:'#admin',admin:admin.module,configure:data => {
    data.businesses = []; data.business = null;
  }});
  assert.equal(admin.mounts.length,1);
  assert.equal(admin.mounts[0].options.isOwner,true);
  assert.equal(admin.mounts[0].options.demo,false);
  assert.equal(app.nodes.get('#main').dataset.screen,'admin');
  assert.equal(app.nodes.get('#main').dataset.business,'');
  assert.equal(app.nodes.get('#workspace').disabled,true);
  assert.equal(app.nodes.get('[data-admin-entry]').getAttribute('aria-current'),'page');
  assert.ok(app.nav.every(item => item.getAttribute('aria-current') === null));
  assert.equal(app.context.location.reloads,0);
  assert.equal(app.requests.length,2);
  assert.ok(app.requests.every(({options}) => options.method === 'GET'));
  assert.ok(app.requests.every(({options}) => options.headers['X-Telegram-Init-Data'] === 'test-only'));
  assert.ok(app.requests.some(({url}) => url.endsWith('/admin/overview')));
});

test('direct non-owner hash never mounts administration, even with a forged can_admin field',async () => {
  for (const access of [operator,reviewer,null,{role:'operator',can_write:true,can_admin:true}]) {
    const admin = adminModule();
    const app = await application(access,false,{hash:'#admin',admin:admin.module});
    assert.equal(admin.mounts.length,0);
    assert.match(app.nodes.get('#main').innerHTML,/Доступ ограничен/);
    assert.equal(app.requests.length,1,'Only the authorized state endpoint is requested');
    assert.ok(app.requests.every(({url}) => !url.includes('/admin/')));
  }
});

test('returning from administration selects the captured company without losing the Telegram session',async () => {
  const admin = adminModule();
  const app = await application(owner,false,{admin:admin.module,hash:'#admin',configure:data => {
    data.businesses.push({id:'two',name:'Вторая компания'});
  }});
  const second = {...app.data,business:{...app.data.business,id:'two',name:'Вторая компания'}};
  app.setResponder(url => url.includes('/state?business=two') ? jsonReply(second) : app.defaultResponder(url));
  await admin.mounts[0].options.navigate('business','two');
  assert.equal(admin.mounts[0].destroyed,1);
  assert.equal(app.run('businessId'),'two');
  assert.equal(app.nodes.get('#main').dataset.screen,'business');
  assert.equal(app.nodes.get('#main').dataset.business,'two');
  assert.equal(app.nodes.get('#workspace').disabled,false);
  assert.equal(app.context.location.hash,'#business');
  assert.equal(app.context.location.reloads,0);
  assert.ok(app.requests.every(({options}) => options.headers['X-Telegram-Init-Data'] === 'test-only'));
  assert.ok(app.requests.every(({options}) => options.method === 'GET'));
});

test('leaving admin destroys a pending controller; late readiness cannot replace the destination',async () => {
  const gate = deferred();
  const admin = adminModule(() => gate.promise);
  const app = await application(owner,false,{admin:admin.module});
  const pending = app.run('navigate("admin")');
  await tick();
  assert.equal(admin.mounts.length,1);
  await app.run('navigate("reports")');
  assert.equal(admin.mounts[0].destroyed,1);
  assert.equal(app.nodes.get('#main').dataset.screen,'reports');
  gate.resolve(); await pending;
  assert.equal(app.nodes.get('#main').dataset.screen,'reports');
  assert.doesNotMatch(app.nodes.get('#main').innerHTML,/Owner administration fixture/);
  assert.equal(app.nodes.get('nav-reports').getAttribute('aria-current'),'page');
});

test('refresh rechecks owner access and destroys prior admin content before a denied response renders',async () => {
  const admin = adminModule();
  const app = await application(owner,false,{admin:admin.module,hash:'#admin'});
  const state = deferred();
  app.setResponder(() => state.promise);
  const refreshing = app.run('refresh({transition:true})');
  assert.equal(admin.mounts[0].destroyed,1);
  assert.equal(app.nodes.get('#main').dataset.screen,'loading');
  assert.doesNotMatch(app.nodes.get('#main').innerHTML,/Owner administration fixture/);
  state.resolve(jsonReply({...app.data,access:operator}));
  await refreshing;
  assert.equal(admin.mounts.length,1,'A former grant must not survive state refresh');
  assert.equal(app.nodes.get('[data-admin-entry]').hidden,true);
  assert.match(app.nodes.get('#main').innerHTML,/Доступ ограничен/);
});

test('hash navigation and pagehide use the same administration lifecycle',async () => {
  const admin = adminModule();
  const app = await application(owner,false,{admin:admin.module});
  app.context.location.hash = '#admin';
  app.listeners.get('window:hashchange')(); await tick();
  assert.equal(admin.mounts.length,1);
  assert.equal(app.nodes.get('#main').dataset.screen,'admin');
  app.listeners.get('window:pagehide')();
  assert.equal(admin.mounts[0].destroyed,1);
  app.listeners.get('window:pagehide')();
  assert.equal(admin.mounts[0].destroyed,1,'Repeated pagehide is idempotent');
});

test('a missing admin bundle gives recovery instructions instead of a blank page or partial data',async () => {
  const app = await application(owner,false,{hash:'#admin'});
  assert.match(app.nodes.get('#main').innerHTML,/Панель не загрузилась/);
  assert.match(app.nodes.get('#main').innerHTML,/Повторить загрузку/);
  assert.ok(app.requests.every(({url}) => !url.includes('/admin/')));
});

test('admin preview supplies isolated read data and rejects administrative mutations without transport',async () => {
  const admin = adminModule(entry => entry.options.api('/admin/overview'));
  const app = await application(undefined,true,{hash:'#admin',admin:admin.module});
  assert.equal(admin.mounts.length,1);
  assert.equal(admin.mounts[0].options.demo,true);
  assert.equal(app.run('canAdmin()'),true);
  const snapshot = await app.run('api("/admin/overview")');
  assert.equal(snapshot.runtime_mode,'preview');
  assert.equal(snapshot.integrations.external_access_checked,false);
  const before = snapshot.counts.companies;
  for (const call of ['api("/business",{name:"Не создавать из панели"})',
    'api("/admin/team/invite",{role:"operator"})','api("/job/example/cancel",{})']) {
    await assert.rejects(app.run(call),/демонстрационный просмотр/);
  }
  assert.equal((await app.run('api("/admin/overview")')).counts.companies,before);
  assert.equal(app.requests.length,0,'Preview does not reach the connected transport');
});

for (const action of ['company-team','company-ai-limit']) {
  for (const destination of ['company','page']) {
    test(`late ${action} response cannot open a dialog after changing ${destination}`,async () => {
      const app = await application(owner,false,{configure:data => {
        data.businesses.push({id:'two',name:'Вторая компания'});
      }});
      const gate = deferred();
      const suffix = action === 'company-team' ? '/team' : '/ai-limit';
      const second = {...app.data,business:{...app.data.business,id:'two',name:'Вторая компания'}};
      app.setResponder(url => url.endsWith('/business/one'+suffix) ? gate.promise
        : url.includes('/state?business=two') ? jsonReply(second) : app.defaultResponder(url));
      const opening = click(app,{action});
      await tick();
      if (destination === 'company') {
        app.nodes.get('#workspace').value = 'two';
        await app.listeners.get('#workspace:change')();
      } else await app.run('navigate("reports")');
      const payload = action === 'company-team'
        ? {items:[{actor_id:42,workspace_role:'operator',scope:'selected',role:'reviewer'}]}
        : {used_today:5,daily_limit:9};
      gate.resolve(jsonReply(payload)); await opening;
      assert.ok(!app.nodes.get('#dialog').open,'An obsolete response must not show its form');
      assert.doesNotMatch(app.nodes.get('#dialog-body').innerHTML,new RegExp('data-form="'+action+'"'));
      assert.ok(app.requests.every(({options}) => options.method === 'GET'));
    });
  }
  test(`${action} form binds the company selected when its GET started`,async () => {
    const app = await application(owner);
    app.setResponder(() => jsonReply(action === 'company-team'
      ? {items:[{actor_id:42,workspace_role:'operator',scope:'selected',role:'reviewer'}]}
      : {used_today:5,daily_limit:9}));
    await click(app,{action});
    assert.match(app.nodes.get('#dialog-body').innerHTML,new RegExp('data-form="'+action+'" data-id="one"'));
    assert.equal(app.nodes.get('#dialog').open,true);
  });
}
