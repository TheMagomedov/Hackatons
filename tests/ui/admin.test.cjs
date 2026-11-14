const {test} = require('node:test');
const assert = require('node:assert/strict');
const {adminHost,dispatch,deferred,tick} = require('./admin-host.cjs');

test('the real module refuses nonowners before any data request',async () => {
  const app = adminHost({owner:false}); await app.controller.ready;
  assert.equal(app.requests.length,0);
  assert.match(app.container.textContent,/Доступ ограничен/);
  await app.controller.refresh();
  assert.equal(app.requests.length,0);
  app.controller.destroy();
  assert.equal(app.container.childElementCount,0);
});

test('overview is read-only and distinguishes configured services from verified availability',async () => {
  const app = adminHost(); await app.controller.ready;
  assert.deepEqual(app.requests,[{url:'/admin/overview',body:undefined}]);
  assert.match(app.container.textContent,/Настроен · не проверен/);
  assert.match(app.container.textContent,/не проверка доступности/);
  assert.equal(app.container.querySelector('.ta-notice').hidden,true);
  const preview = adminHost({demo:true}); await preview.controller.ready;
  assert.equal(preview.container.querySelector('.ta-notice').hidden,false);
  assert.match(preview.container.textContent,/Изолированный просмотр/);
});

test('late success and failure from a previous tab cannot replace the current journal',async () => {
  for (const fail of [false,true]) {
    const app = adminHost(); await app.controller.ready;
    const old = deferred();
    app.setResponder((url,body) => url.startsWith('/admin/jobs') ? old.promise : app.defaultResponder(url,body));
    const jobs = app.click('tab',{tab:'jobs'}); await tick();
    await app.click('tab',{tab:'audit'});
    assert.equal(app.container.querySelector('.ta-title').textContent,'Журнал');
    if (fail) old.reject(new Error('Obsolete private error'));
    else old.resolve({items:[{id:'obsolete',business_name:'Obsolete private company',status:'failed'}]});
    await jobs;
    assert.equal(app.container.querySelector('.ta-title').textContent,'Журнал');
    assert.doesNotMatch(app.container.textContent,/Obsolete private/);
    assert.match(app.container.textContent,/Журнал пока пуст/);
  }
});

test('destroy invalidates in-flight reads and cannot remove a replacement screen',async () => {
  const gate = deferred();
  const app = adminHost({respond:() => gate.promise});
  app.controller.destroy();
  const replacement = app.document.createElement('section'); replacement.textContent = 'Другой раздел';
  app.container.append(replacement);
  gate.resolve(app.overview); await app.controller.ready;
  assert.equal(app.container.textContent,'Другой раздел');
  assert.deepEqual(app.toasts,[]);
  await app.controller.refresh(); app.controller.destroy();
  assert.equal(app.requests.length,1);
  assert.equal(app.container.textContent,'Другой раздел');
});

test('403 on refresh clears prior company data and offers an explicit retry',async () => {
  const app = adminHost(); await app.controller.ready;
  await app.click('tab',{tab:'companies'});
  assert.match(app.container.textContent,/Компания А/);
  app.setResponder(() => Promise.reject(Object.assign(new Error('Private server detail'),{status:403})));
  await app.controller.refresh();
  assert.doesNotMatch(app.container.textContent,/Компания А|Private server detail/);
  assert.match(app.container.textContent,/Доступ администратора недоступен/);
  assert.ok(app.action('refresh'));
  assert.ok(app.requests.every(request => request.body === undefined));
});

test('closing a pending limit dialog and opening another company preserves the new target',async () => {
  const app = adminHost(); await app.controller.ready;
  await app.click('tab',{tab:'companies'});
  const first = deferred();
  app.setResponder((url,body) => url === '/business/one/ai-limit' && body === undefined
    ? first.promise : app.defaultResponder(url,body));
  const oldDialog = app.click('company-limit',{id:'one'}); await tick();
  await app.click('close-dialog');
  await app.click('company-limit',{id:'two'});
  first.resolve({used_today:999,daily_limit:888}); await oldDialog;
  assert.match(app.container.querySelector('dialog').textContent,/Компания Б/);
  assert.doesNotMatch(app.container.querySelector('dialog').textContent,/999|888/);
  app.input('limit').value = '23';
  await app.submit();
  assert.deepEqual(app.requests.filter(request => request.body !== undefined),[
    {url:'/business/two/ai-limit',body:{limit:23}},
  ]);
});

test('company filtering invalidates a pending limit dialog before its response arrives',async () => {
  const app = adminHost(); await app.controller.ready;
  await app.click('tab',{tab:'companies'});
  const gate = deferred();
  app.setResponder((url,body) => url === '/business/one/ai-limit' ? gate.promise : app.defaultResponder(url,body));
  const opening = app.click('company-limit',{id:'one'}); await tick();
  await app.filter('companyStatus','archived');
  gate.resolve({used_today:999,daily_limit:888}); await opening;
  assert.equal(app.container.querySelector('dialog').open,false);
  assert.equal(app.form(),null);
  assert.doesNotMatch(app.container.textContent,/999|888/);
  assert.ok(app.requests.every(request => request.body === undefined));
});

test('archive requires exact company name and a pending submission is never sent twice',async () => {
  const app = adminHost(); await app.controller.ready;
  await app.click('tab',{tab:'companies'});
  await app.click('archive-company',{id:'one'});
  app.input('confirmation').value = 'Другое название';
  await app.submit();
  assert.equal(app.requests.filter(request => request.body !== undefined).length,0);
  assert.match(app.container.querySelector('.ta-form-error').textContent,/должно полностью совпадать/);
  app.input('confirmation').value = 'Компания А';
  const pending = deferred();
  app.setResponder((url,body) => body !== undefined ? pending.promise : app.defaultResponder(url,body));
  const form = app.form();
  const saving = app.submit(form); await tick();
  await app.submit(form);
  assert.deepEqual(app.requests.filter(request => request.body !== undefined),[
    {url:'/business/one/archive',body:{archived:true,confirmation:'Компания А'}},
  ]);
  const close = app.action('close-dialog');
  assert.equal(close.disabled,true);
  pending.resolve({saved:true}); await saving;
  assert.equal(app.container.querySelector('dialog').open,false);
});

test('an acknowledged mutation after destroy cannot refresh, toast or overwrite the next screen',async () => {
  const app = adminHost(); await app.controller.ready;
  await app.click('tab',{tab:'companies'}); await app.click('pause-company',{id:'one'});
  const pending = deferred();
  app.setResponder((url,body) => body !== undefined ? pending.promise : app.defaultResponder(url,body));
  const saving = app.submit(); await tick();
  const count = app.requests.length;
  app.controller.destroy();
  const next = app.document.createElement('section'); next.textContent = 'Новый раздел'; app.container.append(next);
  pending.resolve({saved:true}); await saving;
  assert.equal(app.container.textContent,'Новый раздел');
  assert.equal(app.requests.length,count,'No automatic reload or replay after leaving the module');
  assert.deepEqual(app.toasts,[]);
});

test('old mutation completion cannot close a newer dialog after switching admin tabs',async () => {
  const app = adminHost(); await app.controller.ready;
  await app.click('tab',{tab:'companies'}); await app.click('pause-company',{id:'one'});
  const pending = deferred();
  app.setResponder((url,body) => body !== undefined ? pending.promise : app.defaultResponder(url,body));
  const saving = app.submit(); await tick();
  await app.click('tab',{tab:'team'}); await app.click('invite');
  const current = app.form();
  pending.resolve({saved:true}); await saving;
  assert.equal(app.form(),current);
  assert.equal(app.container.querySelector('dialog').open,true);
  assert.match(app.container.querySelector('dialog').textContent,/Пригласить участника/);
  assert.equal(app.container.querySelector('.ta-title').textContent,'Команда');
});

test('company permissions use the explicit company and actor selected in the dialog',async () => {
  const app = adminHost(); await app.controller.ready;
  await app.click('tab',{tab:'team'}); await app.click('member-companies',{id:'42'});
  const company = app.container.querySelector('dialog').querySelectorAll('select').find(item => item.name === 'company');
  company.value = 'two'; await dispatch(company,'change');
  const role = app.container.querySelector('dialog').querySelectorAll('select').find(item => item.name === 'role');
  const scope = app.container.querySelector('dialog').querySelectorAll('select').find(item => item.name === 'scope');
  role.value = 'reviewer'; scope.value = 'selected';
  app.container.querySelector('dialog').querySelector('input[type="checkbox"]').checked = true;
  await app.submit();
  assert.deepEqual(app.requests.filter(request => request.body !== undefined),[
    {url:'/business/two/team',body:{actor_id:42,role:'reviewer',scope:'selected'}},
  ]);
});

test('crafted owner-management actions cannot open a role or revocation form',async () => {
  const app = adminHost(); await app.controller.ready;
  await app.click('tab',{tab:'team'});
  const root = app.container.querySelector('.ta-admin');
  for (const action of ['member-role','member-revoke','member-companies']) {
    const control = app.document.createElement('button'); control.dataset.adminAction = action; control.dataset.id = '1';
    root.append(control); await dispatch(control,'click'); control.remove();
    assert.equal(app.form(),null,action);
  }
  assert.ok(app.requests.every(request => request.body === undefined));
});
