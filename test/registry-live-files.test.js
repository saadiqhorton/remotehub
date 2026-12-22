import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import WebSocket from 'ws';
import { fingerprintOf } from '../server/ssh-bridge.js';
import { AgentRegistry } from '../server/agent-registry.js';
import { DEFAULT_AGENT_PORT, createRegistryWatch } from '../server/agent-watch.js';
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
  // The bridge registers the agent, then sends `authenticated`; the harness does both.
  const connect = (hello = { watch }) => {
    registry.connect('host-1', { ws: socket, credentialId: 'cred', hello });
    registry.authenticate('host-1', socket);
  };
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

  test('a watch wanted before the agent connects is sent only after it authenticates', async () => {
    const h = harness();
    assert.equal(h.watcher.watch('/home/tester'), false);
    h.registry.connect('host-1', { ws: h.socket, credentialId: 'cred', hello: { watch: true } });
    assert.deepEqual(h.socket.sent, [], 'nothing is sent while the agent is still unauthenticated');
    h.registry.authenticate('host-1', h.socket);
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
    h.registry.authenticate('host-1', next);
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

const LOOPBACK_TOKEN = 'c0ffee'.repeat(10) + 'beef';

// The persistent loopback agent (SAA-298), reached through the SSH session like the real one.
// It records watches and releases; it never emits anything unless the test says so.
function startFakeLoopbackAgent() {
  const watches = []; // { watchId, path } in request order
  const unwatches = []; // watchIds released
  const sockets = new Set();
  let nextWatch = 500;
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    const write = (frame) => socket.write(`${JSON.stringify(frame)}\n`);
    write({ event: 'hello', protocol: 1, name: 'remotehub-agent', version: '0.1.0', mode: 'persistent', capabilities: { files: { watch: true } } });
    let buffer = '';
    let authorized = false;
    socket.on('data', (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const request = JSON.parse(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        if (!authorized) {
          if (request.op !== 'hello' || request.params?.token !== LOOPBACK_TOKEN) return socket.end();
          authorized = true;
          write({ id: request.id, ok: true, result: { event: 'authenticated', protocol: 1, mode: 'persistent' } });
          continue;
        }
        if (request.op === 'watchDirectory') {
          const watch = { watchId: nextWatch++, path: request.params.path };
          watches.push(watch);
          write({ id: request.id, ok: true, result: watch });
        } else if (request.op === 'unwatchDirectory') {
          unwatches.push(request.params.watchId);
          write({ id: request.id, ok: true, result: { watchId: request.params.watchId, stopped: true } });
        }
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    port: server.address().port,
    watches: () => watches.slice(),
    unwatches: () => unwatches.slice(),
    emit(frame) { for (const socket of sockets) socket.write(`${JSON.stringify(frame)}\n`); },
    close: () => new Promise((done) => { for (const socket of sockets) socket.destroy(); server.close(() => done()); }),
  })));
}

async function startOutboundFixture({ watch = true, loopback = false, autoConnect = true } = {}) {
  const fixture = { timers: new Set(), outbound: [], remoteTree: null, agents: [], dropped: [], refused: 0, watchRequests: 0, refuseWatch: false };
  fixture.env = await startTestApp({ agentPort: loopback ? DEFAULT_AGENT_PORT : 0 });
  fixture.loopback = loopback ? await startFakeLoopbackAgent() : null;
  const sftpEntries = loopback ? [
    [`${HOME}/.remotehub`, { type: 'dir', mode: 0o700 }],
    [`${HOME}/.remotehub/agent-local-token`, { type: 'file', mode: 0o600, size: LOOPBACK_TOKEN.length + 1, mtime: 1700000600, atime: 1700000600, content: Buffer.from(`${LOOPBACK_TOKEN}\n`) }],
  ] : [];
  fixture.ssh = await startFakeSshServer({
    sftpEntries,
    onSftpTree(tree) { fixture.remoteTree = tree; },
    onTcpip(info, accept, reject) {
      if (!loopback || info.destIP !== '127.0.0.1' || info.destPort !== DEFAULT_AGENT_PORT) return reject();
      const channel = accept();
      const socket = net.connect(fixture.loopback.port, '127.0.0.1');
      channel.pipe(socket).pipe(channel);
      socket.on('error', () => channel.destroy());
      socket.on('close', () => channel.destroy());
      channel.on('close', () => socket.destroy());
    },
  });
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
    // Like the real agent (lifecycle.rs wait_authenticated), requests that arrive before
    // `authenticated` are discarded without a reply.
    let authenticated = false;
    socket.ws.on('message', (data) => {
      const message = JSON.parse(data.toString('utf8'));
      if (message.event === 'authenticated') {
        authenticated = true;
        return;
      }
      if (!message.op) return;
      if (!authenticated) {
        fixture.dropped.push(message.op);
        return;
      }
      if (message.op === 'watchDirectory') {
        if (fixture.refuseWatch) {
          fixture.refused += 1;
          socket.send({ id: message.id, ok: false, error: { code: 'unsupported', message: 'path is outside the agent root' } });
          return;
        }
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
  fixture.connectBrowser = () => fixture.session.connect('correct horse');
  if (autoConnect) fixture.connectBrowser();
  fixture.lists = () => outbound.filter((m) => m.t === 'list').length;
  fixture.stop = async () => {
    fixture.session?.dispose();
    for (const id of timers) clearTimeout(id);
    for (const agent of fixture.agents) agent.ws.terminate();
    await ssh?.close();
    await fixture.loopback?.close();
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

  test('a watch wanted before the agent connects starts once the agent authenticates, not during connect', { timeout: 60_000 }, async () => {
    const fixture = await startOutboundFixture();
    const { session } = fixture;
    try {
      await waitFor(() => !session.pending && session.pollTimer !== null, 'polling before any agent');
      await waitFor(() => fixture.outbound.some((m) => m.t === 'watch' && m.path === HOME), 'the browser asked to watch home');
      await fixture.registerAgent();
      await waitFor(() => session.livePath === HOME && !session.pending, 'live watch once the agent authenticated', 4000);
      assert.deepEqual(fixture.dropped, [], 'no request reached the agent before it authenticated');
    } finally {
      await fixture.stop();
    }
  });

  test('a registered agent that goes live releases the loopback watch, so events are not doubled', { timeout: 60_000 }, async () => {
    const fixture = await startOutboundFixture({ loopback: true });
    const { session } = fixture;
    try {
      await waitFor(() => session.livePath === HOME && !session.pending, 'live through the loopback agent');
      const [loopbackWatch] = fixture.loopback.watches();
      assert.equal(loopbackWatch?.path, HOME);
      await fixture.registerAgent();
      await waitFor(() => fixture.watchRequests === 1, 'the registered agent took the watch');
      await waitFor(() => fixture.loopback.unwatches().includes(loopbackWatch.watchId), 'the loopback watch was released');
      await waitFor(() => !session.pending, 'settled');
      assert.equal(session.livePath, HOME, 'the browser stays live throughout');
      await sleep(500); // the catch-up re-list that follows going live has run
      const before = fixture.lists();
      fixture.loopback.emit({ event: 'filesystemEvent', watchId: loopbackWatch.watchId, change: 'create', path: `${HOME}/dup.txt` });
      await sleep(400);
      assert.equal(fixture.lists(), before, 'a released loopback watch sends no refresh');
    } finally {
      await fixture.stop();
    }
  });

  test('when the registered agent disconnects, the loopback watch takes over for the same folder', { timeout: 60_000 }, async () => {
    const fixture = await startOutboundFixture({ loopback: true, autoConnect: false });
    const { session } = fixture;
    try {
      const agent = await fixture.registerAgent();
      fixture.connectBrowser();
      await waitFor(() => session.livePath === HOME && !session.pending, 'live through the registered agent');
      assert.deepEqual(fixture.loopback.watches(), [], 'the loopback agent is not asked while the registered agent serves');
      agent.ws.close();
      await waitFor(() => fixture.loopback.watches().some((w) => w.path === HOME), 'loopback watch after the registered agent left', 4000);
      await waitFor(() => session.livePath === HOME && !session.pending, 'live again through the loopback agent', 4000);
    } finally {
      await fixture.stop();
    }
  });

  test('when the registered agent refuses the path, the loopback watch serves it', { timeout: 60_000 }, async () => {
    const fixture = await startOutboundFixture({ loopback: true, autoConnect: false });
    const { session } = fixture;
    try {
      fixture.refuseWatch = true;
      await fixture.registerAgent();
      fixture.connectBrowser();
      await waitFor(() => fixture.loopback.watches().some((w) => w.path === HOME), 'loopback watch after the registered agent refused', 4000);
      await waitFor(() => session.livePath === HOME && !session.pending, 'live through the loopback agent', 4000);
      assert.equal(fixture.refused, 1, 'the registered agent was asked once and refused');
    } finally {
      await fixture.stop();
    }
  });

  test('when the registered agent reports the folder unavailable, the loopback watch takes over', { timeout: 60_000 }, async () => {
    const fixture = await startOutboundFixture({ loopback: true, autoConnect: false });
    const { session } = fixture;
    try {
      const agent = await fixture.registerAgent();
      fixture.connectBrowser();
      await waitFor(() => session.livePath === HOME && !session.pending, 'live through the registered agent');
      agent.send({ event: 'filesystemEvent', watchId: fixture.watchRequests, change: 'unavailable', path: HOME });
      await waitFor(() => fixture.loopback.watches().some((w) => w.path === HOME), 'loopback watch after the registered agent reported unavailable', 4000);
      await waitFor(() => session.livePath === HOME && !session.pending, 'live through the loopback agent', 4000);
    } finally {
      await fixture.stop();
    }
  });
});
