// RemoteHub stream (SAA-311): the computer's own screen, sent by its RemoteHub agent as H.264
// over /ws/desktop-screen and decoded in this browser with WebCodecs onto a canvas.
// Wire contract: docs/native-stream.md (the server side is server/desktop-screen.js).
//
// Input goes the other way while the picture has focus: keys, pointer and wheel become the
// contract's events, batched (at most 64 per message) and sent at most every 16 ms. Anything
// held (keys, buttons) is released on blur, on close and when the view's socket drops.

export const STREAM_CLOSE_UNAVAILABLE = Object.freeze({ ORIGIN: 4403, AUTH: 4401, UNKNOWN_HOST: 4404, NOT_SET_UP: 4405 });
export const STREAM_MESSAGES = Object.freeze({
  insecure: 'RemoteHub stream needs a secure connection. Open RemoteHub over HTTPS, or from localhost, to see this computer’s screen.',
  noDecoder: 'This browser can’t show the computer’s screen. Try a recent version of Chrome or Edge.',
  codec: 'This browser can’t decode the computer’s screen (H.264). Try a recent version of Chrome or Edge.',
  waiting: 'Waiting for the RemoteHub agent on this computer to connect…',
  consent: 'Asking the person at this computer to allow screen sharing. A dialog is waiting on that computer: someone there needs to click Allow. This can take up to two minutes.',
  dropped: 'The connection to the computer’s screen ended. Click Reconnect to try again.',
  decode: 'The computer’s screen couldn’t be decoded. Click Reconnect to try again.',
  origin: 'RemoteHub didn’t accept this page’s address. Open RemoteHub from its usual address, or ask whoever set it up to add this address.',
  login: 'Your RemoteHub session expired. Log in again to reconnect.',
  gone: 'That computer no longer exists in RemoteHub.',
  notSetUp: 'Set up the RemoteHub agent on this computer first.',
  agentRefused: 'The computer’s screen can’t be streamed right now.',
  taken: 'Another tab took over this computer’s screen.',
});

export const MAX_EVENTS_PER_MESSAGE = 64;
export const INPUT_FLUSH_MS = 16;
const MAX_DECODE_QUEUE = 4; // beyond this the browser skips to the next key frame instead of falling behind
const MAX_PENDING_CHUNKS = 120; // before the decoder is configured
const SOCKET_OPEN = 1;
const KEY_CODE = /^[A-Za-z][A-Za-z0-9]{0,31}$/;
const WHEEL_LIMIT = 100;

/** Plain-words message for a socket close the server chose, or null for one it did not. */
export function closeStatus(code, reason = '') {
  if (code === 4403) return { state: 'unavailable', reason: 'origin', message: STREAM_MESSAGES.origin };
  if (code === 4401) return { state: 'unavailable', reason: 'login', message: STREAM_MESSAGES.login };
  if (code === 4404) return { state: 'unavailable', reason: 'gone', message: STREAM_MESSAGES.gone };
  if (code === 4405) return { state: 'unavailable', reason: 'not-set-up', message: plainText(reason) || STREAM_MESSAGES.notSetUp };
  return null;
}

export function streamUrl(hostId, location = globalThis.location) {
  if (!location?.host) throw new Error('RemoteHub stream needs a page location');
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${location.host}/ws/desktop-screen?${new URLSearchParams({ hostId })}`;
}

/** The contract's button number for a DOM pointer event (0 left, 1 middle, 2 right), or null. */
export function buttonOf(event) {
  return [0, 1, 2].includes(event?.button) ? event.button : null;
}

/** DOM `KeyboardEvent.code` when it is a plain key code, else null. */
export function keyCodeOf(event) {
  return typeof event?.code === 'string' && KEY_CODE.test(event.code) ? event.code : null;
}

/** Wheel delta to whole notches (positive = right or down), clamped to the contract's limit. */
export function wheelNotches(delta, deltaMode = 0) {
  if (!Number.isFinite(delta) || delta === 0) return 0;
  const notches = deltaMode === 0 ? Math.trunc(delta / 100) || Math.sign(delta) : Math.trunc(delta) || Math.sign(delta);
  return Math.max(-WHEEL_LIMIT, Math.min(WHEEL_LIMIT, notches));
}

/** A pointer position as fractions of the picture (0..1 each), from the canvas box, or null. */
export function fractionOf(clientX, clientY, rect) {
  if (!rect || !(rect.width > 0) || !(rect.height > 0)) return null;
  const clamp = (value) => Math.max(0, Math.min(1, value));
  return { x: clamp((clientX - rect.left) / rect.width), y: clamp((clientY - rect.top) / rect.height) };
}

function plainText(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200);
}

/**
 * One RemoteHub stream in a canvas. `onStatus({state, reason, message})` reports what the tab
 * should show: state is connecting, waiting, loading, ready, unavailable or disconnected.
 * Everything browser-facing is injectable so the logic can run under node:test.
 */
export class NativeStreamView {
  constructor({
    hostId,
    label = 'Remote desktop',
    onStatus = () => {},
    location = globalThis.location,
    WebSocketImpl = globalThis.WebSocket,
    VideoDecoderImpl = globalThis.VideoDecoder,
    EncodedVideoChunkImpl = globalThis.EncodedVideoChunk,
    isSecure = globalThis.isSecureContext === true,
    createCanvas = () => globalThis.document.createElement('canvas'),
    flushMs = INPUT_FLUSH_MS,
  }) {
    Object.assign(this, { hostId, onStatus, location, WebSocketImpl, VideoDecoderImpl, EncodedVideoChunkImpl, isSecure, flushMs });
    this.element = createCanvas();
    this.element.classList?.add('desktop-stream-canvas');
    this.element.tabIndex = 0;
    this.element.setAttribute?.('aria-label', label);
    this.context = null;
    this.socket = null;
    this.decoder = null;
    this.configured = false;
    this.needKey = true;
    this.pending = [];
    this.painted = false;
    this.started = false;
    this.closed = false;
    this.closing = false;
    this.generation = 0;
    this.timestamp = 0;
    this.events = [];
    this.flushTimer = null;
    this.held = { keys: new Set(), buttons: new Set() };
    this.listeners = [];
  }

  /** True while frames can be shown and input can be sent. */
  get live() { return Boolean(this.socket && this.socket.readyState === SOCKET_OPEN && this.configured && this.painted); }

  start() {
    if (this.started || this.closed) return;
    this.started = true;
    if (!this.isSecure) return this.report('unavailable', 'insecure', STREAM_MESSAGES.insecure);
    if (typeof this.VideoDecoderImpl !== 'function' || typeof this.EncodedVideoChunkImpl !== 'function') {
      return this.report('unavailable', 'no-decoder', STREAM_MESSAGES.noDecoder);
    }
    this.attachInput();
    this.report('connecting', 'connecting', 'Connecting to the computer’s screen…');
    this.open();
  }

  focus() { this.element.focus?.(); }

  open() {
    let socket;
    try {
      socket = new this.WebSocketImpl(streamUrl(this.hostId, this.location));
    } catch {
      return this.report('disconnected', 'dropped', STREAM_MESSAGES.dropped);
    }
    socket.binaryType = 'arraybuffer';
    this.socket = socket;
    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      if (typeof event.data === 'string') this.onText(event.data);
      else if (event.data instanceof ArrayBuffer) this.onFrame(event.data);
    };
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.stopDecoding();
      if (this.closing) return;
      // The server said why it ended (`ended`, e.g. another tab took over) just before closing: keep that reason.
      if (this.serverSaidWhy) { this.serverSaidWhy = false; return; }
      const status = closeStatus(event?.code, event?.reason);
      if (status) return this.report(status.state, status.reason, status.message);
      this.report('disconnected', 'dropped', STREAM_MESSAGES.dropped);
    };
    socket.onerror = () => {};
  }

  onText(text) {
    let message;
    try { message = JSON.parse(text); } catch { return; }
    if (!message || typeof message !== 'object') return;
    if (message.type === 'format') return this.onFormat(message);
    if (message.type === 'waiting') {
      if (message.reason === 'consent') return this.report('waiting', 'consent', STREAM_MESSAGES.consent);
      return this.report('waiting', 'no-agent', STREAM_MESSAGES.waiting);
    }
    if (message.type === 'unavailable') {
      this.stopDecoding();
      return this.report('unavailable', 'agent', plainText(message.reason) || STREAM_MESSAGES.agentRefused);
    }
    if (message.type === 'ended') {
      this.stopDecoding();
      this.serverSaidWhy = true;
      return this.report('disconnected', 'ended', plainText(message.reason) || STREAM_MESSAGES.dropped);
    }
  }

  onFormat(format) {
    const { width, height, codec } = format;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || typeof codec !== 'string') return;
    this.stopDecoding();
    this.element.width = width;
    this.element.height = height;
    this.context = this.element.getContext?.('2d') ?? null;
    const generation = this.generation;
    const decoder = new this.VideoDecoderImpl({
      output: (frame) => this.onOutput(decoder, generation, frame),
      error: () => this.decodeFailed(generation),
    });
    this.decoder = decoder;
    this.report('loading', 'loading', 'Loading the screen…');
    const config = { codec, optimizeForLatency: true };
    Promise.resolve(this.VideoDecoderImpl.isConfigSupported?.(config) ?? { supported: true, config }).then((support) => {
      if (generation !== this.generation || this.decoder !== decoder) return;
      if (!support?.supported) return this.fail('unavailable', 'codec', STREAM_MESSAGES.codec);
      decoder.configure(support.config ?? config);
      this.configured = true;
      const queued = this.pending;
      this.pending = [];
      for (const chunk of queued) this.decodeChunk(chunk);
    }, () => {
      // A rejection from an earlier format message must not stop the decoder that replaced it.
      if (generation !== this.generation || this.decoder !== decoder) return;
      this.fail('unavailable', 'codec', STREAM_MESSAGES.codec);
    });
  }

  onFrame(buffer) {
    if (this.closed || buffer.byteLength < 2) return;
    const key = (new Uint8Array(buffer, 0, 1)[0] & 1) === 1;
    const chunk = { type: key ? 'key' : 'delta', timestamp: this.timestamp, data: buffer.slice(1) };
    this.timestamp += 1000;
    if (!this.configured) {
      if (key) this.pending = [chunk];
      else if (this.pending.length) {
        this.pending.push(chunk);
        if (this.pending.length > MAX_PENDING_CHUNKS) this.pending = []; // wait for the next key frame
      }
      return;
    }
    this.decodeChunk(chunk);
  }

  decodeChunk(chunk) {
    if (!this.decoder) return;
    if (this.decoder.decodeQueueSize > MAX_DECODE_QUEUE) { this.needKey = true; return; } // fall behind: next key frame
    if (this.needKey && chunk.type !== 'key') return;
    this.needKey = false;
    try {
      this.decoder.decode(new this.EncodedVideoChunkImpl(chunk));
    } catch {
      this.decodeFailed(this.generation);
    }
  }

  onOutput(decoder, generation, frame) {
    try {
      if (this.decoder !== decoder || generation !== this.generation || !this.context) return;
      this.context.drawImage(frame, 0, 0, this.element.width, this.element.height);
    } finally {
      frame.close?.();
    }
    if (this.decoder === decoder && generation === this.generation && !this.painted) {
      this.painted = true;
      this.report('ready', 'ready', '');
    }
  }

  decodeFailed(generation) {
    if (generation !== this.generation || this.closed) return;
    this.fail('disconnected', 'decode', STREAM_MESSAGES.decode);
  }

  stopDecoding() {
    this.generation += 1;
    this.configured = false;
    this.needKey = true;
    this.pending = [];
    this.painted = false;
    const decoder = this.decoder;
    this.decoder = null;
    try { decoder?.close?.(); } catch { /* already closed */ }
  }

  // Ends the stream from our side: the socket closes and the tab is told why.
  fail(state, reason, message) {
    this.stopDecoding();
    const socket = this.socket;
    this.socket = null;
    if (socket) { try { socket.close(1000, 'decode'); } catch { /* already closing */ } }
    this.report(state, reason, message);
  }

  report(state, reason, message) {
    if (this.closed) return;
    this.onStatus({ state, reason, message });
  }

  // ── input ───────────────────────────────────────────────────
  attachInput() {
    const win = globalThis.window;
    const canvas = this.element;
    const on = (target, type, fn, options) => {
      target?.addEventListener?.(type, fn, options);
      this.listeners.push([target, type, fn, options]);
    };
    on(canvas, 'keydown', (event) => this.keyDown(event));
    on(canvas, 'keyup', (event) => this.keyUp(event));
    on(canvas, 'pointermove', (event) => this.pointerMove(event));
    on(canvas, 'pointerdown', (event) => this.pointerDown(event));
    on(canvas, 'wheel', (event) => this.wheel(event), { passive: false });
    on(canvas, 'contextmenu', (event) => event.preventDefault?.());
    on(canvas, 'blur', () => this.releaseAll());
    on(win, 'pointerup', (event) => this.pointerUp(event));
    on(win, 'blur', () => this.releaseAll());
  }

  keyDown(event) {
    const code = keyCodeOf(event);
    if (!code || !this.live) return;
    event.preventDefault?.();
    if (event.repeat) return; // the remote computer does its own key repeat
    this.held.keys.add(code);
    this.queue({ k: 'key', code, down: true });
  }

  keyUp(event) {
    const code = keyCodeOf(event);
    if (!code || !this.held.keys.has(code)) return;
    event.preventDefault?.();
    this.held.keys.delete(code);
    this.queue({ k: 'key', code, down: false });
  }

  pointerMove(event) {
    if (!this.live) return;
    this.queueMove(event);
  }

  pointerDown(event) {
    const button = buttonOf(event);
    if (button === null || !this.live) return;
    event.preventDefault?.();
    this.element.focus?.();
    this.queueMove(event);
    this.held.buttons.add(button);
    this.queue({ k: 'button', button, down: true });
  }

  pointerUp(event) {
    const button = buttonOf(event);
    if (button === null || !this.held.buttons.has(button)) return;
    this.held.buttons.delete(button);
    this.queue({ k: 'button', button, down: false });
  }

  wheel(event) {
    if (!this.live) return;
    event.preventDefault?.();
    const dx = wheelNotches(event.deltaX, event.deltaMode);
    const dy = wheelNotches(event.deltaY, event.deltaMode);
    if (dx || dy) this.queue({ k: 'wheel', dx, dy });
  }

  queueMove(event) {
    const point = fractionOf(event.clientX, event.clientY, this.element.getBoundingClientRect?.());
    if (!point) return;
    const last = this.events.at(-1);
    if (last?.k === 'move') this.events[this.events.length - 1] = { k: 'move', ...point }; // only the latest position matters
    else this.queue({ k: 'move', ...point });
  }

  queue(event) {
    this.events.push(event);
    if (this.events.length >= MAX_EVENTS_PER_MESSAGE) return this.flush();
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => this.flush(), this.flushMs);
      this.flushTimer.unref?.(); // node tests only; browsers return a number
    }
  }

  flush() {
    clearTimeout(this.flushTimer);
    this.flushTimer = null;
    while (this.events.length) this.sendEvents(this.events.splice(0, MAX_EVENTS_PER_MESSAGE));
  }

  sendEvents(events) {
    if (!this.socket || this.socket.readyState !== SOCKET_OPEN || !events.length) return;
    this.socket.send(JSON.stringify({ type: 'input', events }));
  }

  /** Let go of every key and button the viewer is holding, and tell the computer to do the same. */
  releaseAll() {
    this.flush(); // what was already pressed goes first, so its release follows it
    const events = [];
    for (const code of this.held.keys) events.push({ k: 'key', code, down: false });
    for (const button of this.held.buttons) events.push({ k: 'button', button, down: false });
    this.held.keys.clear();
    this.held.buttons.clear();
    events.push({ k: 'releaseAll' });
    for (let i = 0; i < events.length; i += MAX_EVENTS_PER_MESSAGE) this.sendEvents(events.slice(i, i + MAX_EVENTS_PER_MESSAGE));
  }

  /** Stop for good: release everything, drop the decoder and the socket, detach input. */
  close() {
    if (this.closed) return;
    this.releaseAll();
    this.closed = true;
    this.closing = true;
    for (const [target, type, fn, options] of this.listeners) target?.removeEventListener?.(type, fn, options);
    this.listeners = [];
    this.stopDecoding();
    const socket = this.socket;
    this.socket = null;
    if (socket) { try { socket.close(1000, 'closed'); } catch { /* already closing */ } }
  }
}
