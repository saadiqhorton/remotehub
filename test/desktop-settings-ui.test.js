import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { agentFeatures, agentStatus, hostActions, discoverAction, discoveryResultLines, confirmPrompt } from '../public/js/host-actions.js';

class Element {
  constructor(tag) {
    this.tagName = tag;
    this.attributes = {};
    this.children = [];
    this.listeners = {};
    this.parentNode = null;
    this.textContent = '';
    this.hidden = false;
    this.open = false;
    this.value = '';
    this.form = { reset() {} };
  }

  set className(value) { this.attributes.class = value; }
  get className() { return this.attributes.class || ''; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  addEventListener(name, listener) { (this.listeners[name] ||= []).push(listener); }
  append(...children) {
    for (const child of children.flat()) {
      if (child == null || child === false) continue;
      if (typeof child !== 'object') {
        this.textContent += String(child);
        continue;
      }
      child.parentNode = this;
      this.children.push(child);
    }
  }
  replaceChildren(...children) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.append(...children);
  }
  showModal() { this.open = true; }
  close() { this.open = false; }
  reset() {}
  get elements() { return this.formElements; }
  focus() { fixture.document.activeElement = this; }
  click() { for (const listener of this.listeners.click || []) listener({ target: this, preventDefault() {} }); }
  find(predicate) {
    if (predicate(this)) return this;
    for (const child of this.children) {
      const found = child.find(predicate);
      if (found) return found;
    }
    return null;
  }
}

const fixture = { document: null };

function makeFixture() {
  const body = new Element('body');
  const document = {
    body,
    activeElement: null,
    createElement: (tag) => new Element(tag),
    getElementById(id) {
      return body.find((node) => node.getAttribute('id') === id);
    },
    querySelectorAll(selector) {
      const className = selector.slice(1);
      const found = [];
      const visit = (node) => {
        if ((node.getAttribute('class') || '').split(/\s+/).includes(className)) found.push(node);
        for (const child of node.children) visit(child);
      };
      visit(body);
      return found;
    },
  };
  fixture.document = document;
  for (const id of [
    'tabs', 'host-list', 'empty-state', 'host-count', 'session-count', 'launcher-btn',
    'app-view', 'launcher-dialog', 'host-dialog', 'launcher-input', 'launcher-list',
    'boot', 'auth-view', 'setup-code-field', 'confirm-field', 'auth-title', 'auth-lede',
    'password-label', 'auth-password', 'auth-submit', 'auth-form', 'auth-error',
    'setup-code', 'workspace', 'focus-btn', 'stage',
  ]) {
    const node = new Element('div');
    node.setAttribute('id', id);
    body.append(node);
  }
  return document;
}

function hostFormFields() {
  return {
    ...Object.fromEntries([
      'name', 'address', 'port', 'username', 'desktopPort', 'desktopProtocol', 'desktopUsername', 'desktopDomain',
    ].map((key) => [key, { value: '', focus() {} }])),
    filesAutoHelper: { checked: false, focus() {} },
  };
}

function mountHostDialog(document) {
  const form = document.createElement('form');
  form.formElements = hostFormFields();
  form.setAttribute('id', 'host-form');
  document.body.append(form);
  for (const id of [
    'host-dialog-kicker', 'host-dialog-title', 'host-save-btn', 'delete-host-btn',
    'host-fingerprint', 'host-fingerprint-value', 'host-error',
    'agent-install-password', 'agent-install-form', 'agent-install-trust',
    'agent-install-submit', 'agent-install-error', 'agent-install-done', 'install-agent-btn',
    'desktop-domain-field', 'clear-desktop-btn',
  ]) {
    const node = document.createElement('div');
    node.setAttribute('id', id);
    document.body.append(node);
  }
  return form;
}

function buildAppHarness() {
  const document = makeFixture();
  return readFile(new URL('../public/js/app.js', import.meta.url), 'utf8').then((source) => {
    let code = source.replace(/^import .*;\r?\n/gm, '').replace(/\nboot\(\);\s*$/, '');
    code += `\nconst originalRenderHosts = renderHosts; renderHosts = () => {}; renderEmpty = () => {};\n`
      + `globalThis.app = { state, newSession, openHost, openSurface, activate, closeSession, render, showAuth, openLauncher, renderLauncher, launcherKeys, openHostDialog, saveHost, checkDesktopOptions, confirmDiscoveredDesktop, renderHosts: originalRenderHosts };\n`
      + `if (typeof clearDesktopSettings === 'function') globalThis.app.clearDesktopSettings = clearDesktopSettings;`;
    const el = (tag, props = {}, ...children) => {
      const node = document.createElement(tag);
      for (const [key, value] of Object.entries(props)) {
        if (key === 'class') node.className = value;
        else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
        else if (value !== undefined && value !== null && value !== false) node.setAttribute(key, value === true ? '' : value);
      }
      node.append(...children);
      return node;
    };
    const context = {
      document,
      window: { confirm() { throw new Error('Unexpected browser confirm'); } },
      localStorage: { getItem: () => null, setItem() {} },
      api: async () => ({}),
      setUnauthorizedHandler() {},
      ICONS: {},
      svgIcon() {},
      el,
      hostActions,
      discoverAction,
      discoveryResultLines,
      confirmPrompt,
      agentStatus,
      agentFeatures,
      TerminalSurface: class {},
      FileSession: class {},
      DesktopSession: class {},
      console,
    };
    vm.runInNewContext(code, context, { filename: 'public/js/app.js' });
    return { app: context.app, document, context };
  });
}

test('add-host form has an optional desktop port and no desktop password field', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const start = html.indexOf('id="host-desktop"');
  const end = html.indexOf('id="host-fingerprint"');
  assert.ok(start !== -1 && end > start, 'remote desktop settings live in the host dialog');
  const desktopBox = html.slice(start, end);
  assert.match(desktopBox, /name="desktopPort"/);
  assert.match(desktopBox, />Desktop port</);
  assert.match(desktopBox, /name="desktopProtocol"/);
  assert.doesNotMatch(desktopBox, /type="password"/);
  assert.doesNotMatch(desktopBox, /name="password"/);
});

test('host dialog round trip: set, view and clear desktop settings without sending a password', async () => {
  const { app, document, context } = await buildAppHarness();
  const form = mountHostDialog(document);
  const requests = [];
  let host = {
    id: 'lab',
    name: 'Lab',
    address: 'lab.lan',
    username: 'sam',
    port: 22,
    desktop: null,
    desktopPort: null,
    capabilities: { terminal: { ssh: true }, files: { sftp: true }, desktop: { vnc: true } },
  };
  app.state.hosts = [host];

  context.api = async (path, options = {}) => {
    requests.push({ path, options: { ...options, body: options.body ? { ...options.body } : undefined } });
    if (path === '/api/hosts' && options.method === 'POST') {
      host = { ...host, ...options.body, id: 'lab', desktop: null };
      return { host };
    }
    if (path === '/api/hosts/lab' && options.method === 'PUT') {
      host = { ...host, ...options.body };
      return { host };
    }
    if (path === '/api/hosts/lab/desktop' && options.method === 'PUT') {
      assert.ok(!('password' in (options.body || {})), 'desktop save must not send a password');
      host = {
        ...host,
        desktop: { protocol: options.body.protocol, port: options.body.port, username: options.body.username || null, ...(options.body.domain ? { domain: options.body.domain } : {}) },
        desktopPort: options.body.port ?? host.desktopPort,
      };
      return { host };
    }
    if (path === '/api/hosts/lab/desktop' && options.method === 'DELETE') {
      host = { ...host, desktop: null };
      return { host };
    }
    if (path === '/api/hosts') return { hosts: [host] };
    throw new Error(`Unexpected request: ${path} ${options.method || 'GET'}`);
  };

  app.openHostDialog();
  assert.equal(document.getElementById('host-dialog').open, true);
  assert.equal(form.elements.desktopPort.value, '');
  assert.equal(form.elements.desktopProtocol.value, '');
  form.elements.name.value = 'Lab';
  form.elements.address.value = 'lab.lan';
  form.elements.port.value = '22';
  form.elements.username.value = 'sam';
  form.elements.desktopPort.value = '15901';
  form.elements.desktopProtocol.value = 'vnc';
  form.elements.desktopUsername.value = 'vncuser';
  await app.saveHost({ preventDefault() {} });
  assert.equal(requests[0].path, '/api/hosts');
  assert.equal(requests[0].options.method, 'POST');
  assert.equal(requests[0].options.body.desktopPort, 15901);
  assert.equal(requests[1].path, '/api/hosts/lab/desktop');
  assert.equal(requests[1].options.method, 'PUT');
  assert.deepEqual(requests[1].options.body, { protocol: 'vnc', port: 15901, username: 'vncuser' });
  assert.ok(!('password' in requests[1].options.body));

  requests.length = 0;
  app.openHostDialog(host);
  assert.equal(String(form.elements.desktopPort.value), '15901');
  assert.equal(form.elements.desktopProtocol.value, 'vnc');
  assert.equal(form.elements.desktopUsername.value, 'vncuser');
  assert.equal(document.getElementById('clear-desktop-btn').hidden, false);

  form.elements.desktopProtocol.value = 'rdp';
  form.elements.desktopPort.value = '13389';
  form.elements.desktopUsername.value = 'alice';
  form.elements.desktopDomain.value = 'CORP';
  await app.saveHost({ preventDefault() {} });
  const desktopSave = requests.find((r) => r.path === '/api/hosts/lab/desktop' && r.options.method === 'PUT');
  assert.ok(desktopSave);
  assert.equal(desktopSave.options.body.protocol, 'rdp');
  assert.equal(desktopSave.options.body.port, 13389);
  assert.equal(desktopSave.options.body.username, 'alice');
  assert.equal(desktopSave.options.body.domain, 'CORP');
  assert.ok(!('password' in desktopSave.options.body));

  requests.length = 0;
  app.openHostDialog(host);
  await app.clearDesktopSettings();
  assert.equal(requests[0].path, '/api/hosts/lab/desktop');
  assert.equal(requests[0].options.method, 'DELETE');
  assert.equal(host.desktop, null);
});

test('an empty desktop port is omitted, not sent as 0, and a type without a port uses the protocol default', async () => {
  const { app, document, context } = await buildAppHarness();
  const form = mountHostDialog(document);
  const requests = [];
  let host = {
    id: 'lab',
    name: 'Lab',
    address: 'lab.lan',
    username: 'sam',
    port: 22,
    desktop: null,
    desktopPort: null,
  };
  context.api = async (path, options = {}) => {
    requests.push({ path, options: { ...options, body: options.body ? { ...options.body } : undefined } });
    if (path === '/api/hosts' && options.method === 'POST') {
      host = { ...host, ...options.body, id: 'lab', desktop: null, desktopPort: options.body.desktopPort === '' || options.body.desktopPort == null ? null : options.body.desktopPort };
      return { host };
    }
    if (path === '/api/hosts/lab' && options.method === 'PUT') {
      host = { ...host, ...options.body };
      return { host };
    }
    if (path === '/api/hosts/lab/desktop' && options.method === 'PUT') {
      host = { ...host, desktop: { protocol: options.body.protocol, ...(options.body.port != null ? { port: options.body.port } : {}), username: options.body.username || null } };
      return { host };
    }
    if (path === '/api/hosts') return { hosts: [host] };
    throw new Error(`Unexpected request: ${path} ${options.method || 'GET'}`);
  };

  app.openHostDialog();
  form.elements.name.value = 'Lab';
  form.elements.address.value = 'lab.lan';
  form.elements.port.value = '22';
  form.elements.username.value = 'sam';
  form.elements.desktopPort.value = '';
  await app.saveHost({ preventDefault() {} });
  assert.equal(requests[0].options.body.desktopPort, undefined);
  assert.notEqual(requests[0].options.body.desktopPort, 0);

  requests.length = 0;
  app.openHostDialog(host);
  form.elements.desktopProtocol.value = 'vnc';
  form.elements.desktopPort.value = '';
  await app.saveHost({ preventDefault() {} });
  const desktopSave = requests.find((r) => r.path === '/api/hosts/lab/desktop');
  assert.ok(desktopSave);
  assert.equal(desktopSave.options.body.protocol, 'vnc');
  assert.equal(desktopSave.options.body.port, undefined);
});

test('a failed desktop save after add keeps the computer so retry does not create a second one', async () => {
  const { app, document, context } = await buildAppHarness();
  const form = mountHostDialog(document);
  const requests = [];
  let host = null;
  context.api = async (path, options = {}) => {
    requests.push({ path, options: { ...options, body: options.body ? { ...options.body } : undefined } });
    if (path === '/api/hosts' && options.method === 'POST') {
      host = { id: 'lab', name: options.body.name, address: options.body.address, port: 22, username: options.body.username, desktop: null, desktopPort: options.body.desktopPort || null };
      return { host };
    }
    if (path === '/api/hosts/lab' && options.method === 'PUT') {
      host = { ...host, ...options.body };
      return { host };
    }
    if (path === '/api/hosts/lab/desktop' && options.method === 'PUT') {
      throw new Error('RemoteHub can’t open VNC desktops right now. Pick another desktop type.');
    }
    if (path === '/api/hosts') return { hosts: host ? [host] : [] };
    throw new Error(`Unexpected request: ${path} ${options.method || 'GET'}`);
  };

  app.openHostDialog();
  form.elements.name.value = 'Lab';
  form.elements.address.value = 'lab.lan';
  form.elements.port.value = '22';
  form.elements.username.value = 'sam';
  form.elements.desktopProtocol.value = 'vnc';
  form.elements.desktopPort.value = '15901';
  await app.saveHost({ preventDefault() {} });
  assert.equal(requests.filter((r) => r.path === '/api/hosts' && r.options.method === 'POST').length, 1);
  assert.equal(app.state.editingHost?.id, 'lab');
  assert.equal(app.state.hosts.some((item) => item.id === 'lab'), true);
  assert.equal(document.getElementById('host-dialog').open, true);
  assert.match(document.getElementById('host-error').textContent, /can’t open VNC/i);

  await app.saveHost({ preventDefault() {} });
  assert.equal(requests.filter((r) => r.path === '/api/hosts' && r.options.method === 'POST').length, 1);
  assert.ok(requests.some((r) => r.path === '/api/hosts/lab' && r.options.method === 'PUT'));
});

test('saving a host that only has desktop.port does not invent desktopPort', async () => {
  const { app, document, context } = await buildAppHarness();
  const form = mountHostDialog(document);
  const requests = [];
  let host = {
    id: 'lab',
    name: 'Lab',
    address: 'lab.lan',
    username: 'sam',
    port: 22,
    desktop: { protocol: 'vnc', port: 15901, username: 'vncuser' },
    desktopPort: null,
  };
  context.api = async (path, options = {}) => {
    requests.push({ path, options: { ...options, body: options.body ? { ...options.body } : undefined } });
    if (path === '/api/hosts/lab' && options.method === 'PUT') {
      host = { ...host, ...options.body };
      return { host };
    }
    if (path === '/api/hosts/lab/desktop' && options.method === 'PUT') {
      host = { ...host, desktop: { protocol: options.body.protocol, port: options.body.port, username: options.body.username || null } };
      return { host };
    }
    if (path === '/api/hosts') return { hosts: [host] };
    throw new Error(`Unexpected request: ${path} ${options.method || 'GET'}`);
  };

  app.openHostDialog(host);
  assert.equal(String(form.elements.desktopPort.value), '15901');
  form.elements.name.value = 'Lab 2';
  await app.saveHost({ preventDefault() {} });
  const hostSave = requests.find((r) => r.path === '/api/hosts/lab' && r.options.method === 'PUT');
  assert.ok(hostSave);
  assert.equal('desktopPort' in hostSave.options.body, false);
});

test('setting desktop type to Not set and saving clears stored desktop settings', async () => {
  const { app, document, context } = await buildAppHarness();
  const form = mountHostDialog(document);
  const requests = [];
  let host = {
    id: 'lab',
    name: 'Lab',
    address: 'lab.lan',
    username: 'sam',
    port: 22,
    desktop: { protocol: 'vnc', port: 15901, username: 'vncuser' },
    desktopPort: 15901,
  };
  context.api = async (path, options = {}) => {
    requests.push({ path, options: { ...options, body: options.body ? { ...options.body } : undefined } });
    if (path === '/api/hosts/lab' && options.method === 'PUT') {
      host = { ...host, ...options.body };
      return { host };
    }
    if (path === '/api/hosts/lab/desktop' && options.method === 'DELETE') {
      host = { ...host, desktop: null };
      return { host };
    }
    if (path === '/api/hosts') return { hosts: [host] };
    throw new Error(`Unexpected request: ${path} ${options.method || 'GET'}`);
  };

  app.openHostDialog(host);
  form.elements.desktopProtocol.value = '';
  await app.saveHost({ preventDefault() {} });
  assert.ok(requests.some((r) => r.path === '/api/hosts/lab/desktop' && r.options.method === 'DELETE'));
  assert.equal(host.desktop, null);
});

test('Desktop still opens from the host card after settings are saved', async () => {
  const { app, document, context } = await buildAppHarness();
  const host = {
    id: 'lab',
    name: 'Lab',
    address: 'lab.lan',
    username: 'sam',
    port: 22,
    desktop: { protocol: 'vnc', port: 15901, username: 'vncuser' },
    desktopServerEnabled: true,
    desktopProtocols: { vnc: true, rdp: true },
    capabilities: { terminal: { ssh: true }, files: { sftp: true }, desktop: { vnc: true } },
  };
  app.state.hosts = [host];
  app.renderHosts();
  const desktopBtn = [...document.querySelectorAll('.host-capability')].find((node) => (node.getAttribute('aria-label') || '').startsWith('Desktop on'));
  assert.equal(desktopBtn.getAttribute('disabled'), null);

  let opened = null;
  context.DesktopSession = class {
    constructor(options) {
      opened = options;
      this.id = 'desktop-open';
      this.surfaceType = 'desktop';
      this.host = options.host;
      this.label = `${options.host.name} · Desktop`;
      this.state = 'password';
    }
    mount() {}
    show() {}
    hide() {}
    focus() {}
    dispose() {}
    setTheme() {}
    updateHost(next) { this.host = next; }
  };
  desktopBtn.click();
  assert.equal(opened.host.desktop.protocol, 'vnc');
  assert.equal(opened.host.desktop.port, 15901);
  assert.equal(app.state.sessions.at(-1).surfaceType, 'desktop');
});
