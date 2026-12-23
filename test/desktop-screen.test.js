import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { httpClient, openAgent, openWs, sleep, startTestApp } from './helpers/app-harness.js';
import { SCREEN_CLOSE } from '../server/desktop-screen.js';

// RemoteHub stream (SAA-311, docs/native-stream.md): a scripted agent registers over the real
// /ws/agent with a real host credential, and Desktop tabs watch /ws/desktop-screen. The agent
// answers screen.start itself, so each test controls exactly what it sends back.

const OWNER_PASSWORD = 'owner-password-123';
const CODEC = 'avc1.42E01F';
let env;
let client;

before(async () => {
  env = await startTestApp();
  client = httpClient(env.base, env.origin);
  const setup = await client.request('/api/auth/setup', { method: 'POST', body: { setupCode: env.app.setupCode, password: OWNER_PASSWORD } });
  assert.equal(setup.status, 200);
});
after(async () => { await env.stop(); });

async function hostWithCredential(name = 'Screen box') {
  const created = await client.request('/api/hosts', { method: 'POST', body: { name, address: '127.0.0.1', port: 22, username: 'tester' } });
  const issued = await client.request(`/api/hosts/${created.body.host.id}/agent`, { method: 'POST' });
  assert.equal(issued.status, 201);
  return { host: created.body.host, token: issued.body.token };
}

const CAPABLE = { desktop: { nativeStream: true } };
const OPS = ['fs.list', 'screen.capture'];

/**
 * A scripted agent. `replies` maps an op to a reply (or a function returning one); screen.input
 * and screen.stop are acknowledged on arrival, so the server's request budget never fills up.
 */
async function connectAgent(hostId, token, { operations = OPS, capabilities = CAPABLE, startReply = null } = {}) {
  const agent = openAgent(env.base);
  await agent.opened;
  agent.send({ event: 'hello', protocol: 1, name: 'remotehub-agent', version: '0.3.0', mode: 'persistent', hostId, token, operations, capabilities });
  await agent.untilControl((m) => m.event === 'authenticated', 'authenticated');
  agent.requests = (op) => agent.control.filter((m) => m.op === op);
  agent.answer = async (op, reply, nth = 1) => {
    await agent.until(() => agent.requests(op).length >= nth, `${op} #${nth}`);
    agent.send({ id: agent.requests(op)[nth - 1].id, ...reply });
  };
  agent.ws.on('message', (raw) => {
    const message = JSON.parse(raw.toString('utf8'));
    if (message.op === 'screen.input' || message.op === 'screen.stop') agent.send({ id: message.id, ok: true, result: {} });
    if (message.op === 'screen.start' && startReply) agent.send({ id: message.id, ...startReply });
  });
  agent.frame = (bytes, key) => agent.send({ event: 'screenFrame', data: Buffer.from(bytes).toString('base64'), key, ts: 1 });
  return agent;
}

const tabHeaders = (origin = env.origin) => ({ Origin: origin, Cookie: client.cookie });
async function openTab(hostId, headers = tabHeaders()) {
  const tab = openWs(env.base, `/ws/desktop-screen?hostId=${encodeURIComponent(hostId)}`, { headers });
  await tab.opened;
  return tab;
}
const startOk = { ok: true, result: { width: 1280, height: 720, codec: CODEC } };

test('refusals: foreign Origin, no login, unknown computer, a computer without a registered agent, logout', async () => {
  const { host } = await hostWithCredential('Guarded');
  const foreign = openWs(env.base, `/ws/desktop-screen?hostId=${host.id}`, { headers: tabHeaders('http://evil.example') });
  assert.equal(await foreign.closedWithCode(), SCREEN_CLOSE.ORIGIN);
  const anonymous = openWs(env.base, `/ws/desktop-screen?hostId=${host.id}`, { headers: { Origin: env.origin } });
  assert.equal(await anonymous.closedWithCode(), SCREEN_CLOSE.AUTH);
  const unknown = openWs(env.base, '/ws/desktop-screen?hostId=nope', { headers: tabHeaders() });
  assert.equal(await unknown.closedWithCode(), SCREEN_CLOSE.UNKNOWN_HOST);
  const plain = await client.request('/api/hosts', { method: 'POST', body: { name: 'No agent', address: '127.0.0.1', port: 22, username: 'tester' } });
  const noAgent = openWs(env.base, `/ws/desktop-screen?hostId=${plain.body.host.id}`, { headers: tabHeaders() });
  assert.equal(await noAgent.closedWithCode(), SCREEN_CLOSE.NOT_SET_UP);

  const tab = await openTab(host.id);
  const closed = tab.closedWithCode();
  assert.equal((await client.request('/api/auth/logout', { method: 'POST' })).status, 200);
  assert.equal(await closed, SCREEN_CLOSE.AUTH, 'logging out ends the stream too');
  // Log back in for the tests below.
  const login = await client.request('/api/auth/login', { method: 'POST', body: { password: OWNER_PASSWORD } });
  assert.equal(login.status, 200);
});

test('a tab waits for the agent, streams once the agent is authenticated, and gets the format', async () => {
  const { host, token } = await hostWithCredential();
  const tab = await openTab(host.id);
  await tab.untilControl((m) => m.type === 'waiting' && m.reason === 'no-agent', 'waiting for an agent');

  const agent = await connectAgent(host.id, token);
  await agent.answer('screen.start', startOk);
  const ops = agent.control.map((m) => m.event || m.op);
  assert.ok(ops.indexOf('authenticated') < ops.indexOf('screen.start'), 'screen.start comes after authenticated (the agent ignores earlier requests)');
  assert.deepEqual(agent.requests('screen.start')[0].params, { maxWidth: 1920, maxFps: 30 });
  await tab.untilControl((m) => m.type === 'format' && m.codec === CODEC, 'format');
  assert.deepEqual(tab.control.find((m) => m.type === 'format'), { type: 'format', width: 1280, height: 720, codec: CODEC });
  agent.ws.close();
  tab.ws.close();
});

test('frames reach the tab as flagged binary; a tab that joins mid-stream waits for a key frame', async () => {
  const { host, token } = await hostWithCredential('Frames');
  const agent = await connectAgent(host.id, token);
  const first = await openTab(host.id);
  await agent.answer('screen.start', startOk);
  await first.untilControl((m) => m.type === 'format', 'format');

  agent.frame([0, 0, 0, 1, 0x67, 1], true);
  await first.until(() => first.binaries.length === 1, 'key frame');
  assert.deepEqual([...first.binaries[0]], [1, 0, 0, 0, 1, 0x67, 1], 'flags byte 1 (key), then the access unit unchanged');
  agent.frame([0, 0, 0, 1, 0x41, 2], false);
  await first.until(() => first.binaries.length === 2, 'delta frame');
  assert.deepEqual([...first.binaries[1]], [0, 0, 0, 0, 1, 0x41, 2], 'flags byte 0 (delta)');

  const late = await openTab(host.id);
  await late.untilControl((m) => m.type === 'format', 'format for a late tab');
  agent.frame([0, 0, 0, 1, 0x41, 3], false); // a delta the late tab cannot decode yet
  await sleep(100);
  assert.equal(late.binaries.length, 0, 'no delta before the first key frame it has seen');
  agent.frame([0, 0, 0, 1, 0x67, 4], true);
  await late.until(() => late.binaries.length === 1, 'the next key frame');
  assert.equal(late.binaries[0][0], 1);
  agent.frame([0, 0, 0, 1, 0x41, 5], false);
  await late.until(() => late.binaries.length === 2, 'deltas follow the key frame');
  first.ws.close(); late.ws.close(); agent.ws.close();
});

test('input: valid events reach the agent exactly as sent; invalid messages are dropped whole', async () => {
  const { host, token } = await hostWithCredential('Input');
  const agent = await connectAgent(host.id, token);
  const tab = await openTab(host.id);
  await agent.answer('screen.start', startOk);
  await tab.untilControl((m) => m.type === 'format', 'format');

  const events = [
    { k: 'move', x: 0, y: 1 },
    { k: 'button', button: 2, down: true },
    { k: 'wheel', dx: -3, dy: 100 },
    { k: 'key', code: 'KeyA', down: true },
    { k: 'key', code: 'ShiftLeft', down: false },
    { k: 'releaseAll' },
  ];
  tab.send({ type: 'input', events });
  await agent.until(() => agent.requests('screen.input').length === 1, 'the valid message is forwarded');
  assert.deepEqual(agent.requests('screen.input')[0].params, { events });

  const bad = [
    [{ type: 'input', events: [{ k: 'shell', cmd: 'id' }] }, 'unknown kind'],
    [{ type: 'input', events: [{ k: 'move', x: 1.5, y: 0 }] }, 'x out of range'],
    [{ type: 'input', events: [{ k: 'move', x: 0.5, y: 0.5, z: 1 }] }, 'extra field'],
    [{ type: 'input', events: [{ k: 'button', button: 3, down: true }] }, 'button 3'],
    [{ type: 'input', events: [{ k: 'button', button: 0, down: 'yes' }] }, 'down not a boolean'],
    [{ type: 'input', events: [{ k: 'wheel', dx: 0.5, dy: 0 }] }, 'fractional wheel'],
    [{ type: 'input', events: [{ k: 'wheel', dx: 101, dy: 0 }] }, 'wheel past the limit'],
    [{ type: 'input', events: [{ k: 'key', code: 'Key A', down: true }] }, 'code with a space'],
    [{ type: 'input', events: [{ k: 'key', code: '../etc', down: true }] }, 'code with path characters'],
    [{ type: 'input', events: [{ k: 'key', code: 'KeyA', down: true }, { k: 'nope' }] }, 'one bad event among good ones'],
    [{ type: 'input', events: [] }, 'empty list'],
    [{ type: 'input', events: Array.from({ length: 65 }, () => ({ k: 'releaseAll' })) }, 'more than 64 events'],
    [{ type: 'input' }, 'no events'],
    [{ type: 'exec', events: [{ k: 'releaseAll' }] }, 'not an input message'],
    ['not json', 'not JSON'],
    ['[1,2]', 'an array, not an object'],
  ];
  for (const [payload] of bad) tab.sendRaw(typeof payload === 'string' ? payload : JSON.stringify(payload));
  tab.sendRaw(Buffer.from([1, 2, 3])); // binary is never input
  tab.sendRaw(JSON.stringify({ type: 'input', events: [{ k: 'releaseAll' }], pad: 'x'.repeat(20 * 1024) })); // over the size cap
  await sleep(300);
  assert.equal(agent.requests('screen.input').length, 1, `nothing else forwarded (${bad.map((b) => b[1]).join(', ')})`);
  tab.ws.close(); agent.ws.close();
});

test('input is rate limited per tab, and ignored while no capture is running', async () => {
  const { host, token } = await hostWithCredential('Rate');
  const agent = await connectAgent(host.id, token);
  const tab = await openTab(host.id);
  tab.send({ type: 'input', events: [{ k: 'releaseAll' }] });
  await sleep(150);
  assert.equal(agent.requests('screen.input').length, 0, 'before the stream starts, input goes nowhere');
  await agent.answer('screen.start', startOk);
  await tab.untilControl((m) => m.type === 'format', 'format');
  for (let i = 0; i < 150; i += 1) tab.send({ type: 'input', events: [{ k: 'move', x: 0.5, y: 0.5 }] });
  await sleep(300);
  const forwarded = agent.requests('screen.input').length;
  assert.ok(forwarded >= 50 && forwarded <= 100, `at most 100 messages a second reach the agent (got ${forwarded})`);
  tab.ws.close(); agent.ws.close();
});

test('leaving releases held keys and buttons on the agent, and the last tab leaving stops the capture', async () => {
  const { host, token } = await hostWithCredential('Leave');
  const agent = await connectAgent(host.id, token);
  const tab = await openTab(host.id);
  await agent.answer('screen.start', startOk);
  await tab.untilControl((m) => m.type === 'format', 'format');
  tab.send({ type: 'input', events: [{ k: 'key', code: 'ControlLeft', down: true }, { k: 'button', button: 0, down: true }] });
  await agent.until(() => agent.requests('screen.input').length === 1, 'keys pressed');

  tab.ws.close();
  await agent.until(() => agent.requests('screen.input').length === 2, 'release when the tab leaves');
  assert.deepEqual(agent.requests('screen.input')[1].params, { events: [{ k: 'releaseAll' }] });
  await agent.until(() => agent.requests('screen.stop').length === 1, 'screen.stop when the last tab leaves');
  agent.ws.close();
});

test('one viewer per computer: a new tab takes over, the old one is told, and only the new one gets frames', async () => {
  const { host, token } = await hostWithCredential('Takeover');
  const agent = await connectAgent(host.id, token);
  const old = await openTab(host.id);
  await agent.answer('screen.start', startOk);
  await old.untilControl((m) => m.type === 'format', 'format');
  const fresh = await openTab(host.id);
  await fresh.untilControl((m) => m.type === 'format', 'format for the new tab');
  await old.untilControl((m) => m.type === 'ended' && /took over/.test(m.reason), 'the old tab is told');
  agent.frame([0, 0, 0, 1, 0x67, 9], true);
  await fresh.until(() => fresh.binaries.length === 1, 'frames to the new tab');
  assert.equal(old.binaries.length, 0, 'the old tab gets no frames');
  assert.equal(agent.requests('screen.start').length, 1, 'one capture serves the one viewer');
  fresh.ws.close(); agent.ws.close();
});

test('an agent without screen.capture is told it is too old, and no capture is started', async () => {
  const { host, token } = await hostWithCredential('Old agent');
  const agent = await connectAgent(host.id, token, { operations: ['fs.list'], capabilities: {} });
  const tab = await openTab(host.id);
  await tab.untilControl((m) => m.type === 'unavailable' && /too old/.test(m.reason), 'update hint');
  assert.equal(agent.requests('screen.start').length, 0, 'never asks an agent that cannot stream');
  agent.ws.close(); tab.ws.close();
});

test('a failed start says why in plain words; a stream that ends says so, to a tab that joins later too', async () => {
  const failing = await hostWithCredential('No session');
  const failAgent = await connectAgent(failing.host.id, failing.token);
  const failTab = await openTab(failing.host.id);
  await failAgent.answer('screen.start', { ok: false, error: { code: 'unsupported', message: 'no graphical session for this user' } });
  await failTab.untilControl((m) => m.type === 'unavailable' && /There’s no screen to stream/.test(m.reason), 'plain reason');

  const ends = await hostWithCredential('Stream ends');
  const endAgent = await connectAgent(ends.host.id, ends.token);
  const endTab = await openTab(ends.host.id);
  await endAgent.answer('screen.start', startOk);
  await endTab.untilControl((m) => m.type === 'format', 'format');
  endAgent.send({ event: 'screenEnd', reason: 'pipe closed' });
  await endTab.untilControl((m) => m.type === 'ended' && /pipe closed/.test(m.reason), 'ended');
  const late = await openTab(ends.host.id);
  await late.untilControl((m) => m.type === 'ended', 'a later tab is told too');
  for (const s of [failAgent, failTab, endAgent, endTab, late]) s.ws.close();
});

test('an agent that drops shows waiting; when it comes back the stream resumes for the open tab', async () => {
  const { host, token } = await hostWithCredential('Flaky');
  const tab = await openTab(host.id);
  const first = await connectAgent(host.id, token);
  await first.answer('screen.start', startOk);
  await tab.untilControl((m) => m.type === 'format', 'format');
  first.ws.close();
  await tab.until(() => tab.control.filter((m) => m.type === 'waiting').length === 2, 'waiting after the drop');
  const second = await connectAgent(host.id, token);
  await second.answer('screen.start', startOk);
  await tab.until(() => tab.control.filter((m) => m.type === 'format').length === 2, 'format again');
  second.frame([0, 0, 0, 1, 0x67, 1], true);
  await tab.until(() => tab.binaries.length === 1, 'frames again');
  tab.ws.close(); second.ws.close();
});

test('the RemoteHub stream is chosen per host: saved only while the agent reports it, and no guacd settings are touched', async () => {
  const { host, token } = await hostWithCredential('Chooser');
  const refused = await client.request(`/api/hosts/${host.id}/desktop`, { method: 'PUT', body: { preference: 'nativeStream' } });
  assert.equal(refused.status, 400, 'refused while no agent reports it');
  const agent = await connectAgent(host.id, token);
  const chosen = await client.request(`/api/hosts/${host.id}/desktop`, { method: 'PUT', body: { preference: 'nativeStream' } });
  assert.equal(chosen.status, 200);
  assert.equal(chosen.body.host.desktopPreference, 'nativeStream');
  assert.equal(chosen.body.host.desktop, null, 'no guacd settings are saved for the stream');
  const native = chosen.body.host.desktopBackends.find((b) => b.backend === 'nativeStream');
  assert.deepEqual([native.available, native.selectable], [true, true]);
  agent.ws.close();
});

test('Auto takes the RemoteHub stream only when no RDP or VNC is available', async () => {
  const { host, token } = await hostWithCredential('Auto');
  const agent = await connectAgent(host.id, token);
  const auto = await client.request(`/api/hosts/${host.id}/desktop`, { method: 'PUT', body: { preference: 'auto' } });
  assert.equal(auto.status, 200);
  assert.equal(auto.body.host.desktopPreference, 'auto');
  assert.equal(auto.body.host.desktop, null, 'Auto picked the stream, so no protocol was saved');
  agent.ws.close();
});
