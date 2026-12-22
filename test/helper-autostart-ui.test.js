import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { agentFeatures, agentStatus, hostActions, discoverAction, discoveryResultLines, confirmPrompt } from '../public/js/host-actions.js';

// SAA-336 UI wiring: the host dialog's "Start the temporary connection when Files opens"
// checkbox reads and writes the per-host setting. Same harness as desktop-settings-ui.test.js.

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



test('SAA-336 the host dialog has one plain-words checkbox for Files, in its own box, with help text', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const start = html.indexOf('id="host-files"');
  const end = html.indexOf('id="host-fingerprint"');
  assert.ok(start !== -1 && end > start, 'the Files setting lives in the host dialog, before the computer ID box');
  const box = html.slice(start, end);
  assert.match(box, /<input type="checkbox" name="filesAutoHelper"/);
  assert.match(box, />Start the temporary connection when Files opens</);
  assert.match(box, /Off unless you turn it on\./);
  assert.match(box, /removed when you stop it or close Files/);
  // Plain words: no implementation names in what the owner reads (attribute names are not read).
  const readable = box.replace(/<[^>]*>/g, ' ');
  assert.doesNotMatch(readable, /helper|sftp|ssh|binary|token/i);
});

test('SAA-336 opening the dialog shows the saved setting: off for a new computer, on when saved on', async () => {
  const { app, document } = await buildAppHarness();
  const form = mountHostDialog(document);
  app.openHostDialog();
  assert.equal(form.elements.filesAutoHelper.checked, false, 'off by default');
  app.openHostDialog({ id: 'lab', name: 'Lab', address: 'lab.lan', username: 'sam', port: 22, desktop: null, filesAutoHelper: true });
  assert.equal(form.elements.filesAutoHelper.checked, true);
  app.openHostDialog({ id: 'lab', name: 'Lab', address: 'lab.lan', username: 'sam', port: 22, desktop: null, filesAutoHelper: false });
  assert.equal(form.elements.filesAutoHelper.checked, false);
});

test('SAA-336 saving the dialog sends the checkbox state as a boolean, on create and on edit', async () => {
  const { app, document, context } = await buildAppHarness();
  const form = mountHostDialog(document);
  const requests = [];
  context.api = async (path, options = {}) => {
    requests.push({ path, method: options.method, body: { ...options.body } });
    const host = { id: 'lab', name: 'Lab', address: 'lab.lan', username: 'sam', port: 22, desktop: null, filesAutoHelper: options.body?.filesAutoHelper ?? false };
    if (path === '/api/hosts' && options.method === 'POST') return { host };
    if (path === '/api/hosts/lab' && options.method === 'PUT') return { host };
    if (path === '/api/hosts') return { hosts: [host] };
    throw new Error(`Unexpected request: ${path} ${options.method || 'GET'}`);
  };
  const fill = () => {
    form.elements.name.value = 'Lab';
    form.elements.address.value = 'lab.lan';
    form.elements.port.value = '22';
    form.elements.username.value = 'sam';
  };

  app.openHostDialog();
  fill();
  await app.saveHost({ preventDefault() {} });
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].body.filesAutoHelper, false, 'a new computer is saved with the setting off');

  requests.length = 0;
  app.openHostDialog({ id: 'lab', name: 'Lab', address: 'lab.lan', username: 'sam', port: 22, desktop: null, filesAutoHelper: false });
  fill();
  form.elements.filesAutoHelper.checked = true;
  await app.saveHost({ preventDefault() {} });
  const put = requests.find((r) => r.method === 'PUT');
  assert.ok(put, 'an edit is saved with PUT');
  assert.equal(put.path, '/api/hosts/lab');
  assert.equal(put.body.filesAutoHelper, true);
});
