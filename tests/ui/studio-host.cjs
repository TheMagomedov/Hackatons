// Real studio module in the shared offline DOM host. No browser, fetch or production data.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {dom,dispatch,deferred,tick} = require('./admin-host.cjs');

function studioHost(options = {}) {
  const {document} = dom();
  const container = document.createElement('main'); document.body.append(container);
  const requests = [],toasts = [],posts = [],assets = [],navigations = [],timers = new Map();
  let nextTimer = 0,uuid = 0;
  const business = {id:'one',name:'Компания А',profile_confirmed:true,profile_version:1,channel_id:'@example'};
  const materials = [{id:'m1',business_id:'one',title:'Материал А',text:'Пример собственного текста',purpose:'own',url:'https://example.com',created_at:'2026-11-14T12:00:00Z'}];
  let responder = options.respond || (url => Promise.resolve({items:url.includes('/materials') ? structuredClone(materials) : []}));
  const window = {};
  const context = vm.createContext({window,document,URL,Date,URLSearchParams,structuredClone,
    crypto:{randomUUID:() => 'id-' + (++uuid)},
    setTimeout:handler => { const id = ++nextTimer; timers.set(id,handler); return id; },
    clearTimeout:id => timers.delete(id),
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../../app/miniapp/static/studio.js'),'utf8'),context);
  const settings = {api:(url,body) => { requests.push({url,body:body === undefined ? undefined : structuredClone(body)}); return responder(url,body); },
    toast:text => toasts.push(text),navigate:(...args) => navigations.push(args),openPost:id => posts.push(id),openAsset:asset => assets.push(asset),
    business:options.business || business,canWrite:options.write !== false,canAdmin:options.admin === true,demo:options.demo === true};
  const controller = options.passport ? window.TirazhStudio.mountPassport(container,{...settings,
    businessId:business.id,post:options.post || {id:'p1',revision:2}}) : window.TirazhStudio.mount(container,settings);
  const action = (name,data = {}) => {
    const control = container.querySelectorAll('[data-studio-action]').find(node => node.dataset.studioAction === name
      && Object.entries(data).every(([key,value]) => node.dataset[key] === value));
    if (!control) throw new Error('Missing action ' + name); return control;
  };
  return {container,document,context,controller,requests,toasts,posts,assets,navigations,business,materials,settings,
    setResponder:next => { responder = next; },action,click:(name,data) => dispatch(action(name,data),'click'),
    form:() => container.querySelector('[data-studio-form]') || container.querySelector('[data-claim-form]'),
    input:name => container.querySelectorAll('input, textarea, select').find(node => node.name === name),
    submit:form => dispatch(form || container.querySelector('[data-studio-form]') || container.querySelector('[data-claim-form]'),'submit'),
    fireTimers:async () => { const pending = [...timers.values()]; timers.clear(); for (const handler of pending) await handler(); },
  };
}
module.exports = {studioHost,dispatch,deferred,tick};
