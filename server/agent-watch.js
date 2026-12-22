// Live directory watching through the RemoteHub agent (SAA-298).
//
// SFTP stays the source of truth for every listing and file operation. The agent
// is only a notifier: when a host runs the persistent agent, the Files bridge
// opens a channel to it over the *same* authenticated SSH connection (direct-tcpip
// to the agent's loopback port), speaks the SAA-295 control protocol, and turns
// the agent's `filesystemEvent`s for the visible directory into `fs-event`
// messages for the browser. The browser answers any event by quietly re-listing
// the directory over SFTP, so events are idempotent and never add rows on their
// own.
//
// Anything that goes wrong (no agent, old agent without `files.watch`, a path
// outside the agent root, the agent disconnecting) degrades to the existing
// polling path: the browser is told `watch-status: off` and keeps polling.

import { posix } from 'node:path';

export const AGENT_PROTOCOL_VERSION = 1;
// Default loopback port of the persistent agent (`remotehub-agent --listen`).
export const DEFAULT_AGENT_PORT = 8377;
// The agent must greet within this window or the bridge gives up and polls.
export const AGENT_HELLO_TIMEOUT_MS = 5_000;
// A failed agent connection is not retried more often than this.
export const AGENT_RETRY_MS = 30_000;
// Bound one agent frame so a broken peer cannot grow the buffer forever.
const MAX_FRAME_BYTES = 64 * 1024;
// Where the agent writes its per-start loopback token, relative to the SSH
// user's home (the SFTP session's starting directory).
export const AGENT_TOKEN_PATH = '.remotehub/agent-local-token';
// The agent writes 32 random bytes as hex; refuse anything that is not hex of at least that length.
const TOKEN_PATTERN = /^[0-9a-f]{64,256}$/i;
const MAX_TOKEN_FILE_BYTES = 512;

/** Parse the agent token file's contents; returns null if it is not a valid token. */
export function parseAgentToken(contents) {
  const token = String(contents ?? '').trim();
  return TOKEN_PATTERN.test(token) ? token : null;
}

/** Turn one agent `filesystemEvent` for the watched `path` into the browser's `fs-event`, or null. */
function browserEvent(frame, path) {
  if (!['create', 'delete', 'modify', 'rename'].includes(frame.change)) return null;
  const message = { t: 'fs-event', path, change: frame.change };
  if (typeof frame.path === 'string') message.name = posix.basename(frame.path.replaceAll('\\', '/'));
  if (typeof frame.from === 'string') message.from = posix.basename(frame.from.replaceAll('\\', '/'));
  return message;
}

/**
 * Read the agent's loopback token over an open SFTP session. The token is
 * handed to `done` only; it is never logged or sent to the browser.
 * @param {object} sftp ssh2 SFTP wrapper
 * @param {(err: Error|null, token?: string) => void} done
 */
export function readAgentToken(sftp, done, path = AGENT_TOKEN_PATH) {
  let finished = false;
  const finish = (err, token) => {
    if (finished) return;
    finished = true;
    done(err, token);
  };
  sftp.open(path, 'r', (openErr, handle) => {
    if (openErr) return finish(new Error('agent token file not readable'));
    const chunks = [];
    let total = 0;
    const closeWith = (err, token) => sftp.close(handle, () => finish(err, token));
    const step = () => {
      const buf = Buffer.alloc(MAX_TOKEN_FILE_BYTES - total);
      if (buf.length === 0) return closeWith(new Error('agent token file too large'));
      sftp.read(handle, buf, 0, buf.length, total, (readErr, bytesRead) => {
        if (readErr) return closeWith(new Error('agent token file not readable'));
        if (!bytesRead) {
          const token = parseAgentToken(Buffer.concat(chunks).toString('utf8'));
          return token ? closeWith(null, token) : closeWith(new Error('agent token file is malformed'));
        }
        chunks.push(buf.subarray(0, bytesRead));
        total += bytesRead;
        step();
      });
    };
    step();
  });
}

/**
 * @param {object} options
 * @param {(cb: (err: Error|null, stream?: import('node:stream').Duplex) => void) => void} options.open
 *   Opens a byte stream to the agent (in production: ssh2 forwardOut).
 * @param {(cb: (err: Error|null, token?: string) => void) => void} [options.readToken]
 *   Reads the agent's loopback token (in production: over SFTP). Re-read on every
 *   connect, because the agent writes a new token each time it starts.
 * @param {(message: object) => void} options.send  Sends a message to the browser.
 * @param {(line: string) => void} [options.log]
 * @param {() => number} [options.now]
 * @param {'agent'|'helper'} [options.source] Which component serves the watch
 *   (persistent agent or SAA-299 temporary helper); reported in every
 *   `watch-status` so the browser can show which one is live.
 * @param {(agentUp: boolean) => void} [options.onSettled] Called once, with the
 *   outcome of the first connection attempt (SAA-336): true when the agent said
 *   hello, false when it could not be reached.
 */
export function createAgentWatch({ open, readToken = (done) => done(null, null), send, log = () => {}, now = Date.now, source = 'agent', onAgent = () => {}, onAgentLost = () => {}, onSettled = () => {} }) {
  let stream = null;
  let state = 'idle'; // idle | connecting | handshake | ready | failed | closed
  let lastFailure = 0;
  let buffer = '';
  let nextId = 1;
  let helloTimer = null;
  let token = null; // this connection's agent token; never logged
  const requests = new Map(); // agent request id -> { op, path }
  let desired = null; // directory the browser wants watched
  let current = null; // { watchId, path } confirmed by the agent

  let greeting = null; // the agent's hello frame, kept until the handshake completes
  let announced = false; // onAgent fired and onAgentLost not yet
  let settled = false; // onSettled already fired
  const settle = (agentUp) => {
    if (settled) return;
    settled = true;
    try { onSettled(agentUp); } catch {}
  };
  const lost = () => {
    if (!announced) return;
    announced = false;
    try { onAgentLost(); } catch {}
  };
  const status = (s, extra = {}) => send({ t: 'watch-status', s, source, ...extra });

  const request = (op, params, meta) => {
    const id = nextId++;
    requests.set(id, { op, ...meta });
    const frame = params ? { id, op, params } : { id, op };
    try {
      stream.write(`${JSON.stringify(frame)}\n`);
    } catch {
      fail('write failed');
    }
  };

  const fail = (reason) => {
    if (state === 'closed') return;
    const wasLive = Boolean(current) || state === 'ready';
    settle(false);
    clearTimeout(helloTimer);
    state = 'failed';
    lastFailure = now();
    current = null;
    requests.clear();
    buffer = '';
    const dead = stream;
    stream = null;
    token = null;
    try { dead?.destroy(); } catch {}
    lost();
    log(`agent watch unavailable: ${reason}`);
    if (desired || wasLive) status('off', { path: desired, reason });
  };

  const applyDesired = () => {
    if (state !== 'ready') return;
    if (current && current.path === desired) return;
    if (current) {
      request('unwatchDirectory', { watchId: current.watchId }, {});
      current = null;
    }
    if (desired) request('watchDirectory', { path: desired }, { path: desired });
  };

  const onFrame = (frame) => {
    if (frame.event === 'hello') {
      if (state !== 'handshake') return;
      if (frame.protocol !== AGENT_PROTOCOL_VERSION) return fail(`agent speaks protocol ${frame.protocol}`);
      if (frame.capabilities?.files?.watch !== true) return fail('agent does not support watching');
      // A temporary helper must say so; a persistent agent must not pretend to be one.
      if ((source === 'helper') !== (frame.mode === 'temporary')) return fail(`unexpected ${frame.mode} agent`);
      greeting = frame;
      const params = { protocol: AGENT_PROTOCOL_VERSION };
      if (token) params.token = token;
      request('hello', params, {});
      return;
    }
    if (frame.event === 'filesystemEvent') {
      if (!current || frame.watchId !== current.watchId) return; // stale or foreign watch
      if (frame.change === 'unavailable') {
        const path = current.path;
        current = null;
        status('unavailable', { path });
        return;
      }
      const message = browserEvent(frame, current.path);
      if (message) send(message);
      return;
    }
    const pendingRequest = requests.get(frame.id);
    if (!pendingRequest) return;
    requests.delete(frame.id);
    if (pendingRequest.op === 'hello') {
      if (frame.ok !== true) {
        return fail(frame.error?.code === 'unauthorized' ? 'agent rejected the token' : frame.error?.message || 'agent refused the handshake');
      }
      clearTimeout(helloTimer);
      state = 'ready';
      settle(true);
      log('agent watch ready');
      if (greeting) {
        announced = true;
        try { onAgent(greeting); } catch {}
      }
      applyDesired();
      return;
    }
    if (pendingRequest.op === 'watchDirectory') {
      if (pendingRequest.path !== desired) {
        // The browser navigated away while this was in flight; drop it.
        if (frame.ok === true) request('unwatchDirectory', { watchId: frame.result.watchId }, {});
        return;
      }
      if (frame.ok === true && Number.isInteger(frame.result?.watchId)) {
        current = { watchId: frame.result.watchId, path: pendingRequest.path };
        status('live', { path: pendingRequest.path });
      } else {
        status('off', { path: pendingRequest.path, reason: frame.error?.message || 'watch refused' });
      }
    }
  };

  const connect = () => {
    if (state === 'connecting' || state === 'handshake' || state === 'ready' || state === 'closed') return;
    if (state === 'failed' && now() - lastFailure < AGENT_RETRY_MS) {
      if (desired) status('off', { path: desired, reason: 'agent unavailable' });
      return;
    }
    state = 'connecting';
    readToken((tokenErr, freshToken) => {
      if (state === 'closed') return;
      if (tokenErr) return fail(tokenErr.message || 'agent token unavailable');
      token = freshToken || null;
      openChannel();
    });
  };

  const openChannel = () => {
    open((err, opened) => {
      if (state === 'closed') {
        try { opened?.destroy(); } catch {}
        return;
      }
      if (err || !opened) return fail(err?.message || 'no agent channel');
      stream = opened;
      state = 'handshake';
      helloTimer = setTimeout(() => fail('agent did not greet'), AGENT_HELLO_TIMEOUT_MS);
      helloTimer.unref?.();
      stream.on('data', (chunk) => {
        if (stream !== opened) return;
        buffer += chunk.toString('utf8');
        if (buffer.length > MAX_FRAME_BYTES && !buffer.includes('\n')) return fail('oversized agent frame');
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (!line) continue;
          let frame;
          try {
            frame = JSON.parse(line);
          } catch {
            continue;
          }
          if (frame && typeof frame === 'object') onFrame(frame);
          if (stream !== opened) return;
        }
      });
      stream.on('error', () => { if (stream === opened) fail('agent channel error'); });
      stream.on('close', () => { if (stream === opened) fail('agent disconnected'); });
    });
  };

  return {
    /** Watch `path` (absolute SFTP path), replacing any previous watch. */
    watch(path) {
      if (state === 'closed') return;
      desired = path;
      if (state === 'ready') applyDesired();
      else connect();
    },
    /** Connect and handshake without watching anything (SAA-336 presence check). */
    probe() {
      if (state === 'closed') return;
      connect();
    },
    /** Stop watching (navigation to a non-directory view, tab hidden). */
    unwatch() {
      desired = null;
      if (state === 'ready' && current) {
        request('unwatchDirectory', { watchId: current.watchId }, {});
      }
      current = null;
    },
    /** Tear down the agent channel; the agent drops all watches on disconnect. */
    close() {
      if (state === 'closed') return;
      clearTimeout(helloTimer);
      state = 'closed';
      lost();
      desired = null;
      current = null;
      try { stream?.end(); } catch {}
      try { stream?.destroy(); } catch {}
      stream = null;
      token = null;
    },
    get state() {
      return state;
    },
    get watching() {
      return current ? { ...current } : null;
    },
  };
}

// SAA-333: live updates through an outbound-registered agent. The registered WebSocket is
// already authenticated, so the watch rides on it: the watch request is an ordinary agent
// request, and the agent's filesystemEvents come back on the same socket (agent-registry.js
// `subscribe`). Agents that do not report files.watch never get a request.
export const REGISTRY_WATCH_TIMEOUT_MS = 10_000;

/**
 * @param {object} options
 * @param {object} options.registry the AgentRegistry (agent-registry.js)
 * @param {string} options.hostId the host whose registered agent serves the watch
 * @param {(message: object) => void} options.send sends a message to the browser
 */
export function createRegistryWatch({ registry, hostId, send, log = () => {}, source = 'agent', timeoutMs = REGISTRY_WATCH_TIMEOUT_MS }) {
  let desired = null; // absolute path the browser wants watched
  let current = null; // { record, watchId, path, unsubscribe } once the agent confirmed the watch
  let generation = 0; // bumped on every change, so a late reply is never applied

  const status = (s, extra = {}) => send({ t: 'watch-status', s, source, ...extra });
  // An agent takes requests only after `authenticated`, so a connected but unauthenticated one is not usable yet.
  const usable = (record) => Boolean(record && record.authenticated && registry.isConnected(hostId) && record.hello?.watch === true);

  const forget = () => {
    current?.unsubscribe();
    current = null;
  };

  // Stop the agent's watch on the connection that holds it, if that connection is still up.
  const releaseOn = (record, watchId) => {
    if (registry.get(hostId) === record && registry.isConnected(hostId)) {
      record.request('unwatchDirectory', { watchId }, timeoutMs).catch(() => {});
    }
  };

  const releaseCurrent = () => {
    if (!current) return;
    const { record, watchId } = current;
    forget();
    releaseOn(record, watchId);
  };

  const onEvent = (frame) => {
    if (!current || frame.watchId !== current.watchId) return; // stale or foreign watch
    if (frame.change === 'unavailable') {
      // The agent dropped the watch (the folder went away). The browser keeps polling until it navigates.
      const path = current.path;
      forget();
      status('unavailable', { path });
      return;
    }
    const message = browserEvent(frame, current.path);
    if (message) send(message);
  };

  const attach = () => {
    if (!desired) return;
    const record = registry.get(hostId);
    if (!usable(record)) return; // a connect re-attaches
    if (current && current.record === record && current.path === desired) return;
    releaseCurrent();
    const path = desired;
    const gen = ++generation;
    record.request('watchDirectory', { path }, timeoutMs).then((reply) => {
      const watchId = reply.ok === true ? reply.result?.watchId : undefined;
      if (gen !== generation) {
        // The browser moved on or the watch was dropped while this was in flight.
        if (Number.isInteger(watchId)) releaseOn(record, watchId);
        return;
      }
      if (Number.isInteger(watchId)) {
        const unsubscribe = record.subscribe(onEvent);
        current = { record, watchId, path, unsubscribe };
        log('agent watch ready (registered agent)');
        status('live', { path });
      } else {
        status('off', { path, reason: reply.error?.message || 'watch refused' });
      }
    }, (error) => {
      if (gen === generation) status('off', { path, reason: error?.message || 'agent did not answer' });
    });
  };

  const onRegistry = (id, connected) => {
    if (id !== hostId || connected) return; // a connect is attached on `authenticated`, not here
    // The agent dropped every watch with its connection; in-flight replies are now stale.
    generation += 1;
    forget();
    if (desired) status('off', { path: desired, reason: 'agent disconnected' });
  };
  const unobserve = registry.observe(onRegistry);
  // The agent is sent requests only once it has been sent `authenticated`.
  const unobserveAuth = registry.onAuthenticated((id) => {
    if (id === hostId) attach();
  });

  return {
    /** True while the host's registered agent is connected and can watch. */
    available() {
      return usable(registry.get(hostId));
    },
    /** True while the registered agent confirmed the watch and has not stopped it. */
    get live() {
      return current !== null;
    },
    /**
     * Watch `path` (absolute SFTP path) through the registered agent, replacing any previous
     * watch. Returns false, and says nothing, when no capable agent is connected: the path is
     * remembered and the watch starts as soon as one connects.
     */
    watch(path) {
      desired = path;
      if (!usable(registry.get(hostId))) return false;
      attach();
      return true;
    },
    /** Stop watching (navigation away, tab hidden). */
    unwatch() {
      desired = null;
      generation += 1;
      releaseCurrent();
    },
    /** Release the watch and stop listening for the agent (the Files session ended). */
    close() {
      unobserve();
      unobserveAuth();
      desired = null;
      generation += 1;
      releaseCurrent();
    },
  };
}
