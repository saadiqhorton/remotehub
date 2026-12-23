import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { httpClient, openAgent, openWs, sleep, startTestApp } from './helpers/app-harness.js';

// RemoteHub stream, consent wait (docs/native-stream.md): on Wayland the agent holds screen.start
// while the person at the computer answers the portal dialog. These run on the real server and
// /ws/agent, with a short start timeout (screenStartTimeoutMs) and a scripted agent that controls
// every reply, so a silent or slow agent is observed without waiting two minutes.

const OWNER_PASSWORD = 'owner-password-123';
const CODEC = 'avc1.42E01F';
const START_TIMEOUT_MS = 400;
let env;
let client;

before(async () => {
  env = await startTestApp({ screenStartTimeoutMs: START_TIMEOUT_MS });
  client = httpClient(env.base, env.origin);
  const setup = await client.request('/api/auth/setup', { method: 'POST', body: { setupCode: env.app.setupCode, password: OWNER_PASSWORD } });
  assert.equal(setup.status, 200);
});
after(async () => { await env.stop(); });

async function hostWithCredential(name) {
  const created = await client.request('/api/hosts', { method: 'POST', body: { name, address: '127.0.0.1', port: 22, username: 'tester' } });
  const issued = await client.request(`/api/hosts/${created.body.host.id}/agent`, { method: 'POST' });
  assert.equal(issued.status, 201);
  return { host: created.body.host, token: issued.body.token };
}

/**
 * A scripted agent. `onStart(message, agent)` decides what to do with each screen.start (answer
 * now, answer later, or never). screen.stop is acknowledged on arrival, as the real agent does.
 */
async function connectAgent(hostId, token, { onStart = () => {} } = {}) {
  const agent = openAgent(env.base);
  await agent.opened;
  agent.send({
    event: 'hello', protocol: 1, name: 'remotehub-agent', version: '0.3.0', mode: 'persistent', hostId, token,
    operations: ['fs.list', 'screen.capture'], capabilities: { desktop: { nativeStream: true } },
  });
  await agent.untilControl((m) => m.event === 'authenticated', 'authenticated');
  agent.starts = () => agent.control.filter((m) => m.op === 'screen.start');
  agent.stops = () => agent.control.filter((m) => m.op === 'screen.stop');
  agent.ws.on('message', (raw) => {
    const message = JSON.parse(raw.toString('utf8'));
    if (message.op === 'screen.stop') agent.send({ id: message.id, ok: true, result: {} });
    if (message.op === 'screen.start') onStart(message, agent);
  });
  return agent;
}

async function openTab(hostId) {
  const tab = openWs(env.base, `/ws/desktop-screen?hostId=${encodeURIComponent(hostId)}`, {
    headers: { Origin: env.origin, Cookie: client.cookie },
  });
  await tab.opened;
  return tab;
}

test('a start nobody answers is asked once, the agent is told to stop, and the tab says so in plain words', async () => {
  const { host, token } = await hostWithCredential('Never answers');
  const agent = await connectAgent(host.id, token); // never answers screen.start
  const tab = await openTab(host.id);
  await tab.untilControl((m) => m.type === 'waiting' && m.reason === 'consent', 'told the person is being asked');
  await tab.untilControl((m) => m.type === 'unavailable', 'unavailable once the start times out', 3000);
  assert.match(tab.control.find((m) => m.type === 'unavailable').reason, /didn’t answer in time/);
  await agent.until(() => agent.stops().length === 1, 'screen.stop after the timeout');
  await sleep(4 * START_TIMEOUT_MS);
  assert.equal(agent.starts().length, 1, 'the server does not ask again on its own');
  agent.ws.close();
  tab.ws.close();
});

test('a refused consent is shown in plain words and is not asked again', async () => {
  const { host, token } = await hostWithCredential('Refused');
  const agent = await connectAgent(host.id, token, {
    onStart: (message, a) => a.send({ id: message.id, ok: false, error: { code: 'unsupported', message: 'the person on this computer declined screen and keyboard sharing while choosing which screen to share' } }),
  });
  const tab = await openTab(host.id);
  await tab.untilControl((m) => m.type === 'unavailable', 'the refusal reaches the tab');
  assert.match(tab.control.find((m) => m.type === 'unavailable').reason, /declined screen and keyboard sharing/);
  await sleep(4 * START_TIMEOUT_MS);
  assert.equal(agent.starts().length, 1, 'a refusal is not retried');
  agent.ws.close();
  tab.ws.close();
});

test('an answer that comes after the person allows it is waited for: one request, then the picture', async () => {
  const { host, token } = await hostWithCredential('Slow answer');
  const agent = await connectAgent(host.id, token, {
    onStart: (message, a) => setTimeout(() => a.send({ id: message.id, ok: true, result: { width: 1280, height: 720, codec: CODEC } }), 150),
  });
  const tab = await openTab(host.id);
  await tab.untilControl((m) => m.type === 'format' && m.codec === CODEC, 'format after the answer', 3000);
  assert.equal(agent.starts().length, 1, 'the slow answer did not cause a second request');
  assert.equal(tab.control.filter((m) => m.type === 'unavailable').length, 0);
  agent.ws.close();
  tab.ws.close();
});

test('a second tab joining during the wait adds no request; the last tab leaving stops the agent’s wait', async () => {
  const { host, token } = await hostWithCredential('Two tabs');
  const agent = await connectAgent(host.id, token); // never answers, so the wait is still on
  const first = await openTab(host.id);
  await agent.until(() => agent.starts().length === 1, 'the first tab’s start');
  const second = await openTab(host.id); // takes over from the first tab
  await second.untilControl((m) => m.type === 'waiting' && m.reason === 'consent', 'the second tab is told the person is being asked');
  await first.untilControl((m) => m.type === 'ended', 'the first tab is told it was taken over');
  await sleep(100);
  assert.equal(agent.starts().length, 1, 'one request for the computer');
  assert.equal(agent.stops().length, 0, 'the wait goes on while a tab watches');
  second.ws.close();
  await agent.until(() => agent.stops().length === 1, 'screen.stop when the last tab leaves', 2000);
  agent.ws.close();
});
