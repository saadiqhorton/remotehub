import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { ValidationError, validateHost } from '../server/validate.js';
import { discoveryPortsFor, DISCOVERY_DEFAULT_PORTS } from '../server/desktop-discovery.js';
import { desktopBackends, selectDesktopBackend } from '../public/js/desktop-auto.js';
import { closedPort, httpClient, startTestApp } from './helpers/app-harness.js';
import { startFakeVncServer } from './helpers/fake-vnc-server.js';

const SECRET = 'desktop-Secret-Pw-341';

async function ownerApp(overrides = {}) {
  const t = await startTestApp(overrides);
  const client = httpClient(t.base, t.origin);
  const code = (await readFile(`${t.dataDir}/SETUP-CODE.txt`, 'utf8')).trim();
  assert.equal((await client.request('/api/auth/setup', { method: 'POST', body: { setupCode: code, password: 'owner-password-1' } })).status, 200);
  return { t, client, stop: () => t.stop() };
}

test('validateHost accepts an optional desktop port and rejects a bad one', () => {
  assert.equal(validateHost({ name: 'NAS', address: '10.0.0.5', username: 'admin' }).desktopPort, undefined);
  assert.equal(validateHost({ name: 'NAS', address: '10.0.0.5', username: 'admin', desktopPort: '' }).desktopPort, null);
  assert.equal(validateHost({ name: 'NAS', address: '10.0.0.5', username: 'admin', desktopPort: '15901' }).desktopPort, 15901);
  assert.throws(() => validateHost({ name: 'NAS', address: '10.0.0.5', username: 'admin', desktopPort: 70000 }), ValidationError);
  assert.throws(() => validateHost({ name: 'NAS', address: '10.0.0.5', username: 'admin', desktopPort: 'abc' }), ValidationError);
});

test('discoveryPortsFor uses the entered or saved port and skips 5900/3389 when one is set', () => {
  assert.deepEqual(discoveryPortsFor('vnc', { address: 'x', desktopPort: 15901 }), [15901]);
  assert.deepEqual(discoveryPortsFor('rdp', { address: 'x', desktopPort: 15901 }), [15901]);
  assert.deepEqual(discoveryPortsFor('vnc', { address: 'x', desktop: { protocol: 'vnc', port: 15901 } }), [15901, DISCOVERY_DEFAULT_PORTS.vnc]);
  assert.deepEqual(discoveryPortsFor('rdp', { address: 'x', desktop: { protocol: 'vnc', port: 15901 } }), [DISCOVERY_DEFAULT_PORTS.rdp]);
  assert.deepEqual(discoveryPortsFor('vnc', { address: 'x', desktop: { protocol: 'vnc', port: 15901 }, desktopPort: 15901 }, { extraPorts: { vnc: 5901 } }), [15901, 5901]);
  assert.ok(!discoveryPortsFor('vnc', { address: 'x', desktopPort: 15901 }).includes(5900));
  assert.ok(!discoveryPortsFor('rdp', { address: 'x', desktopPort: 15901 }).includes(3389));
  assert.deepEqual(discoveryPortsFor('vnc', { address: 'x' }), [5900]);
});

test('an entered desktop port counts as saved, so Auto does not ask to confirm that port', () => {
  const b = desktopBackends({ discovery: { rdp: { available: false, reason: 'x' }, vnc: { available: true, port: 15901 } }, saved: { desktopPort: 15901 } });
  const vnc = b.find((x) => x.backend === 'vnc');
  assert.equal(vnc.unconfirmed, false);
  assert.equal(selectDesktopBackend(b, 'auto').backend, 'vnc');
});

test('SAA-341: owner can set, view and clear desktop settings; a password is never stored', async () => {
  const s = await ownerApp();
  try {
    const created = await s.client.request('/api/hosts', {
      method: 'POST',
      body: { name: 'box', address: '127.0.0.1', port: 22, username: 'me', desktopPort: 15901 },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.host.desktopPort, 15901);
    assert.equal(created.body.host.desktop, null);
    const id = created.body.host.id;

    const refused = await s.client.request(`/api/hosts/${id}/desktop`, {
      method: 'PUT',
      body: { protocol: 'vnc', port: 15901, username: 'vncuser', password: SECRET },
    });
    assert.equal(refused.status, 400);
    assert.match(refused.body.error, /not stored/i);

    const saved = await s.client.request(`/api/hosts/${id}/desktop`, {
      method: 'PUT',
      body: { protocol: 'vnc', port: 15901, username: 'vncuser' },
    });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.host.desktop, { protocol: 'vnc', port: 15901, username: 'vncuser' });
    assert.equal(saved.body.host.desktopPort, 15901);
    assert.ok(!JSON.stringify(saved.body).includes(SECRET));

    const listed = await s.client.request('/api/hosts');
    const view = listed.body.hosts.find((h) => h.id === id);
    assert.deepEqual(view.desktop, { protocol: 'vnc', port: 15901, username: 'vncuser' });
    assert.equal(view.desktopPort, 15901);
    assert.ok(!('password' in view.desktop));

    const rdp = await s.client.request(`/api/hosts/${id}/desktop`, {
      method: 'PUT',
      body: { protocol: 'rdp', port: 13389, username: 'alice', domain: 'CORP' },
    });
    assert.equal(rdp.status, 200);
    assert.equal(rdp.body.host.desktop.protocol, 'rdp');
    assert.equal(rdp.body.host.desktop.port, 13389);
    assert.equal(rdp.body.host.desktop.username, 'alice');
    assert.equal(rdp.body.host.desktop.domain, 'CORP');
    assert.equal(rdp.body.host.desktopPort, 13389);
    assert.ok(!('password' in rdp.body.host.desktop));

    const disk = JSON.parse(await readFile(`${s.t.dataDir}/remotehub.json`, 'utf8'));
    assert.ok(!JSON.stringify(disk).includes(SECRET));
    assert.equal(disk.hosts[0].desktop.password, undefined);

    const cleared = await s.client.request(`/api/hosts/${id}/desktop`, { method: 'DELETE' });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.host.desktop, null);
    assert.equal(cleared.body.host.desktopPort, 13389, 'the entered desktop port stays for Check desktop options');

    const omitted = await s.client.request(`/api/hosts/${id}`, {
      method: 'PUT',
      body: { name: 'box', address: '127.0.0.1', port: 22, username: 'me' },
    });
    assert.equal(omitted.body.host.desktopPort, 13389, 'a host edit that omits desktopPort leaves it');

    const emptied = await s.client.request(`/api/hosts/${id}`, {
      method: 'PUT',
      body: { name: 'box', address: '127.0.0.1', port: 22, username: 'me', desktopPort: '' },
    });
    assert.equal(emptied.body.host.desktopPort, null);
  } finally { await s.stop(); }
});

test('SAA-350: discovery uses the entered desktop port and never dials 127.0.0.1:5900', async () => {
  const probed = [];
  const desktopPort = await closedPort();
  const s = await ownerApp({
    discoveryDefaultPorts: { rdp: 3389, vnc: 5900 },
    discoveryProbes: {
      rdp: async ({ host, port }) => {
        probed.push({ proto: 'rdp', host, port });
        return { available: false, port, reason: 'test: rdp' };
      },
      vnc: async ({ host, port }) => {
        probed.push({ proto: 'vnc', host, port });
        return { available: port === desktopPort, port };
      },
    },
  });
  try {
    const host = (await s.client.request('/api/hosts', {
      method: 'POST',
      body: { name: 'lab', address: '127.0.0.1', port: 22, username: 'me', desktopPort },
    })).body.host;
    const res = await s.client.request(`/api/hosts/${host.id}/desktop/discover`, { method: 'POST' });
    assert.equal(res.status, 200);
    assert.equal(res.body.discovery.vnc.available, true);
    assert.equal(res.body.discovery.vnc.port, desktopPort);
    assert.ok(probed.every((p) => p.port !== 5900 && p.port !== 3389), JSON.stringify(probed));
    assert.ok(probed.some((p) => p.proto === 'vnc' && p.port === desktopPort && p.host === '127.0.0.1'));
    assert.ok(res.body.discovery.vnc.tried.every((x) => x.port !== 5900));
    assert.equal(res.body.host.desktopBackends.find((b) => b.backend === 'vnc').unconfirmed, false);
  } finally { await s.stop(); }
});

test('SAA-350: a real VNC probe uses the host desktop port, not 5900', async () => {
  const vnc = await startFakeVncServer({ types: [2] });
  const s = await ownerApp();
  try {
    const host = (await s.client.request('/api/hosts', {
      method: 'POST',
      body: { name: 'vnc-box', address: '127.0.0.1', port: 22, username: 'me', desktopPort: vnc.port },
    })).body.host;
    const res = await s.client.request(`/api/hosts/${host.id}/desktop/discover`, { method: 'POST' });
    assert.equal(res.status, 200);
    assert.equal(res.body.discovery.vnc.available, true);
    assert.equal(res.body.discovery.vnc.port, vnc.port);
    assert.ok(res.body.discovery.vnc.tried.every((x) => x.port !== 5900));
    assert.ok(res.body.discovery.rdp.tried.every((x) => x.port !== 3389 && x.port !== 5900));
  } finally { await s.stop(); await vnc.stop(); }
});
