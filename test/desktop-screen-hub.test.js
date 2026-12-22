import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { SCREEN_LIMITS, ScreenHub, parseScreenEvents } from '../server/desktop-screen.js';

// Unit tests for the RemoteHub stream hub with fake sockets: the parts a real socket can't show
// on demand (a slow tab, a hub that must not send before authentication, exact validation).

class FakeSocket extends EventEmitter {
  constructor() { super(); this.readyState = 1; this.OPEN = 1; this.bufferedAmount = 0; this.sent = []; this.closed = null; }
  send(data) { this.sent.push(data); }
  close(code, reason) { this.closed = { code, reason }; this.readyState = 3; this.emit('close'); }
}

function setup() {
  const observers = [];
  const authObservers = [];
  const records = new Map();
  const registry = {
    observe: (fn) => observers.push(fn),
    onAuthenticated: (fn) => authObservers.push(fn),
    get: (hostId) => records.get(hostId) ?? null,
  };
  const hostStatus = { reports: () => [{ source: 'registered', capabilities: { desktop: { nativeStream: true } } }] };
  const hub = new ScreenHub({ registry, hostStatus, retryMs: 10_000, slowBufferBytes: SCREEN_LIMITS.slowBufferBytes });
  const agent = { ws: new FakeSocket(), hello: { operations: ['screen.capture'] }, authenticated: false, requests: [], starts: [] };
  agent.request = (op, params) => new Promise((resolve) => { agent.requests.push({ op, params, resolve }); });
  return { hub, registry, records, observers, authObservers, agent };
}

// The registry's order: observers are told of a connection, then (after `authenticated`) the
// authenticated observers. Nothing may be sent to the agent before the second step.
function connect(env, hostId) {
  env.records.set(hostId, env.agent);
  env.agent.authenticated = false;
  for (const fn of env.observers) fn(hostId, true);
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

function authenticate(env, hostId) {
  env.agent.authenticated = true;
  for (const fn of env.authObservers) fn(hostId);
}

test('nothing is sent to the agent before it is authenticated; capture starts right after', () => {
  const env = setup();
  const tab = new FakeSocket();
  env.hub.attach(tab, 'h1'); // a tab waiting for an agent
  connect(env, 'h1');
  assert.equal(env.agent.requests.length, 0, 'a connected but unauthenticated agent gets no request');
  assert.equal(JSON.parse(tab.sent[0]).reason, 'no-agent');
  authenticate(env, 'h1');
  assert.deepEqual(env.agent.requests.map((r) => r.op), ['screen.start']);
});

test('a slow tab skips to the next key frame, and gets no frame until one arrives', async () => {
  const env = setup();
  const tab = new FakeSocket();
  env.hub.attach(tab, 'h2');
  connect(env, 'h2');
  authenticate(env, 'h2');
  env.agent.requests[0].resolve({ ok: true, result: { width: 2, height: 2, codec: 'avc1.42E01F' } });
  await tick();
  assert.equal(JSON.parse(tab.sent.at(-1)).type, 'format');
  const frame = (key, n) => env.hub.agentEvent('h2', { event: 'screenFrame', data: Buffer.from([n]).toString('base64'), key });
  frame(true, 1);
  assert.deepEqual(tab.sent.at(-1), Buffer.from([1, 1]), 'the key frame is sent with its flag');
  tab.bufferedAmount = SCREEN_LIMITS.slowBufferBytes + 1;
  frame(false, 2); // dropped: the tab is behind
  frame(true, 3); // a key frame while behind is dropped too; the tab waits for the next one
  const sentBefore = tab.sent.length;
  tab.bufferedAmount = 0;
  frame(false, 4); // a delta after the skip: not decodable without a key frame, so dropped
  assert.equal(tab.sent.length, sentBefore, 'no delta after a skip before a key frame');
  frame(true, 5);
  assert.deepEqual(tab.sent.at(-1), Buffer.from([1, 5]), 'the next key frame resumes the stream');
  frame(false, 6);
  assert.deepEqual(tab.sent.at(-1), Buffer.from([0, 6]), 'deltas follow the key frame');
});

test('frames are refused unless they are base64 within the size cap', async () => {
  const env = setup();
  const tab = new FakeSocket();
  env.hub.attach(tab, 'h3');
  connect(env, 'h3');
  authenticate(env, 'h3');
  env.agent.requests[0].resolve({ ok: true, result: { width: 2, height: 2, codec: 'avc1.42E01F' } });
  await tick();
  assert.equal(JSON.parse(tab.sent.at(-1)).type, 'format');
  const before = tab.sent.length;
  env.hub.agentEvent('h3', { event: 'screenFrame', data: 'not base64!!', key: true });
  env.hub.agentEvent('h3', { event: 'screenFrame', data: 'A'.repeat(SCREEN_LIMITS.maxFrameBase64 + 4), key: true });
  env.hub.agentEvent('h3', { event: 'screenFrame', data: 42, key: true });
  env.hub.agentEvent('h3', { event: 'screenFrame', data: '', key: true });
  assert.equal(tab.sent.length, before, 'nothing malformed reaches the tab');
});

test('parseScreenEvents accepts exactly the contract events and refuses everything else', () => {
  assert.deepEqual(parseScreenEvents([{ k: 'move', x: 0, y: 1 }, { k: 'button', button: 1, down: false }, { k: 'wheel', dx: 0, dy: -100 }, { k: 'key', code: 'Digit1', down: true }, { k: 'releaseAll' }]),
    [{ k: 'move', x: 0, y: 1 }, { k: 'button', button: 1, down: false }, { k: 'wheel', dx: 0, dy: -100 }, { k: 'key', code: 'Digit1', down: true }, { k: 'releaseAll' }]);
  const refused = [
    null, 'x', [], [{}], [{ k: 'move', x: NaN, y: 0 }], [{ k: 'move', x: '0.5', y: 0 }], [{ k: 'move', x: -0.1, y: 0 }],
    [{ k: 'button', button: 0 }], [{ k: 'button', button: 0, down: true, extra: 1 }], [{ k: 'wheel', dx: Infinity, dy: 0 }],
    [{ k: 'key', code: '', down: true }], [{ k: 'key', code: '1Key', down: true }], [{ k: 'key', code: 'KeyA' }], [{ k: 'releaseAll', x: 1 }],
    [{ k: 'Move', x: 0, y: 0 }], [{ k: '__proto__' }], Array.from({ length: 65 }, () => ({ k: 'releaseAll' })),
  ];
  for (const events of refused) assert.equal(parseScreenEvents(events), null, JSON.stringify(events));
  const json = JSON.parse('[{"k":"key","code":"KeyA","down":true,"__proto__":{"admin":true}}]');
  assert.equal(parseScreenEvents(json), null, 'an extra key (even __proto__) is refused');
});
