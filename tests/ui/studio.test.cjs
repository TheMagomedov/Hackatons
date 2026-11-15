const {test} = require('node:test');
const assert = require('node:assert/strict');
const {studioHost,dispatch,deferred,tick} = require('./studio-host.cjs');

test('studio isolates company requests, renders text literally, and reviewer cannot trigger writes',async () => {
  const host = studioHost({write:false,respond:async () => ({items:[{id:'m1',title:'<script>private()</script>',text:'<img onerror=attack()>',purpose:'competitor'}]})});
  await host.controller.ready;
  assert.match(host.container.textContent,/<script>private\(\)<\/script>/);
  assert.equal(host.container.querySelectorAll('script').length,0);
  assert.equal(host.container.querySelectorAll('img').length,0);
  assert.throws(() => host.action('new-material'));
  assert.throws(() => host.action('prepare'));
  const crafted = host.document.createElement('button'); crafted.dataset.studioAction='new-material'; host.container.querySelector('.st-studio').append(crafted);
  await dispatch(crafted,'click');
  assert.equal(host.form(),null);
  assert.equal(host.requests.length,1);
  assert.equal(host.requests[0].url,'/studio/business/one/materials?archived=0');
});

test('obsolete material success or failure cannot replace the latest tab',async () => {
  for (const fail of [false,true]) {
    const gate=deferred();
    const host=studioHost({respond:url => url.includes('/materials') ? gate.promise : Promise.resolve({items:[]})});
    await host.click('tab',{tab:'devices'});
    assert.match(host.container.textContent,/Подключение расширения/);
    if (fail) gate.reject(new Error('OLD PRIVATE ERROR')); else gate.resolve({items:[{id:'old',title:'OLD PRIVATE MATERIAL',text:'old',purpose:'own'}]});
    await host.controller.ready;
    assert.match(host.container.textContent,/Подключение расширения/);
    assert.doesNotMatch(host.container.textContent,/OLD PRIVATE/);
  }
});

test('destroy stops reads, timers and old callbacks without erasing the new workspace',async () => {
  const gate=deferred();const host=studioHost({respond:() => gate.promise});
  host.controller.destroy();
  host.container.textContent='Новая компания';
  gate.resolve({items:[{id:'old',title:'Old',text:'Old',purpose:'own'}]});
  await host.controller.ready; await host.fireTimers();
  assert.equal(host.container.textContent,'Новая компания');
  assert.equal(host.requests.length,1);
});

test('material submit blocks duplicate clicks and preserves request ID for an explicit uncertain retry',async () => {
  const host=studioHost();await host.controller.ready;await host.click('new-material');
  host.input('title').value='Новая заметка';host.input('text').value='Собственный текст';
  const first=deferred();host.setResponder((_url,body) => body ? first.promise : Promise.resolve({items:[]}));
  const pending=host.submit();await host.submit();
  assert.equal(host.requests.filter(item => item.body).length,1);
  const requestId=host.requests.at(-1).body.request_id;
  assert.equal(host.requests.at(-1).body.url,'','A manually written own note does not invent a source URL');
  first.reject(new Error('Соединение прервано'));await pending;
  assert.match(host.container.textContent,/Соединение прервано/);
  assert.equal(host.requests.filter(item => item.body).length,1,'No automatic POST retry');
  host.setResponder(async (_url,body) => body ? {saved:true} : {items:[]});await host.submit();
  const writes=host.requests.filter(item => item.body);
  assert.equal(writes.length,2);assert.equal(writes[1].body.request_id,requestId);
  assert.equal(writes[1].url,'/studio/business/one/materials');
});

test('competitor material explicitly requires its public source while own notes do not',async () => {
  const host=studioHost();await host.controller.ready;await host.click('new-material');
  host.input('title').value='Пример конкурента';host.input('text').value='Исходная цитата';
  const purpose=host.form().querySelector('select[name="purpose"]');purpose.value='competitor';
  await dispatch(purpose,'change');
  assert.equal(host.input('url').required,true);await host.submit();
  assert.equal(host.requests.filter(item => item.body).length,0);
  host.input('url').value='https://example.com/article';await host.submit();
  assert.equal(host.requests.filter(item => item.body).length,1);
  assert.equal(host.requests.find(item => item.body).body.url,'https://example.com/article');
});

test('late material save cannot close a new form or retarget a different company',async () => {
  const host=studioHost();await host.controller.ready;await host.click('new-material');
  host.input('title').value='A';host.input('text').value='A';
  const gate=deferred();host.setResponder((_url,body) => body ? gate.promise : Promise.resolve({items:[]}));
  const pending=host.submit();await host.click('close');await host.click('tab',{tab:'devices'});await host.click('pair');
  host.input('code').value='ABCD-1234';gate.resolve({id:'saved'});await pending;
  assert.equal(host.input('code').value,'ABCD-1234');
  assert.match(host.container.textContent,/Подключить расширение/);
  assert.equal(host.requests.filter(item => item.body)[0].url,'/studio/business/one/materials');
});

test('a pending campaign material selection does not overwrite a later pairing dialog',async () => {
  const host=studioHost();await host.controller.ready;await host.click('tab',{tab:'campaigns'});
  const gate=deferred();host.setResponder(url => url.includes('/materials') ? gate.promise : Promise.resolve({items:[]}));
  const pending=host.click('new-campaign');await host.click('tab',{tab:'devices'});await host.click('pair');
  gate.resolve({items:host.materials});await pending;
  assert.ok(host.input('code'));assert.equal(host.input('brief'),undefined);
});

test('campaign needs 1–5 materials and keeps partial results and export failure truthful',async () => {
  const host=studioHost();await host.controller.ready;await host.click('tab',{tab:'campaigns'});await host.click('new-campaign');
  host.input('name').value='Серия';host.input('brief').value='Тема';await host.submit();
  assert.match(host.container.textContent,/Выберите от одного до пяти/);
  assert.equal(host.requests.filter(item => item.body).length,0);
  await host.click('close');
  host.setResponder(async () => ({items:[{id:'c1',name:'Частичная серия',brief:'Тема',status:'partial',post_ids:['p1'],
    items:[{index:0,goal:'inform',status:'done',post_id:'p1'},{index:1,goal:'explain',status:'failed',post_id:null}],
    exports_error:'Экспорт недоступен',assets:[]}]}));
  await host.click('refresh');
  assert.match(host.container.textContent,/Готово частично/);assert.match(host.container.textContent,/Экспорт недоступен/);
  await host.click('post',{id:'p1'});assert.deepEqual(host.posts,['p1']);
  assert.throws(() => host.action('asset'));
});

test('real campaign assets are opened using supplied authenticated callback',async () => {
  const host=studioHost();await host.controller.ready;
  host.setResponder(async () => ({items:[{id:'c',name:'Серия',brief:'Тема',status:'done',items:[],post_ids:[],
    assets:[{asset_id:'a1',format:'story',post_id:'p1',revision:2}]}]}));
  await host.click('tab',{tab:'campaigns'});await host.click('asset');
  assert.equal(host.assets[0].asset_id,'a1');assert.equal(host.assets[0].revision,2);
});

function passport() {
  return {post_id:'p1',revision:2,created_at:'2026-11-14T12:00:00Z',disclaimer:'Ручная проверка',claims:[{
    id:'claim1',text:'Срок составляет 3 дня',status:'unreviewed',kind:'number',comment:'',evidence:[
      {id:'own',title:'Наш документ',excerpt:'Срок составляет 3 дня.',eligible:true,url:'https://example.com/terms'},
      {id:'competitor',title:'Конкурент',excerpt:'2 дня.',eligible:false,reason:'Чужие факты',url:'javascript:attack()'},
    ],
  }]};
}

test('passport renders exact candidate quotes and requires eligible evidence for manual confirmation',async () => {
  const value=passport();const host=studioHost({passport:true,respond:async (_url,body) => body ? value : {passport:value}});
  await host.controller.ready;
  assert.match(host.container.textContent,/Нужна проверка/);
  assert.equal(host.container.querySelectorAll('blockquote')[0].textContent,'Срок составляет 3 дня.');
  assert.equal(host.container.querySelectorAll('a').length,1,'Unsafe and non-HTTP URLs are not links');
  await host.click('passport-review');
  assert.equal(host.input('evidence').children.length,2,'Only the prompt and one eligible source');
  host.input('status').value='confirmed';await host.submit();
  assert.equal(host.requests.filter(item => item.body).length,0);
  assert.match(host.container.textContent,/Выберите допустимую цитату/);
  host.input('evidence').value='own';await host.submit();
  const request=host.requests.find(item => item.body);
  assert.equal(request.url,'/studio/business/one/posts/p1/passport/claims/claim1');
  assert.deepEqual(request.body,{revision:2,status:'confirmed',comment:'',evidence_id:'own'});
});

test('passport form never bubbles into the host publication form handler',async () => {
  const value=passport();const host=studioHost({passport:true,respond:async () => ({passport:value})});await host.controller.ready;
  let bubbled=0;host.container.addEventListener('submit',() => { bubbled++; });
  await host.click('passport-review');host.input('status').value='confirmed';await host.submit();
  assert.equal(bubbled,0,'Even a validation failure stops the outer generic form handler');
});

test('passport read-only access and revision changes cannot reuse an old confirmation',async () => {
  const value=passport();const reviewer=studioHost({passport:true,write:false,respond:async () => ({passport:value})});await reviewer.controller.ready;
  assert.throws(() => reviewer.action('passport-review'));
  const next=studioHost({passport:true,post:{id:'p1',revision:3},respond:async () => ({passport:value})});await next.controller.ready;
  assert.match(next.container.textContent,/версии 3/);assert.throws(() => next.action('passport-review'));
  assert.ok(next.action('passport-build'));
});

test('obsolete passport response cannot attach to a newer post dialog',async () => {
  const gate=deferred(),host=studioHost({passport:true,respond:() => gate.promise});
  host.controller.destroy();host.container.textContent='Другой пост';gate.resolve({passport:passport()});await host.controller.ready;
  assert.equal(host.container.textContent,'Другой пост');
});

test('pairing and revoke are explicit company-bound writes with no credential display',async () => {
  const host=studioHost();await host.controller.ready;await host.click('tab',{tab:'devices'});await host.click('pair');
  host.input('code').value='TEST-CODE';
  host.setResponder(async (url,body) => body ? {approved:true,device_name:'Browser',company:{id:'one',name:'Компания А'}}
    : {items:[{id:'device',name:'Browser',expires_at:'2030-01-01T00:00:00Z'}]});
  await host.submit();
  assert.equal(host.requests.find(item => item.body).url,'/studio/business/one/pairings/approve');
  assert.deepEqual(host.requests.find(item => item.body).body,{code:'TEST-CODE'});
  await host.click('close');await host.click('revoke',{id:'device'});
  assert.equal(host.requests.filter(item => item.body).length,1,'Opening confirmation does not revoke');
  await host.submit();
  assert.equal(host.requests.filter(item => item.body).at(-1).url,'/studio/business/one/devices/device/revoke');
  assert.doesNotMatch(host.container.textContent,/Bearer|access_token|initData/);
});
