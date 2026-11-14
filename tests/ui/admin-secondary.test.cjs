// Secondary administrator regressions against the real access/app/admin source files.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {application,jsonReply} = require('./app-host.cjs');
const {adminHost,dispatch} = require('./admin-host.cjs');

const secondary = {role:'admin',can_write:true,can_admin:true};

function mountedAdmin() {
  const mounts = [];
  return {mounts,module:{mount(root,options) {
    const record = {root,options,destroyed:0}; mounts.push(record);
    root.innerHTML = '<section>Administrative data fixture</section>';
    return {ready:Promise.resolve(),refresh:async () => {},destroy() {
      record.destroyed++; root.innerHTML = '';
    }};
  }}};
}

test('a secondary administrator needs both explicit boolean flags to enter or write',async () => {
  for (const access of [secondary,{role:'admin'},
    {role:'admin',can_write:true},{role:'admin',can_write:true,can_admin:false},
    {role:'admin',can_write:false,can_admin:true},{role:'admin',can_write:true,can_admin:'true'},
    {role:'admin',can_write:'true',can_admin:true},{role:'operator',can_write:true,can_admin:true}]) {
    const admin = mountedAdmin();
    const app = await application(access,false,{admin:admin.module,hash:'#admin'});
    const allowed = access === secondary;
    assert.equal(app.run('canAdmin()'),allowed);
    assert.equal(app.nodes.get('[data-admin-entry]').hidden,!allowed);
    assert.equal(admin.mounts.length,allowed ? 1 : 0);
    if (access.role === 'admin') {
      assert.equal(app.run('canWrite()'),allowed);
      assert.equal(app.run('currentAccess().role'),allowed ? 'admin' : 'unknown');
      if (!allowed) {
        const requests = app.requests.length;
        await assert.rejects(app.run('api("/business",{name:"Denied"})'),/Доступ для просмотра/);
        assert.equal(app.requests.length,requests);
      }
    }
  }
});

test('secondary admin sees management in the company page and passes its own role to the panel',async () => {
  const admin = mountedAdmin();
  const app = await application(secondary,false,{admin:admin.module});
  await app.run('navigate("business")');
  for (const title of ['API для интеграций','Команда и доступ','Архив компании']) {
    assert.ok(app.nodes.get('#main').innerHTML.includes(title),title);
  }
  await app.run('navigate("admin")');
  assert.equal(admin.mounts.length,1);
  assert.equal(admin.mounts[0].options.role,'admin');
  assert.equal(admin.mounts[0].options.isOwner,true,'Legacy mount flag carries the verified administration grant');
  assert.equal(app.context.location.reloads,0);
  assert.ok(app.requests.every(({options}) => options.headers['X-Telegram-Init-Data'] === 'test-only'));
  assert.ok(app.requests.every(({options}) => options.method === 'GET'));
});

test('ordinary operators still lack administration and owner management sections',async () => {
  const app = await application({role:'operator',can_write:true,can_admin:false});
  await app.run('navigate("business")');
  assert.doesNotMatch(app.nodes.get('#main').innerHTML,/API для интеграций|Команда и доступ|Архив компании/);
  assert.equal(app.nodes.get('[data-admin-entry]').hidden,true);
  assert.equal(app.run('canWrite()'),true,'Normal operator work remains available');
});

test('a refreshed downgrade removes secondary admin content and the header entry',async () => {
  const admin = mountedAdmin();
  const app = await application(secondary,false,{admin:admin.module,hash:'#admin'});
  app.setResponder(() => jsonReply({...app.data,access:{role:'reviewer',can_write:false,can_admin:false}}));
  await app.run('refresh({transition:true})');
  assert.equal(admin.mounts[0].destroyed,1);
  assert.equal(admin.mounts.length,1);
  assert.equal(app.nodes.get('[data-admin-entry]').hidden,true);
  assert.doesNotMatch(app.nodes.get('#main').innerHTML,/Administrative data fixture/);
  assert.match(app.nodes.get('#main').innerHTML,/Доступ ограничен/);
});

test('the real secondary admin module labels the current user as administrator',async () => {
  const app = adminHost({role:'admin'}); await app.controller.ready;
  assert.match(app.container.querySelector('.ta-side-note').textContent,/Администратор/);
  assert.doesNotMatch(app.container.querySelector('.ta-side-note').textContent,/Владелец/);
  assert.ok(app.requests.every(request => request.body === undefined));
});

test('active configured admins have all-company status and no misleading company restriction control',async () => {
  const app = adminHost({role:'admin'});
  Object.assign(app.team.items[1],{role:'admin',configured_admin:true,scope:'all',companies:[]});
  await app.controller.ready; await app.click('tab',{tab:'team'});
  const controls = app.container.querySelectorAll('[data-admin-action]');
  assert.ok(!controls.some(control => control.dataset.adminAction === 'member-companies' && control.dataset.id === '42'));
  assert.match(app.container.textContent,/Административный доступ из настроек сервера/);
  const forged = app.document.createElement('button');
  forged.dataset.adminAction = 'member-companies'; forged.dataset.id = '42';
  app.container.querySelector('.ta-admin').append(forged);
  await dispatch(forged,'click');
  assert.equal(app.form(),null,'A crafted event cannot promise ineffective company restrictions');
  assert.ok(app.requests.every(request => request.body === undefined));
});

test('editing an active admin defaults to its operator membership and names the full admin grant',async () => {
  const app = adminHost({role:'admin'});
  Object.assign(app.team.items[1],{role:'admin',configured_admin:true,scope:'all',companies:[]});
  await app.controller.ready; await app.click('tab',{tab:'team'}); await app.click('member-role',{id:'42'});
  assert.equal(app.input('role').value,'operator','Saving unchanged must not accidentally downgrade an admin');
  const dialog = app.container.querySelector('dialog');
  assert.match(dialog.textContent,/полный административный доступ/);
  assert.match(dialog.textContent,/Наблюдатель.*отзыв доступа отключают/);
  const role = app.input('role');
  assert.ok(role.children.every(option => option.value !== 'owner' && option.value !== 'admin'),
    'The form changes ordinary ACL membership, never the server admin configuration');
});

for (const inactive of [false,true]) {
  test(`returning configured ${inactive ? 'revoked' : 'reviewer'} membership to operator requires explicit admin warning`,async () => {
    const app = adminHost({role:'admin'});
    Object.assign(app.team.items[1],{role:inactive ? 'none' : 'reviewer',active:!inactive,configured_admin:true});
    await app.controller.ready; await app.click('tab',{tab:'team'}); await app.click('member-role',{id:'42'});
    const dialog = app.container.querySelector('dialog');
    assert.match(dialog.textContent,/Аккаунт указан в настройках администраторов/);
    assert.match(dialog.textContent,/Оператор.*полный административный доступ ко всем компаниям/);
    app.input('role').value = 'operator';
    await app.submit();
    assert.ok(app.requests.every(request => request.body === undefined),'Confirmation is required before elevating membership');
    dialog.querySelector('input[type="checkbox"]').checked = true;
    await app.submit();
    assert.deepEqual(app.requests.filter(request => request.body !== undefined),[
      {url:'/admin/team/42',body:{role:'operator'}},
    ]);
  });
}

test('secondary admin cannot open a mutation form for the canonical owner',async () => {
  const app = adminHost({role:'admin'}); await app.controller.ready; await app.click('tab',{tab:'team'});
  const root = app.container.querySelector('.ta-admin');
  for (const action of ['member-role','member-revoke','member-companies']) {
    const forged = app.document.createElement('button'); forged.dataset.adminAction = action; forged.dataset.id = '1';
    root.append(forged); await dispatch(forged,'click'); forged.remove();
    assert.equal(app.form(),null,action);
  }
  assert.ok(app.requests.every(request => request.body === undefined));
});

test('the company permission form excludes effective admins while retaining ordinary participants',async () => {
  const app = await application(secondary);
  app.setResponder(() => jsonReply({items:[
    {actor_id:1,workspace_role:'owner',role:'owner',scope:'all'},
    {actor_id:42,workspace_role:'admin',role:'admin',scope:'all'},
    {actor_id:43,workspace_role:'operator',role:'reviewer',scope:'selected'},
  ]}));
  const control = {disabled:false,dataset:{action:'company-team'}};
  await app.listeners.get('document:click')({target:{closest:() => control},preventDefault() {}});
  const html = app.nodes.get('#dialog-body').innerHTML;
  assert.match(html,/<option value="43">/);
  assert.doesNotMatch(html,/<option value="(?:1|42)">/);
  assert.match(html,/Права администраторов меняются/);
});
