import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeDocument } from './helpers/fake-dom.js';
import { stubTunnelFactory } from './helpers/desktop-stub-tunnel.js';

// RemoteHub stream in the browser (SAA-311): the view's socket, WebCodecs decode and input, and
// its wiring into the Desktop tab. WebSocket, VideoDecoder and the canvas are fakes here; the
// real-browser check is a separate run (see the report of the SAA-311 work).

globalThis.document = makeDocument();
globalThis.navigator ??= {};
const windowListeners = new Map();
globalThis.window = {
  addEventListener(type, fn) { (windowListeners.get(type) || windowListeners.set(type, new Set()).get(type)).add(fn); },
  removeEventListener(type, fn) { windowListeners.get(type)?.delete(fn); },
  dispatch(type, event = {}) { for (const fn of windowListeners.get(type) || []) fn(event); },
};
const { NativeStreamView, closeStatus, buttonOf, keyCodeOf, wheelNotches, fractionOf, streamUrl, STREAM_MESSAGES } = await import('../public/js/desktop-stream.js');
const { DesktopSession } = await import('../public/js/desktop-session.js');
const { hostActions } = await import('../public/js/host-actions.js');

const tick = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeSocket {
  static made = [];
  constructor(url) { this.url = url; this.readyState = 0; this.sent = []; this.closedWith = null; FakeSocket.made.push(this); }
  send(data) { this.sent.push(JSON.parse(data)); }
  close(code, reason) { this.closedWith = [code, reason]; this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.({}); }
  text(obj) { this.onmessage({ data: JSON.stringify(obj) }); }
  binary(bytes) { this.onmessage({ data: Uint8Array.from(bytes).buffer }); }
  shut(code, reason = '') { this.readyState = 3; this.onclose({ code, reason }); }
}

class FakeDecoder {
  static instances = [];
  static support = true;
  constructor(init) { this.init = init; this.configs = []; this.chunks = []; this.closed = false; this.decodeQueueSize = 0; FakeDecoder.instances.push(this); }
  static isConfigSupported(config) { return Promise.resolve({ supported: FakeDecoder.support, config }); }
  configure(config) { this.configs.push(config); }
  decode(chunk) { if (!this.configs.length) throw new Error('decode before configure'); this.chunks.push(chunk); }
  close() { this.closed = true; }
  emit() { this.init.output({ close() { this.closed = true; } }); }
}
class FakeChunk { constructor(init) { Object.assign(this, init); } }

function fakeCanvas() {
  const listeners = new Map();
  const ctx = { draws: 0, drawImage() { this.draws += 1; } };
  return {
    width: 300, height: 150, tabIndex: 0, focused: false, ctx, listeners,
    classList: { add() {}, remove() {} },
    setAttribute() {},
    focus() { this.focused = true; },
    getContext() { return ctx; },
    getBoundingClientRect() { return { left: 10, top: 20, width: 200, height: 100 }; },
    addEventListener(type, fn) { (listeners.get(type) || listeners.set(type, new Set()).get(type)).add(fn); },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    emit(type, event = {}) { for (const fn of listeners.get(type) || []) fn({ preventDefault() {}, ...event }); },
    replaceChildren() {},
    listenerCount: (type) => listeners.get(type)?.size ?? 0,
  };
}

function viewWith(extra = {}) {
  FakeSocket.made = [];
  FakeDecoder.instances = [];
  FakeDecoder.support = true;
  const statuses = [];
  const canvas = fakeCanvas();
  const view = new NativeStreamView({
    hostId: 'h1', onStatus: (s) => statuses.push(s), location: { protocol: 'http:', host: '127.0.0.1:8090' },
    WebSocketImpl: FakeSocket, VideoDecoderImpl: FakeDecoder, EncodedVideoChunkImpl: FakeChunk,
    isSecure: true, createCanvas: () => canvas, flushMs: 1, ...extra,
  });
  return { view, statuses, canvas, socket: () => FakeSocket.made.at(-1), decoder: () => FakeDecoder.instances.at(-1) };
}

/** A view whose picture is live: socket open, format configured, first frame drawn. */
async function liveView(extra) {
  const env = viewWith(extra);
  env.view.start();
  env.socket().open();
  env.socket().text({ type: 'format', width: 2, height: 2, codec: 'avc1.42E01F' });
  await tick();
  env.decoder().emit();
  env.socket().sent.length = 0;
  return env;
}

test('the helpers map browser events to the contract, and only plain key codes pass', () => {
  assert.equal(streamUrl('h1', { protocol: 'https:', host: 'rh.example' }), 'wss://rh.example/ws/desktop-screen?hostId=h1');
  assert.equal(streamUrl('h1', { protocol: 'http:', host: 'localhost:8090' }), 'ws://localhost:8090/ws/desktop-screen?hostId=h1');
  assert.deepEqual([buttonOf({ button: 0 }), buttonOf({ button: 1 }), buttonOf({ button: 2 }), buttonOf({ button: 3 })], [0, 1, 2, null]);
  assert.equal(keyCodeOf({ code: 'KeyA' }), 'KeyA');
  assert.equal(keyCodeOf({ code: '' }), null);
  assert.equal(keyCodeOf({ code: 'Key A' }), null);
  assert.equal(keyCodeOf({ key: 'a' }), null, 'a key without a code is not sent');
  assert.equal(wheelNotches(240), 2);
  assert.equal(wheelNotches(-5), -1, 'a small wheel movement is still one notch');
  assert.equal(wheelNotches(0), 0);
  assert.equal(wheelNotches(3, 1), 3, 'line-based wheel deltas are notches already');
  assert.equal(wheelNotches(1e9), 100, 'clamped');
  assert.deepEqual(fractionOf(110, 70, { left: 10, top: 20, width: 200, height: 100 }), { x: 0.5, y: 0.5 });
  assert.deepEqual(fractionOf(-50, 900, { left: 10, top: 20, width: 200, height: 100 }), { x: 0, y: 1 }, 'clamped to the picture');
  assert.equal(fractionOf(1, 1, { width: 0, height: 0 }), null);
});

test('an insecure page, or a browser without WebCodecs, is told in plain words and no socket is opened', () => {
  const insecure = viewWith({ isSecure: false });
  insecure.view.start();
  assert.deepEqual(insecure.statuses.at(-1), { state: 'unavailable', reason: 'insecure', message: STREAM_MESSAGES.insecure });
  assert.equal(FakeSocket.made.length, 0);
  const noDecoder = viewWith({ VideoDecoderImpl: undefined });
  noDecoder.view.start();
  assert.match(noDecoder.statuses.at(-1).message, /recent version of Chrome or Edge/);
  assert.equal(FakeSocket.made.length, 0);
});

test('the stream decodes Annex-B access units: a key frame first, deltas after it, and the first picture is reported once', async () => {
  const env = viewWith();
  env.view.start();
  assert.equal(env.socket().url, 'ws://127.0.0.1:8090/ws/desktop-screen?hostId=h1');
  assert.equal(env.socket().binaryType, 'arraybuffer');
  env.socket().open();
  env.socket().text({ type: 'format', width: 2, height: 2, codec: 'avc1.42E01F' });
  env.socket().binary([1, 9, 9]); // a key frame while the decoder is still being configured: queued
  assert.equal(env.statuses.at(-1).state, 'loading', 'the format is reported while the picture loads');
  await tick();
  assert.deepEqual(env.decoder().configs, [{ codec: 'avc1.42E01F', optimizeForLatency: true }], 'configured with the agent’s codec, no description (Annex B)');
  assert.equal(env.decoder().chunks.length, 1, 'the queued key frame is decoded once configured');
  assert.equal(env.decoder().chunks[0].type, 'key');
  env.socket().binary([0, 7]); // a delta: decodable after that key
  assert.equal(env.decoder().chunks.at(-1).type, 'delta');
  env.decoder().emit();
  env.decoder().emit();
  assert.equal(env.statuses.filter((s) => s.state === 'ready').length, 1, 'ready once, on the first picture');
  assert.equal(env.canvas.ctx.draws, 2);
  assert.equal(env.canvas.width, 2);
});

test('a delta before any key frame is never decoded; a fall-behind decoder skips to the next key frame', async () => {
  const env = viewWith();
  env.view.start();
  env.socket().open();
  env.socket().text({ type: 'format', width: 2, height: 2, codec: 'avc1.42E01F' });
  await tick();
  env.socket().binary([0, 1]);
  assert.equal(env.decoder().chunks.length, 0, 'no delta without a key frame');
  env.socket().binary([1, 2]);
  assert.equal(env.decoder().chunks.length, 1);
  env.decoder().decodeQueueSize = 9;
  env.socket().binary([0, 3]); // the decoder is behind: skipped
  env.decoder().decodeQueueSize = 0;
  env.socket().binary([0, 4]); // still waiting for a key frame
  assert.equal(env.decoder().chunks.length, 1);
  env.socket().binary([1, 5]);
  assert.equal(env.decoder().chunks.length, 2, 'resumes at the next key frame');
});

test('a codec this browser cannot decode is refused in plain words', async () => {
  const env = viewWith();
  FakeDecoder.support = false;
  env.view.start();
  env.socket().open();
  env.socket().text({ type: 'format', width: 2, height: 2, codec: 'avc1.42E01F' });
  await tick();
  assert.deepEqual(env.statuses.at(-1), { state: 'unavailable', reason: 'codec', message: STREAM_MESSAGES.codec });
  assert.equal(env.socket().closedWith[0], 1000, 'the socket is closed, not left open');
});

/** A decoder whose isConfigSupported answers are settled by the test, in the order they were asked. */
class SettledDecoder extends FakeDecoder {
  static asked = [];
  static isConfigSupported(config) {
    return new Promise((resolve, reject) => SettledDecoder.asked.push({ config, resolve, reject }));
  }
}

test('a stale isConfigSupported rejection from an earlier format does not stop the newer decoder', async () => {
  SettledDecoder.asked = [];
  const env = viewWith({ VideoDecoderImpl: SettledDecoder });
  env.view.start();
  env.socket().open();
  env.socket().text({ type: 'format', width: 2, height: 2, codec: 'avc1.42E01F' });
  env.socket().text({ type: 'format', width: 2, height: 2, codec: 'avc1.640028' });
  SettledDecoder.asked[1].resolve({ supported: true, config: SettledDecoder.asked[1].config });
  await tick();
  SettledDecoder.asked[0].reject(new Error('stale'));
  await tick();
  assert.equal(env.socket().closedWith, null, 'the socket stays open for the newer format');
  assert.notEqual(env.statuses.at(-1).state, 'unavailable', 'the stale rejection is not reported');
  env.socket().binary([1, 1]);
  assert.equal(env.decoder().chunks.length, 1, 'the newer decoder still decodes');
});

test('a stale isConfigSupported answer that says unsupported does not replace the newer decoder either', async () => {
  SettledDecoder.asked = [];
  const env = viewWith({ VideoDecoderImpl: SettledDecoder });
  env.view.start();
  env.socket().open();
  env.socket().text({ type: 'format', width: 2, height: 2, codec: 'avc1.42E01F' });
  env.socket().text({ type: 'format', width: 2, height: 2, codec: 'avc1.640028' });
  SettledDecoder.asked[1].resolve({ supported: true, config: SettledDecoder.asked[1].config });
  await tick();
  SettledDecoder.asked[0].resolve({ supported: false, config: SettledDecoder.asked[0].config });
  await tick();
  assert.equal(env.socket().closedWith, null);
  assert.notEqual(env.statuses.at(-1).state, 'unavailable');
  env.socket().binary([1, 1]);
  assert.equal(env.decoder().chunks.length, 1);
});

test('the server’s words reach the tab: waiting, asking the person at the computer, unavailable and ended', async () => {
  const env = await liveView();
  env.socket().text({ type: 'waiting', reason: 'no-agent' });
  assert.deepEqual(env.statuses.at(-1), { state: 'waiting', reason: 'no-agent', message: STREAM_MESSAGES.waiting });
  env.socket().text({ type: 'waiting', reason: 'consent' });
  assert.deepEqual(env.statuses.at(-1), { state: 'waiting', reason: 'consent', message: STREAM_MESSAGES.consent });
  assert.match(STREAM_MESSAGES.consent, /person at this computer/);
  assert.match(STREAM_MESSAGES.consent, /Allow/);
  env.socket().text({ type: 'unavailable', reason: 'The RemoteHub agent on this computer is too old to stream its screen. Update it to the latest version.' });
  assert.equal(env.statuses.at(-1).state, 'unavailable');
  assert.match(env.statuses.at(-1).message, /too old/);
  env.socket().text({ type: 'ended', reason: 'The computer’s screen stopped streaming.' });
  assert.deepEqual([env.statuses.at(-1).state, env.statuses.at(-1).reason], ['disconnected', 'ended']);
  // Plain text only: a reason with markup is shown as text, and control characters are dropped.
  env.socket().text({ type: 'unavailable', reason: '<img src=x>\u0007' });
  assert.equal(env.statuses.at(-1).message, '<img src=x>', 'control characters dropped, text kept as text');
});

test('a takeover says why, and the close that follows does not replace the reason', async () => {
  const env = await liveView();
  const reason = 'Another tab took over this computer’s screen.';
  env.socket().text({ type: 'ended', reason });
  env.socket().shut(1000, 'taken over');
  assert.deepEqual(env.statuses.at(-1), { state: 'disconnected', reason: 'ended', message: reason }, 'the server’s reason stays on screen');
});

test('close codes from the server map to plain words; a dropped socket says so', async () => {
  const cases = [
    [4403, 'origin', STREAM_MESSAGES.origin],
    [4401, 'login', STREAM_MESSAGES.login],
    [4404, 'gone', STREAM_MESSAGES.gone],
  ];
  for (const [code, reason, message] of cases) {
    const env = await liveView();
    env.socket().shut(code);
    assert.deepEqual(env.statuses.at(-1), { state: 'unavailable', reason, message }, String(code));
  }
  const notSetUp = await liveView();
  notSetUp.socket().shut(4405, 'Set up the RemoteHub agent on this computer first.');
  assert.deepEqual(notSetUp.statuses.at(-1), { state: 'unavailable', reason: 'not-set-up', message: 'Set up the RemoteHub agent on this computer first.' });
  const dropped = await liveView();
  dropped.socket().shut(1006);
  assert.deepEqual(dropped.statuses.at(-1), { state: 'disconnected', reason: 'dropped', message: STREAM_MESSAGES.dropped });
  assert.equal(closeStatus(1000), null, 'an unknown close is not classified here');
});

test('keys are sent as DOM codes, once per press; repeats and unknown keys are not', async () => {
  const env = await liveView();
  const canvas = env.canvas;
  let prevented = 0;
  canvas.emit('keydown', { code: 'KeyA', repeat: false, preventDefault() { prevented += 1; } });
  canvas.emit('keydown', { code: 'KeyA', repeat: true });
  canvas.emit('keydown', { code: 'Bad Code' });
  canvas.emit('keyup', { code: 'KeyA' });
  canvas.emit('keyup', { code: 'KeyZ' }); // never pressed: nothing to release
  await sleep(10);
  assert.deepEqual(env.socket().sent, [{ type: 'input', events: [{ k: 'key', code: 'KeyA', down: true }, { k: 'key', code: 'KeyA', down: false }] }]);
  assert.equal(prevented, 1, 'the browser does not act on the key the remote computer gets (repeats and keyups are not handled here)');
});

test('pointer: positions are fractions of the picture, buttons are sent as they change and released when the pointer goes up anywhere', async () => {
  const env = await liveView();
  env.canvas.emit('pointermove', { clientX: 110, clientY: 70 });
  env.canvas.emit('pointermove', { clientX: 210, clientY: 120 }); // only the latest position is kept
  env.canvas.emit('pointerdown', { button: 2, clientX: 10, clientY: 20 });
  env.canvas.emit('pointerdown', { button: 3, clientX: 10, clientY: 20 }); // back/forward buttons are not sent
  env.canvas.emit('contextmenu', {});
  await sleep(10);
  assert.deepEqual(env.socket().sent.at(-1).events, [
    { k: 'move', x: 0, y: 0 },
    { k: 'button', button: 2, down: true },
  ]);
  const before = env.socket().sent.length;
  for (const fn of windowListeners.get('pointerup') || []) fn({ button: 2 }); // released outside the picture
  await sleep(10);
  assert.deepEqual(env.socket().sent.slice(before).at(-1).events, [{ k: 'button', button: 2, down: false }]);
});

test('wheel: whole notches, sent with the position, and the page does not scroll', async () => {
  const env = await liveView();
  let prevented = false;
  env.canvas.emit('wheel', { deltaX: 0, deltaY: 240, deltaMode: 0, preventDefault() { prevented = true; } });
  await sleep(10);
  assert.deepEqual(env.socket().sent.at(-1).events, [{ k: 'wheel', dx: 0, dy: 2 }]);
  assert.equal(prevented, true);
});

test('blur releases every held key and button on the computer, then says so with releaseAll', async () => {
  const env = await liveView();
  env.canvas.emit('keydown', { code: 'ShiftLeft' });
  env.canvas.emit('pointerdown', { button: 0, clientX: 50, clientY: 50 });
  await sleep(10);
  env.socket().sent.length = 0;
  env.canvas.emit('blur', {});
  assert.deepEqual(env.socket().sent, [{ type: 'input', events: [
    { k: 'key', code: 'ShiftLeft', down: false },
    { k: 'button', button: 0, down: false },
    { k: 'releaseAll' },
  ] }]);
  // Losing the window does the same, for keys held when the tab was switched away.
  env.canvas.emit('keydown', { code: 'KeyQ' });
  await sleep(10);
  env.socket().sent.length = 0;
  for (const fn of windowListeners.get('blur') || []) fn({});
  assert.deepEqual(env.socket().sent.at(-1).events.at(-1), { k: 'releaseAll' });
  assert.equal(env.socket().sent.at(-1).events[0].code, 'KeyQ');
});

test('no input before the picture is live, and no input after close; close releases everything first', async () => {
  const notLive = viewWith();
  notLive.view.start();
  notLive.canvas.emit('keydown', { code: 'KeyA' });
  await sleep(10);
  assert.equal(notLive.socket().sent.length, 0, 'nothing is sent before the first picture');

  const env = await liveView();
  env.canvas.emit('keydown', { code: 'ControlLeft' });
  await sleep(10);
  env.socket().sent.length = 0;
  env.view.close();
  assert.equal(env.socket().sent.length, 1, 'one message on close');
  assert.deepEqual(env.socket().sent[0].events, [{ k: 'key', code: 'ControlLeft', down: false }, { k: 'releaseAll' }], 'the held key goes up, then releaseAll');
  assert.deepEqual(env.socket().closedWith, [1000, 'closed']);
  assert.equal(env.decoder().closed, true);
  assert.equal(env.canvas.listenerCount('keydown'), 0, 'input listeners are removed');
  env.canvas.emit('keydown', { code: 'KeyB' });
  await sleep(10);
  assert.equal(env.socket().sent.length, 1, 'nothing after close');
  assert.equal(env.statuses.at(-1).state, 'ready', 'closing reports nothing more');
});

test('large batches are split into messages of at most 64 events', async () => {
  const env = await liveView({ flushMs: 1000 });
  const codes = Array.from({ length: 70 }, (_, i) => `Key${String.fromCharCode(65 + (i % 26))}${i}`);
  for (const code of codes) env.canvas.emit('keydown', { code });
  await sleep(5);
  const sizes = env.socket().sent.map((m) => m.events.length);
  assert.deepEqual(sizes, [64], 'a full batch goes out at once');
  env.view.releaseAll();
  assert.ok(env.socket().sent.every((m) => m.events.length <= 64));
  assert.equal(env.socket().sent.at(-1).events.at(-1).k, 'releaseAll');
});

// ── wiring into the Desktop tab ─────────────────────────────────────────────

const NATIVE_HOST = {
  id: 'n1', name: 'Screen box', address: '10.0.0.9', username: 'me', port: 22, desktop: null,
  desktopPreference: 'nativeStream', desktopDiscovery: null,
  desktopBackends: [
    { backend: 'rdp', available: false, selectable: false, reason: 'Nothing answered on port 3389.' },
    { backend: 'vnc', available: false, selectable: false, reason: 'Nothing answered on port 5900.' },
    { backend: 'nativeStream', available: true, selectable: true, reason: '', note: 'Shows the computer’s own screen through its RemoteHub agent.', source: 'agent' },
  ],
};
const VNC_HOST = { id: 'v1', name: 'VNC box', address: '10.0.0.5', username: 'me', port: 22, desktop: { protocol: 'vnc', port: 5901, username: null }, desktopPreference: 'vnc', desktopBackends: [{ backend: 'vnc', available: true, selectable: true, reason: '' }], desktopDiscovery: null };

function nativeSession(host = NATIVE_HOST) {
  const views = [];
  const tunnelFactory = stubTunnelFactory();
  const tunnels = { made: 0 };
  const changes = [];
  const stage = document.createElement('div');
  const s = new DesktopSession({
    host, createTunnel: (...args) => { tunnels.made += 1; return tunnelFactory(...args); }, onChange: (x) => changes.push(x.state),
    createStreamView: (options) => {
      const canvas = fakeCanvas();
      const view = { options, element: canvas, started: false, released: 0, closed: false, focused: 0,
        start() { this.started = true; options.onStatus({ state: 'connecting', reason: 'connecting', message: 'Connecting to the computer’s screen…' }); }, focus() { this.focused += 1; }, releaseAll() { this.released += 1; }, close() { this.closed = true; } };
      views.push(view);
      return view;
    },
  });
  s.mount(stage);
  s.show();
  return { s, views, tunnels, changes };
}

test('a host whose chosen backend is the RemoteHub stream uses the stream view, never a tunnel', () => {
  const { s, views, tunnels } = nativeSession();
  assert.equal(s.usesNative(), true);
  assert.equal(s.endpoint, '10.0.0.9 (RemoteHub stream)');
  assert.equal(s.connectPassword.hidden, true, 'no password for the stream');
  s.connect();
  assert.equal(views.length, 1);
  assert.equal(views[0].options.hostId, 'n1');
  assert.equal(views[0].started, true);
  assert.equal(tunnels.made, 0, 'no guacd tunnel was made');
  assert.equal(s.state, 'connecting');
});

test('the stream’s states become the Desktop tab’s states, in plain words', () => {
  const { s, views } = nativeSession();
  s.connect();
  const view = views[0];
  view.options.onStatus({ state: 'waiting', reason: 'no-agent', message: STREAM_MESSAGES.waiting });
  assert.equal(s.state, 'connecting');
  assert.equal(s.reason, 'stream-no-agent');
  assert.equal(s.message, STREAM_MESSAGES.waiting);
  view.options.onStatus({ state: 'ready', reason: 'ready', message: '' });
  assert.equal(s.state, 'ready');
  assert.equal(view.focused > 0, true, 'the picture takes focus when it is ready');
  view.options.onStatus({ state: 'unavailable', reason: 'not-set-up', message: 'Set up the RemoteHub agent on this computer first.' });
  assert.equal(s.state, 'unavailable');
  assert.equal(s.message, 'Set up the RemoteHub agent on this computer first.');
});

test('leaving releases input and closes the stream; a stale view’s status is ignored', () => {
  const { s, views } = nativeSession();
  s.connect();
  const first = views[0];
  s.connect(); // already live: no second stream
  assert.equal(views.length, 1);
  s.focus();
  s.inputCapture.exit();
  s.releaseInput();
  assert.equal(first.released >= 1, true, 'releaseInput reaches the stream');
  s.disconnect();
  assert.equal(first.closed, true);
  assert.equal(s.stream, null);
  assert.equal(s.state, 'disconnected');
  first.options.onStatus({ state: 'ready', reason: 'ready', message: '' });
  assert.equal(s.state, 'disconnected', 'a view that was closed cannot change the tab');
  s.connect();
  assert.equal(views.length, 2, 'Reconnect opens a fresh stream');
  s.dispose();
  assert.equal(views[1].closed, true, 'closing the tab closes the stream');
});

test('hiding the tab releases input too', () => {
  const { s, views } = nativeSession();
  s.connect();
  views[0].options.onStatus({ state: 'ready', reason: 'ready', message: '' });
  const before = views[0].released;
  s.hide();
  assert.equal(views[0].released > before, true);
});

test('Auto keeps RDP/VNC: a VNC host never uses the stream, and the Desktop action opens a stream-only host without settings', () => {
  const { s, views, tunnels } = nativeSession(VNC_HOST);
  assert.equal(s.usesNative(), false);
  s.connect();
  assert.equal(views.length, 0);
  assert.equal(tunnels.made, 1, 'the RDP/VNC host still opens its guacd tunnel');
  const action = hostActions(NATIVE_HOST).find((a) => a.type === 'desktop');
  assert.deepEqual([action.enabled, action.reason], [true, '']);
  const noAgent = hostActions({ ...NATIVE_HOST, desktopBackends: NATIVE_HOST.desktopBackends.map((b) => (b.backend === 'nativeStream' ? { ...b, available: false, selectable: false, reason: 'Needs the RemoteHub agent installed on this computer.' } : b)), desktopPreference: 'auto' }).find((a) => a.type === 'desktop');
  assert.equal(noAgent.enabled, false, 'no agent and no saved settings: Desktop stays off');
});
