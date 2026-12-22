import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import WebSocket from 'ws';
import { fingerprintOf } from '../server/ssh-bridge.js';
import { AgentRegistry } from '../server/agent-registry.js';
import { createRegistryWatch } from '../server/agent-watch.js';
import { startFakeSshServer } from './helpers/fake-ssh-server.js';
import { httpClient, openAgent, startTestApp } from './helpers/app-harness.js';
import { makeDocument } from './helpers/fake-dom.js';

// SAA-333: an outbound-registered agent serves live directory watches on the connection it
// already holds. Old agents (no files.watch) keep polling, and nothing about them changes.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A stand-in for the registered WebSocket: it records what the server sends to the agent.
function fakeSocket() {
  const sent = [];
  const socket = {
    OPEN: 1,
    CONNECTING: 0,
    readyState: 1,
    sent,
    send(payload) { sent.push(JSON.parse(payload)); },
    close() { this.readyState = 3; },
    terminate() { this.readyState = 3; },
    once() {},
  };
  return socket;
}

function harness({ watch = true } = {}) {
  const registry = new AgentRegistry();
  const out = [];
  const watcher = createRegistryWatch({ registry, hostId: 'host-1', send: (message) => out.push(message), timeoutMs: 2000 });
  const socket = fakeSocket();
  const connect = (hello = { watch }) => registry.connect('host-1', { ws: socket, credentialId: 'cred', hello });
  // Answer the agent's last request the way the agent does: a reply with the same id.
  const reply = (request, result, ok = true) => {
    const message = ok ? { id: request.id, ok: true, result } : { id: request.id, ok: false, error: { code: 'unsupported', message: result } };
    assert.ok(registry.get('host-1').resolveRequest(message), `request ${request.id} is pending`);
  };
  const lastRequest = (op) => socket.sent.filter((frame) => frame.op === op).at(-1);
  const emit = (frame) => registry.get('host-1').deliver({ event: 'filesystemEvent', ...frame });
  return { registry, watcher, out, socket, connect, reply, lastRequest, emit };
}

describe('registered agent live watch (unit, real AgentRegistry)', { concurrency: 1 }, () => {
  test('an agent that reports files.watch is used, and the browser goes live on its reply', async () => {
    const h = harness();
    h.connect();
    assert.equal(h.watcher.available(), true);
    h.watcher.watch('/home/tester');
    const request = h.lastRequest('watchDirectory');
    assert.deepEqual(request.params, { path: '/home/tester' });
    assert.deepEqual(h.out, [], 'nothing is announced before the agent confirms');
    h.reply(request, { watchId: 7, path: '/home/tester' });
    await sleep(0);
    assert.deepEqual(h.out, [{ t: 'watch-status', s: 'live', source: 'agent', path: '/home/tester' }]);
  });

  test('filesystem events for the live watch become fs-event messages; other watches are ignored', async () => {
    const h = harness();
    h.connect();
    h.watcher.watch('/home/tester');
    h.reply(h.lastRequest('watchDirectory'), { watchId: 7, path: '/home/tester' });
    await sleep(0);
    h.out.length = 0;
    h.emit({ watchId: 7, change: 'create', path: '/home/tester/new.txt' });
    h.emit({ watchId: 7, change: 'rename', path: '/home/tester/b.txt', from: '/home/tester/a.txt' });
    h.emit({ watchId: 99, change: 'create', path: '/home/tester/other.txt' });
    h.emit({ watchId: 7, change: 'bogus', path: '/home/tester/x.txt' });
    assert.deepEqual(h.out, [
      { t: 'fs-event', path: '/home/tester', change: 'create', name: 'new.txt' },
      { t: 'fs-event', path: '/home/tester', change: 'rename', name: 'b.txt', from: 'a.txt' },
    ]);
  });

  test('navigating unwatches the old directory on the agent and watches the new one', async () => {
    const h = harness();
    h.connect();
    h.watcher.watch('/home/tester');
    h.reply(h.lastRequest('watchDirectory'), { watchId: 7, path: '/home/tester' });
    await sleep(0);
    h.watcher.watch('/home/tester/docs');
    const unwatch = h.lastRequest('unwatchDirectory');
    assert.deepEqual(unwatch.params, { watchId: 7 });
    h.reply(unwatch, { watchId: 7, stopped: true });
    const watch = h.lastRequest('watchDirectory');
    assert.deepEqual(watch.params, { path: '/home/tester/docs' });
    h.reply(watch, { watchId: 8, path: '/home/tester/docs' });
    await sleep(0);
    h.out.length = 0;
    h.emit({ watchId: 7, change: 'create', path: '/home/tester/late.txt' });
    h.emit({ watchId: 8, change: 'create', path: '/home/tester/docs/new.txt' });
    assert.deepEqual(h.out, [{ t: 'fs-event', path: '/home/tester/docs', change: 'create', name: 'new.txt' }]);
  });

  test('unwatch stops the agent watch and later events are dropped', async () => {
    const h = harness();
    h.connect();
    h.watcher.watch('/home/tester');
    h.reply(h.lastRequest('watchDirectory'), { watchId: 7, path: '/home/tester' });
    await sleep(0);
    h.watcher.unwatch();
    assert.deepEqual(h.lastRequest('unwatchDirectory').params, { watchId: 7 });
    h.out.length = 0;
    h.emit({ watchId: 7, change: 'create', path: '/home/tester/after.txt' });
    assert.deepEqual(h.out, []);
  });

  test('a reply that arrives after the browser moved on releases that watch on the agent', async () => {
    const h = harness();
    h.connect();
    h.watcher.watch('/home/tester');
    const first = h.lastRequest('watchDirectory');
    h.watcher.watch('/home/tester/docs');
    h.reply(first, { watchId: 3, path: '/home/tester' });
    await sleep(0);
    assert.deepEqual(h.lastRequest('unwatchDirectory').params, { watchId: 3 }, 'the late watch is released');
    assert.equal(h.out.some((message) => message.s === 'live' && message.path === '/home/tester'), false, 'no stale live status');
    h.reply(h.lastRequest('watchDirectory'), { watchId: 4, path: '/home/tester/docs' });
    await sleep(0);
    assert.deepEqual(h.out.at(-1), { t: 'watch-status', s: 'live', source: 'agent', path: '/home/tester/docs' });
  });

  test('a refused watch is reported as off, so the browser keeps polling', async () => {
    const h = harness();
    h.connect();
    h.watcher.watch('/home/tester');
    h.reply(h.lastRequest('watchDirectory'), 'path is outside the agent root', false);
    await sleep(0);
    assert.deepEqual(h.out, [{ t: 'watch-status', s: 'off', source: 'agent', path: '/home/tester', reason: 'path is outside the agent root' }]);
  });

  test('an agent without files.watch is never asked to watch', async () => {
    const h = harness({ watch: false });
    h.connect({ watch: false });
    assert.equal(h.watcher.available(), false);
    assert.equal(h.watcher.watch('/home/tester'), false, 'the caller falls back to polling or another watch');
    assert.equal(h.socket.sent.length, 0, 'no request reaches an old agent');
    assert.deepEqual(h.out, [], 'the fallback reports its own status');
  });

  test('a watch asked for before the agent connects starts when it connects', async () => {
    const h = harness();
    assert.equal(h.watcher.watch('/home/tester'), false);
    assert.deepEqual(h.out, []);
    h.connect();
    const request = h.lastRequest('watchDirectory');
    assert.deepEqual(request.params, { path: '/home/tester' });
    h.reply(request, { watchId: 2, path: '/home/tester' });
    await sleep(0);
    assert.deepEqual(h.out, [{ t: 'watch-status', s: 'live', source: 'agent', path: '/home/tester' }]);
  });

  test('a disconnect reports off, and a reconnect with files.watch goes live again', async () => {
    const h = harness();
    h.connect();
    h.watcher.watch('/home/tester');
    h.reply(h.lastRequest('watchDirectory'), { watchId: 7, path: '/home/tester' });
    await sleep(0);
    h.out.length = 0;
    h.registry.disconnect('host-1', 1000, 'gone');
    assert.deepEqual(h.out, [{ t: 'watch-status', s: 'off', source: 'agent', path: '/home/tester', reason: 'agent disconnected' }]);
    h.out.length = 0;
    const next = fakeSocket();
    h.registry.connect('host-1', { ws: next, credentialId: 'cred', hello: { watch: true } });
    const request = next.sent.find((frame) => frame.op === 'watchDirectory');
    assert.deepEqual(request.params, { path: '/home/tester' });
    h.registry.get('host-1').resolveRequest({ id: request.id, ok: true, result: { watchId: 1 } });
    await sleep(0);
    assert.deepEqual(h.out, [{ t: 'watch-status', s: 'live', source: 'agent', path: '/home/tester' }]);
  });

  test('an agent that reports the folder gone ends the watch as unavailable', async () => {
    const h = harness();
    h.connect();
    h.watcher.watch('/home/tester');
    h.reply(h.lastRequest('watchDirectory'), { watchId: 7, path: '/home/tester' });
    await sleep(0);
    h.out.length = 0;
    h.emit({ watchId: 7, change: 'unavailable', path: '/home/tester' });
    h.emit({ watchId: 7, change: 'create', path: '/home/tester/after.txt' });
    assert.deepEqual(h.out, [{ t: 'watch-status', s: 'unavailable', source: 'agent', path: '/home/tester' }]);
  });

  test('close stops listening to the registry and releases the watch', async () => {
    const h = harness();
    h.connect();
    h.watcher.watch('/home/tester');
    h.reply(h.lastRequest('watchDirectory'), { watchId: 7, path: '/home/tester' });
    await sleep(0);
    h.watcher.close();
    assert.deepEqual(h.lastRequest('unwatchDirectory').params, { watchId: 7 });
    h.out.length = 0;
    h.registry.disconnect('host-1', 1000, 'gone');
    assert.deepEqual(h.out, [], 'a closed watch says nothing when the agent goes away');
  });
});

// ---- End to end: real app, real outbound WebSocket agent, production FileSession in node:vm ----

const OWNER_PASSWORD = 'registry-owner-password';
const HOME = '/home/tester';
const row = (session, name) => session.listEl.children.find((node) => node.getAttribute('data-files-key') === name);

async function waitFor(predicate, label, timeout = 8000) {
  const deadline = performance.now() + timeout;
  while (!predicate()) {
    assert.ok(performance.now() < deadline, `timed out waiting for ${label}`);
    await sleep(10);
  }
}

async function startOutboundFixture({ watch = true } = {}) {
  const fixture = { timers: new Set(), outbound: [], remoteTree: null, agents: [] };
  fixture.env = await startTestApp({ agentPort: 0 });
  fixture.ssh = await startFakeSshServer({ onSftpTree(tree) { fixture.remoteTree = tree; } });
  const { env, ssh, outbound, timers } = fixture;
  const client = httpClient(env.base, env.origin);
  fixture.client = client;
  await client.request('/api/auth/setup', { method: 'POST', body: { setupCode: env.app.setupCode, password: OWNER_PASSWORD } });
  const created = await client.request('/api/hosts', {
    method: 'POST', body: { name: 'Outbound proof', address: '127.0.0.1', port: ssh.port, username: 'tester' },
  });
  await env.app.store.setKnownHost('127.0.0.1', ssh.port, { keyType: 'ssh-ed25519', fingerprint: fingerprintOf(ssh.publicBlob) });
  fixture.hostId = created.body.host.id;
  const issued = await client.request(`/api/hosts/${fixture.hostId}/agent`, { method: 'POST' });
  fixture.token = issued.body.token;

  // The registered agent: a real WebSocket to /ws/agent that answers watch requests like the agent does.
  fixture.registerAgent = async ({ withWatch = watch } = {}) => {
    const socket = openAgent(env.base);
    fixture.agents.push(socket);
    await socket.opened;
    socket.ws.on('message', (data) => {
      const message = JSON.parse(data.toString('utf8'));
      if (message.op === 'watchDirectory') {
        fixture.watchRequests = (fixture.watchRequests ?? 0) + 1;
        socket.send({ id: message.id, ok: true, result: { watchId: fixture.watchRequests, path: message.params.path } });
      } else if (message.op === 'unwatchDirectory') {
        socket.send({ id: message.id, ok: true, result: { watchId: message.params.watchId, stopped: true } });
      }
    });
    socket.send({
      event: 'hello', protocol: 1, name: 'remotehub-agent', version: '0.1.0', mode: 'persistent',
      hostId: fixture.hostId, token: fixture.token,
      capabilities: { files: { sftp: false, watch: withWatch } },
    });
    await socket.untilControl((message) => message.event === 'authenticated', 'authenticated');
    return socket;
  };

  const document = makeDocument();
  const context = vm.createContext({
    document, console, Date, queueMicrotask,
    location: new URL(env.base),
    setTimeout: (fn, ms) => { const id = setTimeout(() => { timers.delete(id); fn(); }, ms); timers.add(id); return id; },
    clearTimeout: (id) => { timers.delete(id); clearTimeout(id); },
    WebSocket: class extends WebSocket {
      constructor(url) { super(url, { headers: { Cookie: client.cookie, Origin: env.origin } }); }
      send(data, ...args) {
        const message = JSON.parse(data);
        outbound.push({ t: message.t, id: message.id, path: message.path });
        return super.send(data, ...args);
      }
    },
  });
  const domSource = await readFile(new URL('../public/js/dom.js', import.meta.url), 'utf8');
  const fileSource = await readFile(new URL('../public/js/file-session.js', import.meta.url), 'utf8');
  vm.runInContext(domSource.replace(/^export /gm, '') + '\n' + fileSource.replace("import { el } from './dom.js';", '').replace(/^export /gm, '') + '\nglobalThis.FileSession = FileSession;', context);
  fixture.session = new context.FileSession({ host: created.body.host });
  fixture.session.show();
  fixture.session.connect('correct horse');
  fixture.lists = () => outbound.filter((m) => m.t === 'list').length;
  fixture.stop = async () => {
    fixture.session?.dispose();
    for (const id of timers) clearTimeout(id);
    for (const agent of fixture.agents) agent.ws.terminate();
    await ssh?.close();
    await env.stop();
  };
  return fixture;
}

describe('outbound agent live files (end to end)', { concurrency: 1 }, () => {
  test('create, rename and delete reach the browser from registered-agent events, without polling', { timeout: 60_000 }, async () => {
    const fixture = await startOutboundFixture();
    const { session } = fixture;
    try {
      const agent = await fixture.registerAgent();
      await waitFor(() => session.livePath === HOME && !session.pending, 'live watch on home through the registered agent');
      assert.equal(session.liveBadge.hidden, false);
      assert.equal(session.liveBadge.textContent, 'Live \u00b7 agent');
      assert.equal(session.pollTimer, null, 'no poll timer while live');
      await sleep(300);
      await waitFor(() => !session.pending, 'catch-up list');

      const emit = (frame) => agent.send({ event: 'filesystemEvent', watchId: fixture.watchRequests, ...frame });
      const beforeCreate = fixture.lists();
      fixture.remoteTree.set(`${HOME}/created.txt`, { type: 'file', mode: 0o644, size: 4, mtime: 1700000500, content: Buffer.from('live') });
      const started = performance.now();
      emit({ change: 'create', path: `${HOME}/created.txt` });
      await waitFor(() => row(session, 'created.txt') && !session.pending, 'live create');
      assert.ok(performance.now() - started < 2000, 'create appeared well before the 5 s poll');
      assert.equal(fixture.lists(), beforeCreate + 1, 'one quiet re-list for the create');

      fixture.remoteTree.set(`${HOME}/renamed.txt`, fixture.remoteTree.get(`${HOME}/created.txt`));
      fixture.remoteTree.delete(`${HOME}/created.txt`);
      emit({ change: 'rename', path: `${HOME}/renamed.txt`, from: `${HOME}/created.txt` });
      await waitFor(() => row(session, 'renamed.txt') && !row(session, 'created.txt') && !session.pending, 'live rename');

      fixture.remoteTree.delete(`${HOME}/renamed.txt`);
      emit({ change: 'delete', path: `${HOME}/renamed.txt` });
      await waitFor(() => !row(session, 'renamed.txt') && !session.pending, 'live delete');

      assert.equal(session.pollTimer, null, 'still no poll timer after the changes');
    } finally {
      await fixture.stop();
    }
  });

  test('an agent without files.watch keeps the browser on polling, as before', { timeout: 60_000 }, async () => {
    const fixture = await startOutboundFixture({ watch: false });
    const { session } = fixture;
    try {
      await fixture.registerAgent({ withWatch: false });
      await waitFor(() => !session.pending && session.pollTimer !== null, 'polling with an old agent');
      assert.equal(session.liveBadge.hidden, true);
      assert.equal(fixture.watchRequests ?? 0, 0, 'an old agent is never sent a watch');
    } finally {
      await fixture.stop();
    }
  });

  test('losing the registered agent drops the LIVE badge and resumes polling', { timeout: 60_000 }, async () => {
    const fixture = await startOutboundFixture();
    const { session } = fixture;
    try {
      const agent = await fixture.registerAgent();
      await waitFor(() => session.livePath === HOME && !session.pending, 'live watch');
      agent.ws.close();
      await waitFor(() => session.liveBadge.hidden === true && session.pollTimer !== null, 'polling after the agent went away');
      assert.match(session.notice, /Live updates paused/);
    } finally {
      await fixture.stop();
    }
  });
});
