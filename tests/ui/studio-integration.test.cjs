const {test} = require('node:test');
const assert = require('node:assert/strict');
const {application,jsonReply,deferred,tick} = require('./app-host.cjs');
const owner={role:'owner',can_write:true,can_admin:true};
function studioModule(ready = () => Promise.resolve()) {
  const mounts=[];
  return {mounts,module:{mount(root,options) {
    const record={root,options,destroyed:0};mounts.push(record);root.innerHTML='Studio fixture';
    return {ready:ready(record),destroy() { record.destroyed++;root.innerHTML=''; }};
  }}};
}

test('studio entry is visible without a sixth navigation tab; reviewer receives read-only module',async () => {
  for (const access of [owner,{role:'operator',can_write:true},{role:'reviewer',can_write:false}]) {
    const studio=studioModule(),app=await application(access,false,{studio:studio.module});
    assert.match(app.nodes.get('#main').innerHTML,/Материалы и кампании/);
    assert.equal(app.nav.length,5);await app.run('navigate("studio")');
    assert.equal(studio.mounts[0].options.business.id,'one');
    assert.equal(studio.mounts[0].options.canWrite,access.can_write);
    assert.equal(app.nodes.get('#workspace').disabled,false);
    assert.equal(app.context.location.hash,'#studio');
    assert.ok(app.requests.every(item => item.options.method==='GET'));
  }
});

test('company switch and navigation destroy studio before the next state can arrive',async () => {
  const gate=deferred(),studio=studioModule(() => gate.promise);
  const app=await application(owner,false,{hash:'#studio',studio:studio.module});
  assert.equal(studio.mounts.length,1);
  const switching=app.run('navigate("business")');await switching;
  assert.equal(studio.mounts[0].destroyed,1);gate.resolve();await tick();
  assert.equal(app.nodes.get('#main').dataset.screen,'business');
});

test('late studio post cannot open in the company selected afterwards',async () => {
  const studio=studioModule(),app=await application(owner,false,{hash:'#studio',studio:studio.module});
  const gate=deferred();app.setResponder(() => gate.promise);
  const pending=studio.mounts[0].options.openPost('p1');
  app.run('businessId="two"; ++pageRequest; disposeStudio()');
  gate.resolve(jsonReply({id:'p1',business_id:'one',text:'PRIVATE OLD',revision:1,status:'review'}));await pending;
  assert.doesNotMatch(app.nodes.get('#dialog-body').innerHTML,/PRIVATE OLD/);
});

test('preview campaigns and passport are isolated, explicit and idempotent without network',async () => {
  const app=await application(owner,true);
  const prefix='/studio/business/demo';
  app.context.input={title:'Свой материал',text:'Три шага проверки.',purpose:'own',url:'',request_id:'m1'};
  const material=await app.run('api("'+prefix+'/materials",input)');
  app.context.campaign={name:'Демо-серия',brief:'Объясни процесс',material_ids:[material.id],request_id:'c1'};
  const first=await app.run('api("'+prefix+'/campaigns",campaign)');
  const duplicate=await app.run('api("'+prefix+'/campaigns",campaign)');
  assert.equal(first.id,duplicate.id);assert.equal(first.post_ids.length,3);
  const post=await app.run('api("/post/'+first.post_ids[0]+'")');
  assert.equal(post.status,'review');assert.match(post.warnings[0],/Демонстрационный/);
  const initial=await app.run('api("'+prefix+'/posts/'+post.id+'/passport")');assert.equal(initial.passport,null);
  const passport=await app.run('api("'+prefix+'/posts/'+post.id+'/passport",{revision:1})');
  assert.equal(passport.claims[0].status,'unreviewed');assert.match(passport.disclaimer,/Демонстрационный/);
  await assert.rejects(app.run('api("/studio/business/unknown/materials")'),/не найдена/);
  assert.equal(app.requests.length,0);
});
