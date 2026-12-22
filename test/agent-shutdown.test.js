import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import { httpClient, startTestApp } from './helpers/app-harness.js';

/**
 * SAA-331: shutting the server down while an agent is connected.
 *
 * A peer that does not finish the WebSocket close handshake (it ignores the server's
 * close frame and keeps its TCP socket open) used to hold server.close() until the
 * process gave up after 3 s. Shutdown must not wait on such a peer.
 */

const OWNER_PASSWORD = 'owner-password-123';

// A client-masked WebSocket text frame (RFC 6455 section 5.2), with a 16-bit length for payloads over 125 bytes.
function maskedText(text) {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length > 65535) throw new Error('test frame too large');
  const mask = crypto.randomBytes(4);
  const header = payload.length <= 125
    ? Buffer.from([0x81, 0x80 | payload.length])
    : Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
  const masked = Buffer.from(payload.map((byte, index) => byte ^ mask[index % 4]));
  return Buffer.concat([header, mask, masked]);
}

// Handshakes and registers as an agent, then never answers a close frame and never
// closes its socket: the shape of a peer that stalls the close handshake.
function stallingAgent(port, hello) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let pending = Buffer.alloc(0);
    let upgraded = false;
    let authenticated = null;
    const authenticatedSeen = new Promise((done) => { authenticated = done; });
    socket.once('error', reject);
    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      if (!upgraded) {
        const end = pending.indexOf('\r\n\r\n');
        if (end < 0) return;
        upgraded = true;
        pending = pending.subarray(end + 4);
        socket.write(maskedText(JSON.stringify(hello)));
      }
      if (pending.toString('utf8').includes('"authenticated"')) authenticated();
    });
    socket.once('connect', () => {
      const key = crypto.randomBytes(16).toString('base64');
      socket.write(`GET /ws/agent HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    });
    const handshakeTimer = setTimeout(() => reject(new Error('agent was not authenticated in 5 s')), 5000);
    authenticatedSeen.then(() => { clearTimeout(handshakeTimer); resolve({ socket, authenticatedSeen }); });
  });
}

test('SAA-331: server shutdown with a stalled agent socket finishes without waiting for the peer', async () => {
  const env = await startTestApp({}, { log: () => {} });
  let stalled = null;
  try {
    const client = httpClient(env.base, env.origin);
    const setup = await client.request('/api/auth/setup', { method: 'POST', body: { setupCode: env.app.setupCode, password: OWNER_PASSWORD } });
    assert.equal(setup.status, 200);
    const created = await client.request('/api/hosts', { method: 'POST', body: { name: 'Shutdown box', address: '127.0.0.1', port: 22, username: 'tester' } });
    assert.equal(created.status, 201);
    const hostId = created.body.host.id;
    const issued = await client.request(`/api/hosts/${hostId}/agent`, { method: 'POST' });
    assert.equal(issued.status, 201);

    const port = env.app.server.address().port;
    stalled = await stallingAgent(port, {
      event: 'hello', protocol: 1, name: 'remotehub-agent', version: '0.1.0', mode: 'persistent', hostId, token: issued.body.token,
    });
    assert.equal(env.app.registry.isConnected(hostId), true, 'the stalled agent is registered');

    const startedAt = Date.now();
    env.app.closeTerminals();
    env.app.closeFiles();
    env.app.closeDesktops();
    env.app.closeAgents();
    const closed = new Promise((resolve) => env.app.server.close(resolve));
    const timeout = new Promise((resolve) => setTimeout(() => resolve('timed out'), 5000));
    const outcome = await Promise.race([closed.then(() => 'closed'), timeout]);
    const elapsed = Date.now() - startedAt;

    assert.equal(outcome, 'closed', 'server.close() must not wait for an agent that never answers the close frame');
    assert.ok(elapsed < 1500, `shutdown took ${elapsed} ms; it should not wait for the peer`);
    assert.equal(env.app.registry.isConnected(hostId), false);
  } finally {
    stalled?.socket.destroy();
    await env.stop();
  }
});
