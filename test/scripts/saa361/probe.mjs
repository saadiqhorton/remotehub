// SAA-361: drives RemoteHub in headless Chromium inside the measurement network. run.py
// starts it, waits for "READY", starts the workload, writes "go" and reads "RESULT {json}".
import { createRequire } from 'node:module';
const { chromium } = createRequire('/opt/pw/package.json')('playwright');

const cfg = JSON.parse(process.argv[2]);
const BASE = 'http://remotehub:8090';
const OWNER = 'Saa361-owner-password';
const RDP_PASS = 'Saa361-rdp-pw';
const VNC_PASS = 'Saa361pw';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Runs in the page. Reads pixels of the desktop's default layer through a 1x1 canvas so the
// desktop canvas itself is never read back.
function install() {
  const Native = window.WebSocket;
  const wire = { sent: 0, img: 0 };
  window.WebSocket = class extends Native {
    constructor(...a) {
      super(...a);
      this.addEventListener('message', (e) => { if (wire.sent && !wire.img && String(e.data).includes('3.img,')) wire.img = performance.now(); });
    }
    send(d) { if (!wire.sent && String(d).startsWith('3.key,')) wire.sent = performance.now(); super.send(d); }
  };
  const one = document.createElement('canvas'); one.width = one.height = 1;
  const g = one.getContext('2d', { willReadFrequently: true });
  const lit = (x, y) => {
    const c = document.querySelector('.desktop-pane.active canvas.desktop-canvas');
    g.clearRect(0, 0, 1, 1); g.drawImage(c, x, y, 1, 1, 0, 0, 1, 1);
    const p = g.getImageData(0, 0, 1, 1).data;
    return p[0] + p[1] + p[2] > 384;
  };
  const s = { pending: null, frames: null };
  addEventListener('keydown', () => { if (s.pending && !s.pending.t0) { s.pending.t0 = performance.now(); wire.sent = 0; wire.img = 0; } }, true);
  const tick = () => {
    requestAnimationFrame(tick);
    const p = s.pending;
    if (p && p.t0 && lit(32, 32) !== p.before) {
      const t = performance.now();
      s.pending = null;
      p.done({ ms: t - p.t0, server: wire.img && wire.sent ? wire.img - wire.sent : null });
    }
    const f = s.frames;
    if (f) {
      const v = lit(16, 504) + 2 * lit(48, 504) + 4 * lit(80, 504);
      if (v !== f.last) { f.last = v; f.changes += 1; }
    }
  };
  addEventListener('DOMContentLoaded', () => requestAnimationFrame(tick));
  window.__saa361 = {
    arm() {
      this.result = new Promise((done) => {
        const p = s.pending = { t0: 0, before: lit(32, 32), done };
        setTimeout(() => { if (s.pending === p) { s.pending = null; done({ ms: null }); } }, 3000);
      });
    },
    wait() { return this.result; },
    framesStart() { s.frames = { last: -1, changes: -1, t: performance.now() }; },
    framesStop() { const f = s.frames; s.frames = null; return f.changes / ((performance.now() - f.t) / 1000); },
    size() { const c = document.querySelector('.desktop-pane.active canvas.desktop-canvas'); return `${c.width}x${c.height}`; },
  };
}

async function api(page, path, method, body) {
  return page.evaluate(async ([path, method, body]) => {
    const r = await fetch(path, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`${method} ${path} ${r.status} ${JSON.stringify(data)}`);
    return data;
  }, [path, method, body]);
}

const browser = await chromium.launch({ args: ['--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'] });
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await context.addInitScript(install);
const first = await context.newPage();
await first.goto(BASE);
await first.locator('#auth-password').waitFor({ state: 'visible' });
if (await first.locator('#setup-code').isVisible()) await first.fill('#setup-code', cfg.setupCode);
await first.fill('#auth-password', OWNER);
if (await first.locator('#auth-confirm').isVisible()) await first.fill('#auth-confirm', OWNER);
await first.click('#auth-submit');
await first.waitForSelector('#add-host-btn');

const vnc = cfg.protocol === 'vnc';
const names = [];
const existing = (await api(first, '/api/hosts', 'GET')).hosts;
for (let n = 1; n <= cfg.sessions; n++) {
  const name = `${cfg.protocol}-${n}`;
  names.push(name);
  if (existing.some((h) => h.name === name)) continue;
  const h = await api(first, '/api/hosts', 'POST', { name, address: `target-${cfg.protocol}`, port: 22, username: 'saa361' });
  await api(first, `/api/hosts/${(h.host ?? h).id}/desktop`, 'PUT', vnc
    ? { protocol: 'vnc', port: 5900 + n }
    : { protocol: 'rdp', port: 3389, username: `u${n}`, security: 'any' });
}

const pages = [];
for (const [i, name] of names.entries()) {
  const page = i === 0 ? first : await context.newPage();
  if (i === 0) await page.reload(); else await page.goto(BASE);
  await page.waitForSelector('#add-host-btn');
  await page.click(`button[aria-label="Desktop on ${name}"]`);
  if (vnc) await page.locator('input[name="desktop-password"]:visible').fill(VNC_PASS);
  await page.locator('.desktop-connect-btn:visible').last().click();
  if (!vnc) {
    const pw = page.locator('input[name="argv-password"]:visible').last();
    await pw.waitFor({ timeout: 30000 });
    await pw.fill(RDP_PASS);
    await pw.press('Enter');
  }
  await page.waitForFunction(() => document.querySelector('.desktop-pane.active')?.dataset.state === 'ready', null, { timeout: 45000 });
  await sleep(2500);
  await page.locator('.desktop-pane.active .desktop-guac-display').click({ position: { x: 300, y: 300 } });
  // Make sure the workload app is on screen and takes input before measuring.
  let ok = false;
  for (let t = 0; t < 10 && !ok; t++) {
    await page.evaluate(() => window.__saa361.arm());
    await page.keyboard.press('a');
    ok = (await page.evaluate(() => window.__saa361.wait())).ms !== null;
  }
  if (!ok) { await page.screenshot({ path: '/tmp/fail.png' }); throw new Error(`no keypress response from ${name}`); }
  pages.push(page);
}

const size = await first.evaluate(() => window.__saa361.size());
console.log('READY');
await new Promise((r) => process.stdin.once('data', r));

const out = { size, latency: [], server: [], lost: 0, fps: [] };
if (cfg.video) for (const p of pages) await p.evaluate(() => window.__saa361.framesStart());
if (cfg.keys === 0) await sleep(cfg.idleSeconds * 1000);
else {
  const typists = cfg.allType ? pages : pages.slice(0, 1);
  await Promise.all(typists.map(async (page) => {
    for (let k = 0; k < cfg.keys; k++) {
      await sleep(200 + Math.random() * 300);
      await page.evaluate(() => window.__saa361.arm());
      await page.keyboard.press('a');
      const r = await page.evaluate(() => window.__saa361.wait());
      console.log(`KEY ${JSON.stringify(r.ms === null ? null : Math.round(r.ms * 10) / 10)}`);
      if (r.ms === null) out.lost += 1;
      else { out.latency.push(Math.round(r.ms * 10) / 10); if (r.server !== null) out.server.push(Math.round(r.server * 10) / 10); }
    }
  }));
}
if (cfg.video) for (const p of pages) out.fps.push(await p.evaluate(() => window.__saa361.framesStop()));
if (cfg.shot) await first.screenshot({ path: cfg.shot });
console.log(`RESULT ${JSON.stringify(out)}`);
await browser.close();
process.exit(0);
