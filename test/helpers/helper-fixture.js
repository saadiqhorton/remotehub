import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import WebSocket from 'ws';
import { fingerprintOf } from '../../server/ssh-bridge.js';
import { CWD_COMMAND, helperTokens } from '../../server/helper-deploy.js';
import { reportFromHello } from '../../server/host-status.js';
import { startFakeSshServer } from './fake-ssh-server.js';
import { httpClient, startTestApp } from './app-harness.js';
import { makeDocument } from './fake-dom.js';

// SAA-299 end to end: production FileSession (node:vm) -> real HTTP/WS server ->
// real ssh2 client -> fake SSH server. The fake server's exec handler plays the
// host: it answers `uname -sm` and runs a scripted helper that behaves like
// `remotehub-agent --mode temporary --helper-token-file ... --helper-cleanup`
// against the in-memory SFTP tree the upload went to.

export const HOME = '/home/tester';
export const SSH_PASSWORD = 'correct horse';

export async function waitFor(predicate, label, timeout = 8000) {
  const deadline = performance.now() + timeout;
  while (!predicate()) {
    assert.ok(performance.now() < deadline, `timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const row = (session, name) => session.listEl.children.find((node) => node.getAttribute('data-files-key') === name);
const HELPER_COMMAND = /^exec '([^']+)\/remotehub-agent' --mode temporary --root '([^']+)' --helper-token-file '([^']+)' --helper-cleanup --helper-ttl (\d+)$/;

function runFakeHelper(channel, fixture, { dir, tokenPath, selfClean, expectToken }) {
  const tree = fixture.remoteTree;
  const snapshot = {
    dirMode: tree.get(dir)?.mode,
    binaryMode: tree.get(`${dir}/remotehub-agent`)?.mode,
    tokenMode: tree.get(tokenPath)?.mode,
  };
  // Like the real helper: read the token, delete the file at once.
  const token = tree.get(tokenPath)?.content?.toString().trim();
  tree.delete(tokenPath);
  const helper = { dir, token, snapshot, channel, requests: [], eof: false, exitCode: null };
  fixture.helpers.push(helper);
  const write = (frame) => channel.write(`${JSON.stringify(frame)}\n`);
  helper.emit = write;
  const finish = (code) => {
    if (helper.exitCode !== null) return;
    helper.exitCode = code;
    if (selfClean) {
      tree.delete(`${dir}/remotehub-agent`);
      tree.delete(dir);
    }
    channel.exit(code);
    channel.end();
  };
  write({ event: 'hello', protocol: 1, name: 'remotehub-agent', version: '0.1.0', mode: 'temporary', capabilities: { files: { watch: true } } });
  let authed = false;
  let buffer = '';
  let nextWatch = 1;
  channel.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const request = JSON.parse(buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
      helper.requests.push(request.op);
      if (!authed) {
        if (request.op !== 'hello' || request.params?.token !== (expectToken ?? token)) {
          write({ id: request.id, ok: false, error: { code: 'unauthorized', message: 'a hello with the local access token is required' } });
          return finish(3);
        }
        authed = true;
      }
      if (request.op === 'hello') write({ id: request.id, ok: true, result: { event: 'authenticated', protocol: 1, mode: 'temporary' } });
      if (request.op === 'watchDirectory') write({ id: request.id, ok: true, result: { watchId: nextWatch++, path: request.params.path } });
      if (request.op === 'unwatchDirectory') write({ id: request.id, ok: true, result: { watchId: request.params.watchId, stopped: true } });
    }
  });
  channel.on('end', () => { helper.eof = true; finish(0); });
}

// SAA-336 options: hostFields are sent when the host is created (e.g. filesAutoHelper);
// persistentAgent runs a scripted persistent agent on the host's loopback port;
// registeredAgent records a persistent agent that connected outbound (what /ws/agent does).
export async function startHelperFixture({ uname = 'Linux x86_64', selfClean = true, expectToken, extraEntries = [], hostNow = 1700010000, ps = 'sshd: tester\n', cwd = 'C /home/tester\nRH_CWD_OK\n', hardlinks = [], hostFields = {}, persistentAgent = false, registeredAgent = false } = {}) {
  const fixture = { outbound: [], timers: new Set(), remoteTree: null, helpers: [], logs: [] };
  fixture.helperDir = await mkdtemp(path.join(os.tmpdir(), 'rh-helper-builds-'));
  await writeFile(path.join(fixture.helperDir, 'remotehub-agent-linux-x86_64'), Buffer.alloc(70_000, 9));
  fixture.env = await startTestApp({ agentPort: 8377, helperDir: fixture.helperDir }, { log: (line) => fixture.logs.push(String(line)) });
  fixture.agent = persistentAgent ? await startPersistentAgent() : null;
  const tokenEntries = persistentAgent ? [[`${HOME}/.remotehub`, { type: 'dir', mode: 0o700 }], [`${HOME}/.remotehub/agent-local-token`, { type: 'file', mode: 0o600, size: AGENT_TOKEN.length + 1, mtime: 1700000600, atime: 1700000600, content: Buffer.from(`${AGENT_TOKEN}\n`) }]] : [];
  fixture.ssh = await startFakeSshServer({
    sftpEntries: [['/tmp', { type: 'dir', mode: 0o1777, uid: 0 }], ...tokenEntries, ...extraEntries],
    onSftpTree(tree) { fixture.remoteTree = tree; },
    onTcpip(info, accept, reject) {
      if (!fixture.agent || info.destIP !== '127.0.0.1' || info.destPort !== 8377) return reject();
      const channel = accept();
      const socket = net.connect(fixture.agent.port, '127.0.0.1');
      channel.pipe(socket).pipe(channel);
      socket.on('error', () => channel.destroy());
      socket.on('close', () => channel.destroy());
      channel.on('close', () => socket.destroy());
    },
    onExec(command, accept, reject) {
      if (command === 'id -u; date +%s' || command === 'ps -ww -A -o args=' || command === CWD_COMMAND || command.startsWith('find -P ')) {
        const channel = accept();
        let out = command.startsWith('id') ? `1000\n${hostNow}\n` : command === CWD_COMMAND ? cwd : ps;
        const find = /^find -P '([^']+)' /.exec(command);
        if (find) {
          const hits = [...fixture.remoteTree.keys()].filter((k) => k.startsWith(`${find[1]}/`) && (fixture.remoteTree.get(k).type === 'symlink' || hardlinks.includes(k)));
          out = `${hits.map((k) => `${k}\n`).join('')}RH_FIND_OK\n`;
        }
        channel.write(out);
        channel.exit(0);
        channel.end();
        return;
      }
      if (command === 'uname -sm') {
        const channel = accept();
        channel.write(`${uname}\n`);
        channel.exit(0);
        channel.end();
        return;
      }
      const match = HELPER_COMMAND.exec(command);
      if (!match) return reject();
      runFakeHelper(accept(), fixture, { dir: match[1], tokenPath: match[3], selfClean, expectToken });
    },
  });
  const { env, ssh, outbound, timers } = fixture;
  const client = httpClient(env.base, env.origin);
  await client.request('/api/auth/setup', { method: 'POST', body: { setupCode: env.app.setupCode, password: 'helper-owner-password' } });
  const created = await client.request('/api/hosts', { method: 'POST', body: { name: 'Helper host', address: '127.0.0.1', port: ssh.port, username: 'tester', ...hostFields } });
  assert.equal(created.status, 201);
  await env.app.store.setKnownHost('127.0.0.1', ssh.port, { keyType: 'ssh-ed25519', fingerprint: fingerprintOf(ssh.publicBlob) });
  fixture.hostId = created.body.host.id;
  if (registeredAgent) {
    env.app.hostStatus.attach(fixture.hostId, 'test:registered', reportFromHello({ mode: 'persistent', version: '0.1.0', system: { os: 'linux', arch: 'x86_64' }, capabilities: { files: { watch: true } } }, 'registered'));
  }
  const context = vm.createContext({
    document: makeDocument(), console, Date, queueMicrotask,
    location: new URL(env.base),
    setTimeout: (fn, ms) => { const id = setTimeout(() => { timers.delete(id); fn(); }, ms); timers.add(id); return id; },
    clearTimeout: (id) => { timers.delete(id); clearTimeout(id); },
    WebSocket: class extends WebSocket {
      constructor(url) { super(url, { headers: { Cookie: client.cookie, Origin: env.origin } }); }
      send(data, ...args) {
        outbound.push(JSON.parse(data).t);
        return super.send(data, ...args);
      }
    },
  });
  const domSource = await readFile(new URL('../../public/js/dom.js', import.meta.url), 'utf8');
  const fileSource = await readFile(new URL('../../public/js/file-session.js', import.meta.url), 'utf8');
  vm.runInContext(domSource.replace(/^export /gm, '') + '\n' + fileSource.replace("import { el } from './dom.js';", '').replace(/^export /gm, '') + '\nglobalThis.FileSession = FileSession;', context);
  // A new Files tab (or a reconnect after a drop) for the same host.
  fixture.newSession = () => {
    const session = new context.FileSession({ host: created.body.host });
    session.show();
    session.connect(SSH_PASSWORD);
    return session;
  };
  fixture.session = fixture.newSession();
  fixture.leftovers = (dir) => [...fixture.remoteTree.keys()].filter((key) => key === dir || key.startsWith(`${dir}/`));
  fixture.stop = async () => {
    fixture.session?.dispose();
    for (const id of timers) clearTimeout(id);
    await ssh.close();
    await fixture.agent?.close();
    await env.stop();
    await rm(fixture.helperDir, { recursive: true, force: true });
  };
  return fixture;
}

export const AGENT_TOKEN = 'c0ffee'.repeat(10) + 'beef';

// A scripted persistent agent on loopback: hello with the token, then watch requests are
// accepted (so the agent counts as live). It never sends filesystem events.
function startPersistentAgent() {
  const sockets = new Set();
  let nextWatch = 1;
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    const write = (frame) => socket.write(`${JSON.stringify(frame)}\n`);
    write({ event: 'hello', protocol: 1, name: 'remotehub-agent', version: '0.1.0', mode: 'persistent', capabilities: { files: { watch: true } } });
    let authorized = false;
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const request = JSON.parse(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        if (!authorized) {
          if (request.op !== 'hello' || request.params?.token !== AGENT_TOKEN) {
            write({ id: request.id, ok: false, error: { code: 'unauthorized', message: 'a hello with the local access token is required' } });
            return socket.end();
          }
          authorized = true;
          write({ id: request.id, ok: true, result: { event: 'authenticated', protocol: 1, mode: 'persistent' } });
        } else if (request.op === 'watchDirectory') {
          write({ id: request.id, ok: true, result: { watchId: nextWatch++, path: request.params.path } });
        } else if (request.op === 'unwatchDirectory') {
          write({ id: request.id, ok: true, result: { watchId: request.params.watchId, stopped: true } });
        }
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    port: server.address().port,
    close: () => new Promise((done) => { for (const socket of sockets) socket.destroy(); server.close(() => done()); }),
  })));
}

export function assertNoSecrets(fixture) {
  const text = fixture.logs.join('\n');
  for (const helper of fixture.helpers) if (helper.token) assert.ok(!text.includes(helper.token), 'helper token never logged');
  assert.ok(!text.includes(SSH_PASSWORD), 'SSH password never logged');
}
