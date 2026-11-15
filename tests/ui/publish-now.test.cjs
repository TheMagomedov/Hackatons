const {test} = require('node:test');
const assert = require('node:assert/strict');
const {application,jsonReply,deferred,tick} = require('./app-host.cjs');
const owner={role:'owner',can_write:true,can_admin:true};
const post=(extra={}) => ({id:'p1',business_id:'one',text:'Точный текст <без HTML>',revision:7,status:'review',
  profile_version:1,channel_id:'@example',image_asset_id:null,warnings:[],used_source_ids:[],created_at:'2026-11-14T12:00:00Z',
  scheduled_at:'2030-01-01T09:00:00Z',...extra});

test('publish-now has a separate exact-version confirmation and preserves scheduled approval',async () => {
  const app=await application(owner);app.context.post=post();app.run('showPost(post)');
  const first=app.nodes.get('#dialog-body').innerHTML;
  assert.match(first,/data-action="review-publish-now"[^>]*data-revision="7"/);
  assert.match(first,/data-action="approve"/,'Scheduled approval remains a separate action');
  assert.doesNotMatch(first,/data-action="confirm-publish-now"/);
  app.run('showPost(post,{publishNow:true})');
  const confirmation=app.nodes.get('#dialog-body').innerHTML;
  assert.match(confirmation,/Опубликовать сейчас\?/);
  assert.match(confirmation,/@example/);assert.match(confirmation,/Сейчас/);
  assert.match(confirmation,/Точный текст &lt;без HTML&gt;/);
  assert.match(confirmation,/data-action="confirm-publish-now"[^>]*data-revision="7"/);
  assert.match(confirmation,/Прежнее время заменится текущим/);
  assert.doesNotMatch(confirmation,/data-action="approve"/);
  assert.equal(app.requests.filter(item => item.options.method==='POST').length,0,'Opening either review does not publish');
});

test('reviewer, stale context, missing channel and unsafe statuses have no immediate publication control',async () => {
  for (const [access,entry] of [
    [{role:'reviewer',can_write:false},post()],
    [owner,post({profile_version:0})],[owner,post({channel_id:null})],
    ...['published','publishing','failed','delivery_unknown','rejected'].map(status => [owner,post({status})]),
  ]) {
    const app=await application(access);app.context.post=entry;app.run('showPost(post,{publishNow:true})');
    assert.doesNotMatch(app.nodes.get('#dialog-body').innerHTML,/data-action="(?:confirm-publish-now|review-publish-now)"/);
    await assert.rejects(app.run('publishReviewedPost("p1",7)'));
    assert.equal(app.requests.filter(item => item.options.method==='POST').length,0);
  }
});

test('actual image must decode before immediate publication even if a disabled button is bypassed',async () => {
  const app=await application(owner);app.context.post=post({image_asset_id:'actual-image'});app.run('showPost(post,{publishNow:true})');
  assert.match(app.nodes.get('#dialog-body').innerHTML,/confirm-publish-now[^>]*disabled data-requires-image/);
  await assert.rejects(app.run('publishReviewedPost("p1",7)'),/загрузки изображения/);
  assert.equal(app.requests.filter(item => item.options.method==='POST').length,0);
  const image={src:'blob:loaded',naturalWidth:1080,naturalHeight:1350,complete:true};
  const body=app.nodes.get('#dialog-body');body.querySelector=selector => selector==='.preview-art img' ? image : null;
  app.setResponder(async () => jsonReply(post({status:'approved',revision:8,image_asset_id:'actual-image'})));
  await app.run('publishReviewedPost("p1",7)');
  assert.equal(app.requests.filter(item => item.options.method==='POST').length,1);
});

test('duplicate immediate clicks produce one request and queued response never claims publication',async () => {
  const app=await application(owner);app.context.post=post();app.run('showPost(post,{publishNow:true})');
  const gate=deferred();app.setResponder(() => gate.promise);
  const pending=app.run('publishReviewedPost("p1",7)');await app.run('publishReviewedPost("p1",7)');
  assert.equal(app.requests.filter(item => item.options.method==='POST').length,1);
  const sent=app.requests.at(-1);assert.equal(sent.url,'./api/post/p1/publish-now');assert.deepEqual(JSON.parse(sent.options.body),{revision:7});
  gate.resolve(jsonReply(post({status:'approved',revision:8,scheduled_at:new Date().toISOString()})));await pending;
  assert.match(app.nodes.get('#dialog-body').innerHTML,/Версия 8/);
  assert.match(app.nodes.get('#toast').textContent,/Дождитесь отправки/);
  assert.doesNotMatch(app.nodes.get('#toast').textContent,/опубликован/i);
});

test('uncertain publication failure is not replayed automatically and preserves the reviewed version',async () => {
  const app=await application(owner);app.context.post=post();app.run('showPost(post,{publishNow:true})');
  app.setResponder(async () => { throw new Error('Ответ не получен'); });
  await assert.rejects(app.run('publishReviewedPost("p1",7)'),/Ответ не получен/);
  await tick();assert.equal(app.requests.filter(item => item.options.method==='POST').length,1);
  assert.equal(app.run('postReview.revision'),7);
  app.setResponder(async () => jsonReply(post({status:'published',revision:8})));
  await app.run('publishReviewedPost("p1",7)');
  const writes=app.requests.filter(item => item.options.method==='POST');assert.equal(writes.length,2);
  assert.equal(writes[0].options.body,writes[1].options.body,'Explicit retry uses the same exact reviewed revision');
  assert.equal(app.nodes.get('#toast').textContent,'Пост опубликован.');
});

test('late publication success or failure cannot touch the next dialog or company',async () => {
  for (const fail of [false,true]) {
    const app=await application(owner);app.context.post=post();app.run('showPost(post,{publishNow:true})');
    const gate=deferred();app.setResponder(() => gate.promise);
    const pending=app.run('publishReviewedPost("p1",7)');
    app.run('businessId="two"; showDialog("Новая форма другой компании")');
    if (fail) gate.reject(new Error('OLD FAILURE'));else gate.resolve(jsonReply(post({status:'published',revision:8})));
    await pending;
    assert.equal(app.nodes.get('#dialog-body').innerHTML,'Новая форма другой компании');
    assert.doesNotMatch(app.nodes.get('#toast').textContent,/опубликован|OLD FAILURE/);
  }
});

function manualForm(app,publish) {
  const save={disabled:false,textContent:'Сохранить черновик',dataset:{}},proceed={disabled:false,textContent:'К публикации',dataset:{submitIntent:'publish'}};
  const form={dataset:{form:'manual-post',id:'one',revision:'0'},isConnected:true,
    values:[['text','Текст, введённый вручную'],['text_only','on']],elements:[save,proceed],
    querySelector:selector => selector==='[type="submit"]' ? save : null};
  app.context.FormData=function(value) { return new Map(value.values); };
  app.nodes.get('#dialog').open=true;
  return {form,event:{target:form,submitter:publish?proceed:save,preventDefault() {}}};
}

test('manual save and go-to-publication first create a draft; only second intent opens final review',async () => {
  for (const publish of [false,true]) {
    const app=await application(owner);const fixture=manualForm(app,publish);
    app.setResponder((url,options) => options.method==='POST' ? Promise.resolve(jsonReply(post({text:'Текст, введённый вручную',revision:1}))) : app.defaultResponder(url));
    await app.listeners.get('#dialog:submit')(fixture.event);
    const writes=app.requests.filter(item => item.options.method==='POST');assert.equal(writes.length,1);
    assert.equal(writes[0].url,'./api/business/one/draft');
    assert.equal(JSON.parse(writes[0].options.body).text,'Текст, введённый вручную');
    assert.equal(app.nodes.get('#dialog-body').innerHTML.includes('data-action="confirm-publish-now"'),publish);
    assert.ok(!writes.some(item => item.url.includes('publish-now')),'Saving never approves or publishes automatically');
  }
});

test('preview manual text-only publication is explicit, simulated and idempotent',async () => {
  const app=await application(owner,true);
  const draft=await app.run('api("/business/demo/draft",{text:"Мой текст",image_asset_id:null,request_id:"manual"})');
  assert.equal(draft.status,'review');assert.equal(draft.image_asset_id,null);
  app.context.post=draft;app.run('showPost(post,{publishNow:true})');
  await app.run('publishReviewedPost(post.id,1)');
  assert.equal(app.nodes.get('#toast').textContent,'Демо: публикация имитирована.');
  const result=await app.run('api("/post/"+post.id+"/publish-now",{revision:1})');
  assert.equal(result.status,'published');assert.equal(result.revision,2);
  assert.equal(app.requests.length,0);
});

test('generated results open a fresh review without unseen approval',async () => {
  const app=await application(owner);
  app.setResponder(url => url.includes('/studio/business/one/jobs/') ? Promise.resolve(jsonReply({job:{status:'done'},post_ids:['p1']}))
    : url.endsWith('/post/p1') ? Promise.resolve(jsonReply(post())) : app.defaultResponder(url));
  await app.run('watchJob({id:"job1",status:"done"},"one",{openReview:true})');
  assert.equal(app.nodes.get('#main').dataset.screen,'content');
  assert.match(app.nodes.get('#dialog-body').innerHTML,/Проверка публикации/);
  assert.match(app.nodes.get('#dialog-body').innerHTML,/Точный текст/);
  assert.doesNotMatch(app.nodes.get('#dialog-body').innerHTML,/data-action="confirm-publish-now"/);
  assert.ok(app.requests.every(item => item.options.method==='GET'));
});
