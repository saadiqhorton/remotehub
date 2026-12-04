import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import WebSocket from 'ws';
import { Store } from '../server/store.js';
import { InstructionStream, encode } from '../server/desktop-bridge.js';
import { startFakeGuacdSession } from './helpers/fake-guacd-session.js';
import { httpClient, startTestApp } from './helpers/app-harness.js';

/** SAA-360: remember RDP resize fallback per host; later tabs start with resizing off. */

const RDP_ARGS = ['VERSION_1_5_0', 'hostname', 'port', 'username', 'resize-method', 'ignore-cert', 'security'];
const RDP = { protocol: 'rdp', port: 3389, username: 'alice', domain: 'CORP', security: 'tls', ignoreCert: true };

async function setup() {
  const guacd = await startFakeGuacdSession({ mode: 'ok', argNames: RDP_ARGS });
  const t = await startTestApp({ guacd: { enabled: true, host: '127.0.0.1', port: guacd.port, protocol: 'rdp', timeoutMs: 500, cacheMs: 0 } });
  const client = httpClient(t.base, t.origin);
  const code = (await readFile(`${t.dataDir}/SETUP-CODE.txt`, 'utf8')).trim();
  assert.equal((await client.request('/api/auth/setup', { method: 'POST', body: { setupCode: code, password: 'owner-password-1' } })).status, 200);
  const host = (await client.request('/api/hosts', { method: 'POST', body: { name: 'box', address: '10.9.8.7', port: 22, username: 'me' } })).body.host;
  assert.equal((await client.request(`/api/hosts/${host.id}/desktop`, { method: 'PUT', body: RDP })).status, 200);
  return { guacd, t, client, host, stop: async () => { await t.stop(); await guacd.stop(); } };
}

async function connectParams(s, query = '') {
  const ws = new WebSocket(`${s.t.base.replace('http', 'ws')}/ws/desktop?hostId=${s.host.id}&width=1280&height=720&dpi=96${query}`,
    { headers: { Origin: s.t.origin, Cookie: s.client.cookie } });
  const instructions = [];
  const parser = new InstructionStream();
  ws.on('open', () => ws.send(encode('credentials')));
  ws.on('message', (d) => { for (const i of parser.push(d.toString())) instructions.push(i.elements); });
  ws.on('error', () => {});
  const closed = new Promise((resolve) => ws.on('close', resolve));
  try {
    const end = Date.now() + 4000;
    while (!instructions.some((i) => i[0] === 'ready')) {
      if (Date.now() > end) throw new Error(`timeout waiting for ready; got ${JSON.stringify(instructions)}`);
      await new Promise((r) => setTimeout(r, 10));
    }
    const connect = s.guacd.received.at(-1).find((i) => i[0] === 'connect');
    assert.ok(connect, 'guacd received connect');
    return Object.fromEntries(RDP_ARGS.map((name, index) => [name, connect[index + 1]]));
  } finally {
    ws.close();
    await closed;
  }
}

async function diskHost(dataDir, id) {
  const data = JSON.parse(await readFile(path.join(dataDir, 'remotehub.json'), 'utf8'));
  return data.hosts.find((h) => h.id === id);
}

test('SAA-360: PUT resize-refused remembers the host; GET and a reload still have it', async () => {
  const s = await setup();
  try {
    assert.equal((await s.client.request('/api/hosts')).body.hosts[0].rdpResizeRefused, false);
    const remembered = await s.client.request(`/api/hosts/${s.host.id}/desktop/resize-refused`, { method: 'PUT' });
    assert.equal(remembered.status, 200);
    assert.equal(remembered.body.host.rdpResizeRefused, true);
    assert.equal((await s.client.request('/api/hosts')).body.hosts[0].rdpResizeRefused, true);
    assert.equal((await diskHost(s.t.dataDir, s.host.id)).rdpResizeRefused, true);

    const reloaded = await new Store(s.t.dataDir).load();
    assert.equal(reloaded.getHost(s.host.id).rdpResizeRefused, true, 'survives a server restart');
  } finally { await s.stop(); }
});

test('SAA-360: a remembered host connects with resizing off even without fixed=1', async () => {
  const s = await setup();
  try {
    assert.equal((await connectParams(s))['resize-method'], 'display-update');
    assert.equal((await s.client.request(`/api/hosts/${s.host.id}/desktop/resize-refused`, { method: 'PUT' })).status, 200);
    assert.equal((await connectParams(s))['resize-method'], '', 'stored flag turns resizing off');
  } finally { await s.stop(); }
});

test('SAA-360: saving desktop settings clears the flag so the next connect tries resize again', async () => {
  const s = await setup();
  try {
    assert.equal((await s.client.request(`/api/hosts/${s.host.id}/desktop/resize-refused`, { method: 'PUT' })).status, 200);
    const saved = await s.client.request(`/api/hosts/${s.host.id}/desktop`, { method: 'PUT', body: { ...RDP, username: 'bob' } });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.host.rdpResizeRefused, false);
    assert.equal((await diskHost(s.t.dataDir, s.host.id)).rdpResizeRefused, undefined);
    assert.equal((await connectParams(s))['resize-method'], 'display-update');
  } finally { await s.stop(); }
});

test('SAA-360: changing the computer address clears the flag', async () => {
  const s = await setup();
  try {
    assert.equal((await s.client.request(`/api/hosts/${s.host.id}/desktop/resize-refused`, { method: 'PUT' })).status, 200);
    const edited = await s.client.request(`/api/hosts/${s.host.id}`, {
      method: 'PUT',
      body: { name: 'box', address: '10.9.8.99', port: 22, username: 'me' },
    });
    assert.equal(edited.status, 200);
    assert.equal(edited.body.host.rdpResizeRefused, false);
    assert.equal((await diskHost(s.t.dataDir, s.host.id)).rdpResizeRefused, undefined);
  } finally { await s.stop(); }
});

test('SAA-360: removing desktop, unknown host, VNC, and a password in the body are refused without storing a password', async () => {
  const s = await setup();
  try {
    assert.equal((await s.client.request(`/api/hosts/${s.host.id}/desktop/resize-refused`, { method: 'PUT' })).status, 200);
    const removed = await s.client.request(`/api/hosts/${s.host.id}/desktop`, { method: 'DELETE' });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.host.rdpResizeRefused, false);
    assert.equal((await diskHost(s.t.dataDir, s.host.id)).rdpResizeRefused, undefined);

    assert.equal((await s.client.request(`/api/hosts/${s.host.id}/desktop/resize-refused`, { method: 'PUT' })).status, 404);
    assert.equal((await s.client.request('/api/hosts/nope/desktop/resize-refused', { method: 'PUT' })).status, 404);

    assert.equal((await s.client.request(`/api/hosts/${s.host.id}/desktop`, { method: 'PUT', body: { protocol: 'vnc', port: 5909 } })).status, 200);
    assert.equal((await s.client.request(`/api/hosts/${s.host.id}/desktop/resize-refused`, { method: 'PUT' })).status, 404);

    const withPassword = await s.client.request(`/api/hosts/${s.host.id}/desktop`, { method: 'PUT', body: { ...RDP } });
    assert.equal(withPassword.status, 200);
    const leaked = await s.client.request(`/api/hosts/${s.host.id}/desktop/resize-refused`, {
      method: 'PUT',
      body: { password: 'never-store-this' },
    });
    assert.equal(leaked.status, 400);
    const listed = JSON.stringify((await s.client.request('/api/hosts')).body);
    assert.ok(!listed.includes('never-store-this'));
    const disk = JSON.stringify(await diskHost(s.t.dataDir, s.host.id));
    assert.ok(!disk.includes('never-store-this'));
    assert.equal((await diskHost(s.t.dataDir, s.host.id)).rdpResizeRefused, undefined);
  } finally { await s.stop(); }
});
