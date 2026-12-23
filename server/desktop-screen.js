// RemoteHub stream: the computer's own screen, sent by its RemoteHub agent as H.264 (SAA-311).
//
// Wire contract: docs/native-stream.md. One ScreenHub per server. A Desktop tab opens
// /ws/desktop-screen?hostId=...; the hub asks that host's agent to start capture (`screen.start`)
// when the tab is attached and the agent is ready, and to stop when the tab leaves. Each
// encoded access unit goes to the tab as one binary frame: 1 flags byte (bit 0 = key frame)
// then the Annex-B bytes. Status goes to the tab as JSON text:
//   {type:'format', width, height, codec}   frames follow in this format
//   {type:'waiting', reason}                no agent connected for this computer (yet), or
//                                           reason 'consent': the start is waiting for the person
//                                           at the computer to answer the portal dialog
//   {type:'unavailable', reason}            the agent can't stream its screen; reason says why
//   {type:'ended', reason}                  the capture stopped
// Input flows the other way: {type:'input', events:[...]} is validated strictly here and
// forwarded to the agent as `screen.input`. Nothing else the tab sends is forwarded.
//
// Only an agent that is authenticated (registry.onAuthenticated) gets requests; agents drop
// requests that arrive before `authenticated`. Capture needs both the `screen.capture`
// operation in the agent's hello and a live `desktop.nativeStream: true` report.
//
// A start is asked once per viewer and never repeated by this hub while it waits: the person at
// the computer may take up to two minutes (the agent's consent wait), and a second start would
// replace the first and show another dialog. A refusal, or no answer by START_TIMEOUT_MS, is shown
// and not retried; the tab asks again only when the viewer reconnects. Leaving while waiting sends
// `screen.stop`, which cancels the agent's wait.

export const SCREEN_CLOSE = Object.freeze({ ORIGIN: 4403, AUTH: 4401, UNKNOWN_HOST: 4404, NOT_SET_UP: 4405 });
export const SCREEN_OP = 'screen.capture';
// The agent answers screen.start within its 120 s consent wait (plus a few seconds for the rest
// of the start). Past this, the agent is treated as hung.
export const START_TIMEOUT_MS = 135_000;
const STOP_TIMEOUT_MS = 5000;
export const SCREEN_LIMITS = Object.freeze({
  maxInputBytes: 16 * 1024, // one input message, as text
  maxEvents: 64, // per input message and per screen.input request (the contract's cap)
  inputPerSecond: 100, // input messages per tab per second; more are dropped
  maxFrameBase64: 1_000_000, // an agent frame must fit the server's 1 MiB WebSocket limit with its envelope
  slowBufferBytes: 512 * 1024, // a tab with more than this queued skips to the next key frame
  maxWheelNotches: 100,
});
const KEY_CODE = /^[A-Za-z][A-Za-z0-9]{0,31}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const CODEC = /^avc1\.[0-9A-Fa-f]{6}$/;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (object, keys) => {
  const actual = Object.keys(object);
  return actual.length === keys.length && keys.every((key) => actual.includes(key));
};
const isUnit = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
const isNotches = (value) => Number.isInteger(value) && Math.abs(value) <= SCREEN_LIMITS.maxWheelNotches;

/** One input event, normalised to exactly the fields the contract names, or null. */
function parseEvent(event) {
  if (!isObject(event)) return null;
  switch (event.k) {
    case 'move':
      return exactKeys(event, ['k', 'x', 'y']) && isUnit(event.x) && isUnit(event.y) ? { k: 'move', x: event.x, y: event.y } : null;
    case 'button':
      return exactKeys(event, ['k', 'button', 'down']) && [0, 1, 2].includes(event.button) && typeof event.down === 'boolean'
        ? { k: 'button', button: event.button, down: event.down } : null;
    case 'wheel':
      return exactKeys(event, ['k', 'dx', 'dy']) && isNotches(event.dx) && isNotches(event.dy) ? { k: 'wheel', dx: event.dx, dy: event.dy } : null;
    case 'key':
      return exactKeys(event, ['k', 'code', 'down']) && typeof event.code === 'string' && KEY_CODE.test(event.code) && typeof event.down === 'boolean'
        ? { k: 'key', code: event.code, down: event.down } : null;
    case 'releaseAll':
      return exactKeys(event, ['k']) ? { k: 'releaseAll' } : null;
    default:
      return null;
  }
}

/** All of `events` valid (1 to 64 of them), or null: one bad event refuses the whole message. */
export function parseScreenEvents(events) {
  if (!Array.isArray(events) || events.length < 1 || events.length > SCREEN_LIMITS.maxEvents) return null;
  const out = [];
  for (const event of events) {
    const parsed = parseEvent(event);
    if (!parsed) return null;
    out.push(parsed);
  }
  return out;
}

const send = (ws, message) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message)); };

// Plain words for why the agent couldn't stream; the agent's own text is kept short.
function describeFailure(detail) {
  const text = String(detail ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200);
  if (/no (graphical|display|x11|wayland)|no display/i.test(text)) return 'There’s no screen to stream on this computer: no graphical session is running for its signed-in user.';
  if (/encoder|h\.?264/i.test(text)) return 'This computer’s RemoteHub agent can’t encode its screen (the H.264 encoder is missing).';
  if (/not available on this platform/i.test(text)) return 'Screen streaming isn’t available on this computer’s system yet.';
  return text ? `The computer’s screen can’t be streamed: ${text}` : 'The computer’s screen can’t be streamed right now.';
}

function describeEnd(detail) {
  const text = String(detail ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200);
  return text ? `The computer’s screen stopped streaming: ${text}` : 'The computer’s screen stopped streaming.';
}

export class ScreenHub {
  constructor({ registry, hostStatus, log = () => {}, startTimeoutMs = START_TIMEOUT_MS, slowBufferBytes = SCREEN_LIMITS.slowBufferBytes }) {
    Object.assign(this, { registry, hostStatus, log, startTimeoutMs, slowBufferBytes });
    this.hosts = new Map(); // hostId -> { listeners: Map<ws, {needKey}>, state, agent, format, reason }
    // A new connection resets the capture state; it is asked to start only once authenticated.
    registry.observe?.((hostId, connected) => (connected ? this.agentConnected(hostId) : this.agentGone(hostId)));
    registry.onAuthenticated?.((hostId) => this.sync(hostId));
  }

  entry(hostId) {
    let entry = this.hosts.get(hostId);
    if (!entry) {
      entry = { hostId, listeners: new Map(), state: 'idle', agent: null, format: null, reason: '' };
      this.hosts.set(hostId, entry);
    }
    return entry;
  }

  agentConnected(hostId) {
    const entry = this.hosts.get(hostId);
    if (!entry) return;
    Object.assign(entry, { state: 'idle', agent: null, format: null, reason: '' });
  }

  agentGone(hostId) {
    const entry = this.hosts.get(hostId);
    if (!entry) return;
    Object.assign(entry, { state: 'idle', agent: null, format: null, reason: '' });
    this.broadcast(entry, { type: 'waiting', reason: 'no-agent' });
  }

  /** A Desktop tab watching `hostId`. One viewer per computer: an older tab is told and dropped. */
  attach(ws, hostId) {
    const entry = this.entry(hostId);
    for (const old of [...entry.listeners.keys()]) this.takeOver(entry, old);
    entry.listeners.set(ws, { needKey: true });
    const budget = { at: 0, count: 0 };
    ws.on('message', (raw, isBinary) => this.onMessage(entry, ws, raw, isBinary, budget));
    ws.on('close', () => this.leave(entry, ws));
    ws.on('error', () => {});
    if (entry.state === 'streaming') send(ws, { type: 'format', ...entry.format });
    else if (entry.state === 'starting') send(ws, { type: 'waiting', reason: 'consent' });
    else if (entry.state === 'unavailable') send(ws, { type: 'unavailable', reason: entry.reason });
    else if (entry.state === 'ended') send(ws, { type: 'ended', reason: entry.reason });
    this.sync(hostId);
  }

  takeOver(entry, old) {
    this.releaseInput(entry);
    entry.listeners.delete(old);
    send(old, { type: 'ended', reason: 'Another tab took over this computer’s screen.' });
    try { old.close(1000, 'taken over'); } catch { /* already closing */ }
  }

  leave(entry, ws) {
    if (!entry.listeners.delete(ws)) return;
    this.releaseInput(entry); // a viewer that leaves must not leave keys or buttons held on the computer
    this.sync(entry.hostId);
  }

  /** Start or stop capture so it runs exactly while someone watches and the agent can stream. */
  sync(hostId) {
    const entry = this.hosts.get(hostId);
    if (!entry) return;
    const agent = this.registry.get(hostId);
    const connected = Boolean(agent && agent.authenticated && agent.ws.readyState === agent.ws.OPEN);
    if (!entry.listeners.size) {
      // Also while starting: the stop cancels the agent's consent wait, so its dialog goes away.
      if ((entry.state === 'starting' || entry.state === 'streaming') && connected && entry.agent === agent) {
        agent.request('screen.stop', {}, STOP_TIMEOUT_MS).catch(() => {});
      }
      this.hosts.delete(hostId);
      return;
    }
    if (entry.state !== 'idle') return;
    if (!connected) return this.broadcast(entry, { type: 'waiting', reason: 'no-agent' });
    if (!agent.hello?.operations?.includes(SCREEN_OP)) {
      return this.unavailable(entry, 'The RemoteHub agent on this computer is too old to stream its screen. Update it to the latest version.');
    }
    if (!this.reportsNativeStream(hostId)) {
      return this.unavailable(entry, 'The RemoteHub agent on this computer can’t stream its screen right now.');
    }
    entry.state = 'starting';
    entry.agent = agent; // replies from any other (older) connection are ignored
    // One request per viewer: nothing here asks again. A refusal, or no answer in time, is shown.
    this.broadcast(entry, { type: 'waiting', reason: 'consent' });
    agent.request('screen.start', { maxWidth: 1920, maxFps: 30 }, this.startTimeoutMs).then((reply) => {
      if (this.hosts.get(hostId) !== entry || entry.agent !== agent || entry.state !== 'starting') return;
      const result = reply?.result;
      if (reply?.ok && this.validFormat(result)) {
        entry.state = 'streaming';
        entry.format = { width: result.width, height: result.height, codec: result.codec };
        for (const listener of entry.listeners.values()) listener.needKey = true; // the first frame must be a key frame
        this.log(`desktop screen started host=${hostId}`);
        this.broadcast(entry, { type: 'format', ...entry.format });
      } else {
        this.unavailable(entry, reply?.ok ? 'The computer’s screen can’t be streamed: the agent reported an unusable picture format.' : describeFailure(reply?.error?.message));
      }
    }, (error) => {
      if (this.hosts.get(hostId) !== entry || entry.agent !== agent || entry.state !== 'starting') return;
      if (this.registry.get(hostId) !== agent) return; // the agent went away; agentGone/agentConnected take it from here
      if (/timed out/i.test(String(error?.message))) {
        // Hung, or the person never answered. Stop the agent's wait so no dialog is left behind.
        agent.request('screen.stop', {}, STOP_TIMEOUT_MS).catch(() => {});
        this.unavailable(entry, 'The RemoteHub agent on this computer didn’t answer in time. Reconnect to try again.');
        return;
      }
      this.unavailable(entry, describeFailure(error?.message));
    });
  }

  reportsNativeStream(hostId) {
    return (this.hostStatus?.reports(hostId) ?? []).some((report) => report.source === 'registered' && report.capabilities?.desktop?.nativeStream === true);
  }

  validFormat(result) {
    return isObject(result)
      && Number.isInteger(result.width) && result.width >= 1 && result.width <= 8192
      && Number.isInteger(result.height) && result.height >= 1 && result.height <= 8192
      && typeof result.codec === 'string' && CODEC.test(result.codec);
  }

  /** An unsolicited agent message (`screenFrame` or `screenEnd`). Returns true if it was for this hub. */
  agentEvent(hostId, message) {
    if (message?.event !== 'screenFrame' && message?.event !== 'screenEnd') return false;
    const entry = this.hosts.get(hostId);
    if (message.event === 'screenEnd') {
      if (entry && (entry.state === 'streaming' || entry.state === 'starting')) {
        this.log(`desktop screen ended host=${hostId}`);
        this.ended(entry, describeEnd(message.reason));
      }
      return true;
    }
    if (!entry || entry.state !== 'streaming') return true;
    if (typeof message.data !== 'string' || message.data.length === 0 || message.data.length > SCREEN_LIMITS.maxFrameBase64 || !BASE64.test(message.data)) return true;
    const key = message.key === true;
    const unit = Buffer.from(message.data, 'base64');
    if (!unit.length) return true;
    const frame = Buffer.concat([Buffer.of(key ? 1 : 0), unit]);
    for (const [ws, listener] of entry.listeners) {
      if (ws.readyState !== ws.OPEN) continue;
      // A tab that can't keep up skips frames up to the next key frame, rather than queueing without bound.
      if (ws.bufferedAmount > this.slowBufferBytes) { listener.needKey = true; continue; }
      if (listener.needKey && !key) continue;
      if (key) listener.needKey = false;
      ws.send(frame, { binary: true });
    }
    return true;
  }

  onMessage(entry, ws, raw, isBinary, budget) {
    // Rate first, so a flood of invalid messages costs no more than a flood of valid ones.
    const now = Date.now();
    if (now - budget.at >= 1000) { budget.at = now; budget.count = 0; }
    if (++budget.count > SCREEN_LIMITS.inputPerSecond) return;
    if (isBinary) return;
    const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    if (bytes.length > SCREEN_LIMITS.maxInputBytes) return;
    let message;
    try { message = JSON.parse(bytes.toString('utf8')); } catch { return; }
    if (!isObject(message) || message.type !== 'input') return;
    const events = parseScreenEvents(message.events);
    if (!events) return;
    if (!entry.listeners.has(ws) || entry.state !== 'streaming') return; // no capture running: nothing to send to
    const agent = entry.agent;
    if (!agent || this.registry.get(entry.hostId) !== agent) return;
    agent.request('screen.input', { events }, 5000).catch(() => {});
  }

  releaseInput(entry) {
    if (entry.state !== 'streaming' || !entry.agent || this.registry.get(entry.hostId) !== entry.agent) return;
    entry.agent.request('screen.input', { events: [{ k: 'releaseAll' }] }, 5000).catch(() => {});
  }

  unavailable(entry, reason) {
    entry.state = 'unavailable';
    entry.reason = reason;
    entry.agent = null;
    this.log(`desktop screen unavailable host=${entry.hostId}`);
    this.broadcast(entry, { type: 'unavailable', reason });
  }

  ended(entry, reason) {
    entry.state = 'ended';
    entry.reason = reason;
    entry.agent = null;
    for (const listener of entry.listeners.values()) listener.needKey = true;
    this.broadcast(entry, { type: 'ended', reason });
  }

  broadcast(entry, message) {
    for (const ws of entry.listeners.keys()) send(ws, message);
  }
}
