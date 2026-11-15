// Small DOM tree for the real admin module. No browser, HTML parser or network is involved.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {deferred,tick} = require('./app-host.cjs');

function dom() {
  const document = {activeElement:null};
  const dataKey = value => value.replace(/-([a-z])/g,(_match,char) => char.toUpperCase());
  class Element {
    constructor(tag) {
      this.tagName = tag.toUpperCase(); this.children = []; this.parentNode = null;
      this.attrs = {}; this.dataset = {}; this.listeners = new Map(); this.className = '';
      this.hidden = false; this.disabled = false; this.value = ''; this.open = false;
      this.checked = false; this.required = false; this._text = '';
      this.classList = {add:(...names) => { this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean),...names])].join(' '); }};
    }
    get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
    set textContent(value) { this.replaceChildren(); this._text = String(value ?? ''); }
    get childElementCount() { return this.children.length; }
    get isConnected() { return this === document.body || Boolean(this.parentNode?.isConnected); }
    append(...nodes) {
      for (const node of nodes) {
        if (!(node instanceof Element)) throw new Error('This test DOM expects element children');
        node.remove(); node.parentNode = this; this.children.push(node);
      }
    }
    prepend(...nodes) {
      for (const node of nodes.reverse()) { node.remove(); node.parentNode = this; this.children.unshift(node); }
    }
    replaceChildren(...nodes) {
      for (const child of this.children) child.parentNode = null;
      this.children = []; this._text = ''; this.append(...nodes);
    }
    remove() {
      if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(node => node !== this);
      this.parentNode = null;
    }
    setAttribute(key,value) {
      this.attrs[key] = String(value);
      if (key.startsWith('data-')) this.dataset[dataKey(key.slice(5))] = String(value);
      if (key === 'open') this.open = true;
    }
    getAttribute(key) {
      if (key.startsWith('data-')) return this.dataset[dataKey(key.slice(5))] ?? null;
      return this.attrs[key] ?? null;
    }
    removeAttribute(key) {
      delete this.attrs[key];
      if (key.startsWith('data-')) delete this.dataset[dataKey(key.slice(5))];
      if (key === 'open') this.open = false;
    }
    matches(selector) {
      return selector.split(',').some(part => {
        let value = part.trim();
        if (value.includes(':not(')) {
          const match = value.match(/:not\((.+)\)$/);
          if (!match || this.matches(match[1])) return false;
          value = value.slice(0,match.index);
        }
        if (value.startsWith('.')) return this.className.split(/\s+/).includes(value.slice(1));
        const attr = value.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
        if (attr) {
          const actual = attr[1].startsWith('data-') ? this.getAttribute(attr[1]) : this.attrs[attr[1]] ?? this[attr[1]];
          return attr[2] === undefined ? actual !== undefined && actual !== null : String(actual) === attr[2];
        }
        const tagged = value.match(/^([a-z]+)(\[.+\])$/);
        if (tagged) return this.tagName.toLowerCase() === tagged[1] && this.matches(tagged[2]);
        return this.tagName.toLowerCase() === value;
      });
    }
    querySelectorAll(selector) {
      return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []),...child.querySelectorAll(selector)]);
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    closest(selector) { return this.matches(selector) ? this : this.parentNode?.closest(selector) || null; }
    contains(node) { return node === this || this.children.some(child => child.contains(node)); }
    addEventListener(type,handler) {
      if (!this.listeners.has(type)) this.listeners.set(type,new Set());
      this.listeners.get(type).add(handler);
    }
    removeEventListener(type,handler) { this.listeners.get(type)?.delete(handler); }
    focus() { document.activeElement = this; }
    scrollIntoView() {}
    showModal() { this.open = true; }
    close() { this.open = false; }
    reportValidity() {
      return this.querySelectorAll('input, select, textarea').every(input => !input.required
        || (input.type === 'checkbox' ? input.checked : Boolean(input.value)));
    }
    select() { this.selected = true; }
  }
  document.createElement = tag => new Element(tag);
  document.createElementNS = (_namespace,tag) => new Element(tag);
  document.body = new Element('body');
  return {document,Element};
}

async function dispatch(target,type) {
  const event = {target,type,defaultPrevented:false,stopped:false,
    preventDefault() { this.defaultPrevented = true; },stopPropagation() { this.stopped = true; }};
  for (let node = target; node; node = node.parentNode) {
    for (const handler of [...(node.listeners.get(type) || [])]) await handler(event);
    if (event.stopped) break;
  }
  return event;
}

function fixture() {
  return {generated_at:'2026-11-14T12:00:00+00:00',runtime_mode:'live',
    counts:{active_companies:2,archived_companies:0,posts_review:4,jobs_pending:1,jobs_running:0,jobs_failed:0,
      posts_approved:0,posts_published:3,posts_failed:0},
    usage:{used_today:7,daily_limit:100,running:0,parallel_limit:2},
    integrations:{telegram:true,vk:false,text:'configured_unverified',images:'configured_unverified',
      knowledge:true,moderation:true,video:false,external_access_checked:false},
    companies:['one','two'].map((id,index) => ({id,name:index ? 'Компания Б' : 'Компания А',archived:false,
      profile_confirmed:true,channel_connected:true,publications_paused:false,automation_enabled:false,
      ai_daily_limit:null,ai_used_today:3,posts_review:2,jobs_pending:0}))};
}

function adminHost(options = {}) {
  const {document,Element} = dom();
  const container = document.createElement('main'); document.body.append(container);
  const requests = [],toasts = [],navigations = [];
  const overview = options.overview || fixture();
  const team = {owner_id:1,items:[
    {actor_id:1,role:'owner',active:true,scope:'all',companies:[]},
    {actor_id:42,role:'operator',active:true,scope:'selected',companies:[{id:'one',name:'Компания А',role:'operator'}]},
  ]};
  function defaultResponder(url,body) {
    if (body !== undefined) return Promise.resolve({saved:true});
    if (url === '/admin/overview') return Promise.resolve(structuredClone(overview));
    if (url.startsWith('/admin/team')) return Promise.resolve(structuredClone(team));
    if (url.endsWith('/ai-limit')) return Promise.resolve({used_today:3,daily_limit:null});
    return Promise.resolve({items:[],more:false});
  }
  let responder = options.respond || defaultResponder;
  const window = {navigator:{}};
  const context = vm.createContext({window,document,URLSearchParams,Date,console});
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../../app/miniapp/static/admin.js'),'utf8'),context);
  const controller = window.TirazhAdmin.mount(container,{
    api:(url,body) => { requests.push({url,body:body === undefined ? undefined : structuredClone(body)}); return responder(url,body); },
    toast:message => toasts.push(message),navigate:(...args) => navigations.push(args),
    demo:options.demo === true,isOwner:options.owner !== false,role:options.role || 'owner',
  });
  const action = (name,data = {}) => {
    const node = container.querySelectorAll('[data-admin-action]').find(item => item.dataset.adminAction === name
      && Object.entries(data).every(([key,value]) => item.dataset[key] === value));
    if (!node) throw new Error('Action not found: '+name+' '+JSON.stringify(data));
    return node;
  };
  return {container,document,Element,context,controller,requests,toasts,navigations,overview,team,defaultResponder,
    setResponder:next => { responder = next; },action,
    click:(name,data) => dispatch(action(name,data),'click'),
    form:() => container.querySelector('[data-admin-form]'),
    input:name => container.querySelectorAll('input, select, textarea').find(input => input.name === name),
    filter:async (name,value) => {
      const input = container.querySelectorAll('[data-admin-filter]').find(input => input.dataset.adminFilter === name);
      if (!input) throw new Error('Filter not found: '+name);
      input.value = value; await dispatch(input,name === 'search' ? 'input' : 'change'); await tick();
    },
    submit:form => dispatch(form || container.querySelector('[data-admin-form]'),'submit'),
  };
}

module.exports = {adminHost,dom,dispatch,deferred,tick};
