// Temporary helper deployment over SSH/SFTP (SAA-299).
//
// For a host without the persistent agent, the Files session can run the same
// Rust binary temporarily, with nothing installed:
//
//  1. detect OS/architecture (`uname -sm` over the session's SSH connection)
//  2. choose the matching helper binary from HELPER_DIR
//  3. upload it over SFTP into a fresh private directory
//     /tmp/remotehub-helper-<random> (0700, created exclusively)
//  4. mint a short-lived single-use token and write it next to the binary (0600)
//  5. run `remotehub-agent --mode temporary --helper-token-file ... --helper-cleanup`
//     over an SSH exec channel
//  6. the helper's control channel is that exec channel (stdin/stdout): it is
//     opened from RemoteHub's existing SSH session, so the host needs no
//     listening port and does not need to reach RemoteHub
//  7. RemoteHub redeems the token in `hello`; the session gains live updates
//  8. on close the channel ends; the helper exits and deletes itself
//  9. RemoteHub then removes anything left over SFTP and confirms the
//     directory is gone
// 10. the token is invalidated (it was already single-use)
//
// Failures at any step remove whatever was uploaded. Secrets (the SSH password,
// the helper token) are never logged or sent to the browser.

import { createHash, randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';

export const HELPER_DIR_PREFIX = 'remotehub-helper-';
export const HELPER_TMP_BASE = '/tmp';
// The token must be redeemed (the helper's hello answered) within this window.
export const HELPER_TOKEN_TTL_MS = 60_000;
// The helper itself exits if not authenticated within this many seconds.
export const HELPER_TTL_SECS = 60;
// How long a stopping helper may take to exit before its channel is killed.
export const HELPER_STOP_TIMEOUT_MS = 5_000;
// Bound on any single setup command (uname).
export const HELPER_EXEC_TIMEOUT_MS = 10_000;
// Stale-helper sweep: only folders older than this are candidates.
export const HELPER_STALE_SECS = 60 * 60;
// Sweep keep memory (SAA-339): folders the sweep kept, per host and user.
export const SWEEP_KEEP_CACHE_MAX = 256;
// An in-use keep expires quickly: the process holding the folder can exit at any time.
export const SWEEP_KEEP_IN_USE_MS = 5 * 60_000;
// A content keep stays until the folder changes; this is only a backstop, because
// a hard link can be removed without touching the folder itself.
export const SWEEP_KEEP_CONTENT_MS = 60 * 60_000;
// Exactly the names deployHelper creates.
const HELPER_DIR_NAME = /^remotehub-helper-[0-9a-f]{16}$/;
const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;
const UPLOAD_CHUNK = 32 * 1024;
const UPLOAD_PARALLEL = 16;
const STDERR_TAIL = 2048;

const SUPPORTED = {
  os: { Linux: 'linux', Darwin: 'macos' },
  arch: { x86_64: 'x86_64', amd64: 'x86_64', aarch64: 'aarch64', arm64: 'aarch64' },
};

/** Map `uname -sm` output to a helper platform, or null if unsupported. */
export function parsePlatform(output) {
  const [kernel, machine] = String(output ?? '').trim().split(/\s+/);
  const os = SUPPORTED.os[kernel];
  const arch = SUPPORTED.arch[machine];
  return os && arch ? { os, arch } : null;
}

export function helperBinaryName({ os, arch }) {
  return `remotehub-agent-${os}-${arch}`;
}

// SAA-335: builds are checked against this file in HELPER_DIR before they are sent to a computer.
// It uses the `sha256sum` format (`<64 hex>  <file name>`), which is what the release workflow
// publishes and what `npm run build-agent` writes for self-built files.
export const HELPER_CHECKSUMS_FILE = 'SHA256SUMS';
const CHECKSUM_LINE = /^([0-9a-f]{64}) [ *]([^/\\\n]+)$/;

/**
 * Parse a SHA256SUMS file into Map(file name -> lowercase hex digest).
 * Throws on any line that is not in that format, or on a name listed twice with different digests.
 */
export function parseChecksums(text) {
  const sums = new Map();
  for (const raw of String(text).split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line === '') continue;
    const match = CHECKSUM_LINE.exec(line);
    if (!match) throw new Error('malformed checksum line');
    const [, digest, name] = match;
    if (sums.has(name) && sums.get(name) !== digest) throw new Error('conflicting checksum lines');
    sums.set(name, digest);
  }
  return sums;
}

const MISMATCH_MESSAGE = (name) => `RemoteHub didn’t send the agent file ${name} to this computer. The file on this RemoteHub server isn’t the one that was published, so it may be damaged or changed. Download the release again, or run npm run build-agent, then try again.`;
const UNREADABLE_LIST_MESSAGE = (name) => `RemoteHub didn’t send the agent file ${name} to this computer. The list of published files on this RemoteHub server can’t be read. Download the release again, or run npm run build-agent, then try again.`;

/**
 * Read one helper build from HELPER_DIR and check it before anything is sent.
 *
 * Returns the bytes that were checked; the caller uploads exactly these bytes, so the file cannot
 * change between the check and the upload. Outcomes:
 *  - SHA256SUMS lists this build and the digest matches: returned, verified.
 *  - SHA256SUMS lists this build and the digest differs: HelperError('build-mismatch'), nothing sent.
 *  - SHA256SUMS exists but cannot be parsed or read: HelperError('build-mismatch'), nothing sent.
 *  - SHA256SUMS is missing, or does not list this build: returned, with a warning in the server log.
 *    That keeps builds made by hand with an older RemoteHub working; they are simply not confirmed.
 */
export async function readVerifiedHelperBuild(helperDir, name, log = () => {}) {
  let data;
  try {
    data = await fsp.readFile(path.join(helperDir, name));
  } catch {
    throw new HelperError('no-binary', `This RemoteHub server has no ${name} helper build.`);
  }
  let text = null;
  try {
    text = await fsp.readFile(path.join(helperDir, HELPER_CHECKSUMS_FILE), 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw new HelperError('build-mismatch', UNREADABLE_LIST_MESSAGE(name));
  }
  if (text === null) {
    log(`helper build ${name} is not confirmed: no ${HELPER_CHECKSUMS_FILE} in HELPER_DIR (run npm run build-agent, or publish one with the release)`);
    return data;
  }
  let sums;
  try {
    sums = parseChecksums(text);
  } catch {
    throw new HelperError('build-mismatch', UNREADABLE_LIST_MESSAGE(name));
  }
  const expected = sums.get(name);
  if (!expected) {
    log(`helper build ${name} is not confirmed: ${HELPER_CHECKSUMS_FILE} does not list it`);
    return data;
  }
  const actual = createHash('sha256').update(data).digest('hex');
  if (actual !== expected) {
    log(`helper build ${name} refused: its digest does not match ${HELPER_CHECKSUMS_FILE}`);
    throw new HelperError('build-mismatch', MISMATCH_MESSAGE(name));
  }
  return data;
}

/** POSIX single-quote a shell word. */
export function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

/** An error whose `message` is safe to show the user (no secrets, no raw paths of the server). */
export class HelperError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

/**
 * Short-lived single-use tokens. Only SHA-256 digests are stored; the raw token
 * lives in the deploy closure and in the helper's token file (which the helper
 * deletes on start).
 */
export function createHelperTokens({ ttlMs = HELPER_TOKEN_TTL_MS, now = Date.now } = {}) {
  const entries = new Map(); // digest -> expiresAt
  const digest = (token) => createHash('sha256').update(String(token)).digest('hex');
  const sweep = () => {
    const at = now();
    for (const [key, expiresAt] of entries) if (expiresAt <= at) entries.delete(key);
  };
  return {
    mint() {
      sweep();
      const token = randomBytes(32).toString('hex');
      entries.set(digest(token), now() + ttlMs);
      return token;
    },
    /** True exactly once per unexpired token; false for unknown, used or expired. */
    consume(token) {
      if (typeof token !== 'string' || !token) return false;
      const key = digest(token);
      const expiresAt = entries.get(key);
      entries.delete(key);
      return expiresAt !== undefined && now() < expiresAt;
    },
    invalidate(token) {
      if (typeof token === 'string') entries.delete(digest(token));
    },
    get size() {
      sweep();
      return entries.size;
    },
  };
}

// One registry per server process.
export const helperTokens = createHelperTokens();

/**
 * Remembers the folders the sweep kept, so a later start skips the scans for them.
 * It can only make the sweep keep MORE: an entry is consulted after every cheap
 * check and before any scan, and it is never a reason to remove anything.
 * An entry matches only the exact folder state it was recorded for (`signature`),
 * expires, and the map is bounded.
 */
export function createSweepKeepCache({ max = SWEEP_KEEP_CACHE_MAX, now = Date.now } = {}) {
  const entries = new Map(); // key -> { signature, reason, expiresAt }
  return {
    /** The reason the folder was kept, or null when there is no live entry for this exact state. */
    get(key, signature) {
      const entry = entries.get(key);
      if (!entry) return null;
      if (entry.signature !== signature || entry.expiresAt <= now()) {
        entries.delete(key);
        return null;
      }
      return entry.reason;
    },
    set(key, signature, reason, ttlMs) {
      const at = now();
      for (const [k, entry] of entries) if (entry.expiresAt <= at) entries.delete(k);
      entries.delete(key);
      entries.set(key, { signature, reason, expiresAt: at + ttlMs });
      while (entries.size > max) entries.delete(entries.keys().next().value);
    },
    forget(key) {
      entries.delete(key);
    },
    get size() {
      return entries.size;
    },
  };
}

// The only keep reasons that are remembered, with how long. Every other reason is
// re-checked on each start: those are host-wide or transient (unreadable folder,
// unavailable process list or link check, failed removal).
const REMEMBERED_KEEPS = {
  'in use': SWEEP_KEEP_IN_USE_MS,
  'in use (working directory)': SWEEP_KEEP_IN_USE_MS,
  'contains a link': SWEEP_KEEP_CONTENT_MS,
  'unexpected contents': SWEEP_KEEP_CONTENT_MS,
};

export const helperKeepCache = createSweepKeepCache();

/** What a folder looks like to the sweep: any change to these invalidates a remembered keep. */
const sweepSignature = (attrs) => [attrs.mode, attrs.uid, attrs.gid, attrs.size, attrs.mtime].join(':');

// ---- small promise wrappers over ssh2 -------------------------------------------

// The process list can be large on a busy host; past this it counts as unreadable.
const MAX_PS_BYTES = 8 * 1024 * 1024;

/** Run a command and collect stdout. Output beyond `maxBytes` rejects (never silently truncated). */
export function execText(conn, command, timeoutMs = HELPER_EXEC_TIMEOUT_MS, maxBytes = 4096) {
  return new Promise((resolve, reject) => {
    conn.exec(command, (err, stream) => {
      if (err) return reject(new HelperError('exec', 'The computer refused to run a command.'));
      let out = '';
      let tooLong = false;
      const timer = setTimeout(() => { try { stream.close(); } catch {} reject(new HelperError('exec', 'The computer did not answer in time.')); }, timeoutMs);
      stream.on('data', (chunk) => {
        if (tooLong) return;
        out += chunk;
        if (out.length > maxBytes) {
          tooLong = true;
          out = '';
        }
      });
      stream.stderr?.on('data', () => {});
      stream.on('close', () => {
        clearTimeout(timer);
        if (tooLong) reject(new HelperError('exec', 'The computer printed more output than expected.'));
        else resolve(out);
      });
    });
  });
}

export const sftpCall = (sftp, method, ...args) => new Promise((resolve, reject) => {
  sftp[method](...args, (err, value) => (err ? reject(err) : resolve(value)));
});
const isMissing = (err) => err?.code === 2 || err?.code === 'ENOENT';

export async function writeExclusive(sftp, remotePath, data, mode) {
  // 'wx' = O_CREAT|O_EXCL: never follows or reuses something already at the path.
  const handle = await sftpCall(sftp, 'open', remotePath, 'wx', { mode });
  try {
    // Keep several writes in flight: one round trip per chunk is slow over real links.
    let nextOffset = 0;
    const worker = async () => {
      while (nextOffset < data.length) {
        const offset = nextOffset;
        const length = Math.min(UPLOAD_CHUNK, data.length - offset);
        nextOffset += length;
        await new Promise((resolve, reject) => sftp.write(handle, data, offset, length, offset, (err) => (err ? reject(err) : resolve())));
      }
    };
    await Promise.all(Array.from({ length: UPLOAD_PARALLEL }, worker));
  } finally {
    await sftpCall(sftp, 'close', handle).catch(() => {});
  }
  // Some servers ignore the mode on open; set it explicitly.
  await sftpCall(sftp, 'chmod', remotePath, mode);
}

/**
 * Remove the helper's files and directory over SFTP; resolves true once the directory is confirmed gone.
 * `names` lists the files inside `dir`; the default is what a temporary helper creates.
 */
export async function removeHelperFiles(sftp, dir, names = ['session-token', 'remotehub-agent']) {
  for (const name of names) {
    await sftpCall(sftp, 'unlink', `${dir}/${name}`).catch(() => {});
  }
  await sftpCall(sftp, 'rmdir', dir).catch(() => {});
  try {
    await sftpCall(sftp, 'lstat', dir);
    return false;
  } catch (err) {
    return isMissing(err);
  }
}

/**
 * Lists the working directory of every process the host lets us see, one
 * `C <path>` line each, then `RH_CWD_OK`. Linux reads /proc/<pid>/cwd; elsewhere
 * (macOS) `lsof -d cwd`. A process of our own user whose cwd cannot be read prints
 * `RH_CWD_UNREADABLE`; no usable source prints `RH_CWD_NONE`. Either keeps every folder.
 */
export const CWD_COMMAND = [
  'if [ -L /proc/self/cwd ]; then',
  '  for p in /proc/[0-9]*; do',
  '    c=$(readlink "$p/cwd" 2>/dev/null) || {',
  // Zombies have no working directory; any other own process we cannot read is a doubt.
  // Processes of OTHER users (normally root) whose cwd we cannot read are skipped on
  // purpose (`[ -O "$p" ]`): helper folders are 0700 and owned by the SSH user, so only
  // that user or root can be inside one. The root-in-folder risk is accepted.
  '      if [ -d "$p" ] && [ -O "$p" ] && ! grep -q "^State:[[:space:]]*Z" "$p/status" 2>/dev/null; then echo RH_CWD_UNREADABLE; fi',
  '      continue',
  '    }',
  "    printf 'C %s\\n' \"$c\"",
  '  done',
  '  echo RH_CWD_OK',
  'elif command -v lsof >/dev/null 2>&1; then',
  '  out=$(lsof -nP -a -d cwd -u "$(id -u)" -Fn 2>/dev/null) || { echo RH_CWD_NONE; exit 0; }',
  "  printf '%s\\n' \"$out\" | sed -n 's/^n/C /p'",
  '  echo RH_CWD_OK',
  'else',
  '  echo RH_CWD_NONE',
  'fi',
].join('\n');

/** Any symlink or multiply-linked non-directory inside `dir`, never following links. */
export function linkCheckCommand(dir) {
  return `find -P ${shellQuote(dir)} -mindepth 1 \\( -type l -o \\( ! -type d -links +1 \\) \\) -print && echo RH_FIND_OK`;
}

/** @returns {string[]|null} process working directories, or null when they cannot all be read */
function parseCwds(output) {
  const lines = output.split('\n');
  if (!lines.includes('RH_CWD_OK') || lines.includes('RH_CWD_UNREADABLE') || lines.includes('RH_CWD_NONE')) return null;
  return lines.filter((line) => line.startsWith('C ')).map((line) => line.slice(2));
}

/**
 * Remove leftovers of earlier helpers that could not clean up (e.g. the SSH
 * connection dropped while the helper was SIGKILLed). A folder in `tmpBase` is
 * removed only if ALL of these hold:
 *  - its name is exactly `remotehub-helper-<16 hex>`;
 *  - lstat (never stat) says it is a real directory, not a symlink;
 *  - it is owned by the SSH user (uid from `id -u` on the host);
 *  - its mtime is older than `staleSecs` by the host's own clock;
 *  - its permissions are private (no group/other bits), as RemoteHub creates it;
 *  - no running process references a path inside it (`ps -ww -A -o args=`);
 *  - no process has its working directory inside it (CWD_COMMAND; if the
 *    working directories cannot be read, every folder is kept);
 *  - it contains only regular files, none of them a link of any kind: a symlink
 *    or a hard link (nlink > 1) inside keeps the folder (checked over SFTP and
 *    with `find -P`, which never follows links). Any subdirectory keeps it too.
 * Any doubt keeps the folder. Sweep errors never block a deploy.
 *
 * With `keeps` (a createSweepKeepCache) and `scope` (the host and SSH user), a folder
 * kept for a remembered reason in the same state is kept again without the process,
 * cwd or link scans. The cheap checks above still run first, and a changed folder
 * is re-checked in full.
 * @returns {Promise<{removed: string[], kept: {name: string, reason: string}[]}>}
 */
export async function sweepStaleHelpers({ conn, sftp, tmpBase = HELPER_TMP_BASE, staleSecs = HELPER_STALE_SECS, log = () => {}, keeps = null, scope = null }) {
  const result = { removed: [], kept: [] };
  // `entry` ({ key, signature }) is set for a per-folder check, so the keep can be remembered.
  const keep = (name, reason, entry = null) => {
    result.kept.push({ name, reason });
    const ttlMs = REMEMBERED_KEEPS[reason];
    if (entry && ttlMs) keeps.set(entry.key, entry.signature, reason, ttlMs);
  };
  const [uidText, nowText] = (await execText(conn, 'id -u; date +%s')).trim().split(/\s+/);
  const uid = Number(uidText);
  const hostNow = Number(nowText);
  if (!Number.isInteger(uid) || !Number.isInteger(hostNow)) throw new HelperError('sweep', 'Could not read the computer’s user or clock.');

  const listing = await sftpCall(sftp, 'readdir', tmpBase);
  const candidates = [];
  for (const { filename: name } of listing) {
    if (!HELPER_DIR_NAME.test(name)) continue;
    const dir = `${tmpBase}/${name}`;
    // Fresh lstat (readdir attrs can be stale); lstat never follows a symlink.
    let attrs;
    try {
      attrs = await sftpCall(sftp, 'lstat', dir);
    } catch {
      continue;
    }
    if ((attrs.mode & S_IFMT) === S_IFLNK) { keep(name, 'symlink'); continue; }
    if ((attrs.mode & S_IFMT) !== S_IFDIR) { keep(name, 'not a directory'); continue; }
    if (attrs.uid !== uid) { keep(name, 'other owner'); continue; }
    if (hostNow - attrs.mtime < staleSecs) { keep(name, 'fresh'); continue; }
    if (attrs.mode & 0o077) { keep(name, 'shared permissions'); continue; }
    // Keyed by host, SSH user and the host's uid, so no two hosts or users share an entry.
    const key = keeps && scope ? [scope, uid, tmpBase, name].join('\u0000') : null;
    const signature = sweepSignature(attrs);
    const remembered = key ? keeps.get(key, signature) : null;
    if (remembered) { keep(name, remembered); continue; }
    candidates.push({ name, dir, entry: key ? { key, signature } : null });
  }
  // No candidate passed the name/owner/age/not-symlink/0700 checks (or was remembered
  // as kept): skip the process, working-directory and link scans entirely.
  if (!candidates.length) return result;

  // One process listing for all candidates. If it cannot be read, keep everything.
  const processes = await execText(conn, 'ps -ww -A -o args=', HELPER_EXEC_TIMEOUT_MS, MAX_PS_BYTES).catch(() => '');
  if (!processes.trim()) {
    for (const { name } of candidates) keep(name, 'process list unavailable');
    return result;
  }
  // Working directories: a shell sitting in the folder counts as in use.
  const cwds = parseCwds(await execText(conn, CWD_COMMAND, HELPER_EXEC_TIMEOUT_MS, MAX_PS_BYTES).catch(() => ''));
  if (!cwds) {
    for (const { name } of candidates) keep(name, 'working directories unavailable');
    return result;
  }
  for (const { name, dir, entry } of candidates) {
    if (processes.includes(`${dir}/`)) { keep(name, 'in use', entry); continue; }
    // macOS reports /private/tmp/... for /tmp/...: compare against both spellings.
    const real = await sftpCall(sftp, 'realpath', dir).catch(() => dir);
    const inside = (cwd) => [dir, real].some((d) => cwd === d || cwd.startsWith(`${d}/`));
    if (cwds.some(inside)) { keep(name, 'in use (working directory)', entry); continue; }
    let entries;
    try {
      entries = await sftpCall(sftp, 'readdir', dir);
    } catch {
      keep(name, 'unreadable');
      continue;
    }
    const children = entries.filter(({ filename }) => filename !== '.' && filename !== '..');
    const kinds = children.map(({ attrs }) => attrs.mode & S_IFMT);
    if (kinds.includes(S_IFLNK)) { keep(name, 'contains a link', entry); continue; }
    if (kinds.some((kind) => kind !== S_IFREG)) { keep(name, 'unexpected contents', entry); continue; }
    // SFTP attrs carry no link count: ask the host for hard links (and symlinks again).
    const links = await execText(conn, linkCheckCommand(dir)).catch(() => null);
    if (links === null || !links.split('\n').includes('RH_FIND_OK')) { keep(name, 'link check unavailable'); continue; }
    if (links.trim() !== 'RH_FIND_OK') { keep(name, 'contains a link', entry); continue; }
    try {
      for (const { filename } of children) await sftpCall(sftp, 'unlink', `${dir}/${filename}`);
      await sftpCall(sftp, 'rmdir', dir);
      result.removed.push(name);
      if (entry) keeps.forget(entry.key);
    } catch {
      keep(name, 'could not remove');
    }
  }
  if (result.removed.length) log(`swept ${result.removed.length} stale temporary helper folder(s)`);
  return result;
}

/**
 * Deploy and start a temporary helper.
 * @returns {Promise<object>} handle: { platform, dir, open, readToken, onExit, stop }
 */
export async function deployHelper({ conn, sftp, helperDir, root, tokens = helperTokens, log = () => {}, tmpBase = HELPER_TMP_BASE, ttlSecs = HELPER_TTL_SECS, sweep = {}, sweepCache = helperKeepCache, sweepScope = null }) {
  if (!helperDir) throw new HelperError('disabled', 'Temporary connections are not set up on this RemoteHub server.');
  const platform = parsePlatform(await execText(conn, 'uname -sm'));
  if (!platform) throw new HelperError('unsupported', 'A temporary connection isn\u2019t available for this computer\u2019s system yet. It works on Linux and Mac computers.');
  // Checked before anything is created on the computer: a refused build uploads nothing.
  const build = await readVerifiedHelperBuild(helperDir, helperBinaryName(platform), log);
  try {
    await sweepStaleHelpers({ conn, sftp, tmpBase, log, keeps: sweepCache, scope: sweepScope, ...sweep });
  } catch {
    log('stale temporary helper sweep skipped');
  }

  const dir = `${tmpBase}/${HELPER_DIR_PREFIX}${randomBytes(8).toString('hex')}`;
  const exe = `${dir}/remotehub-agent`;
  const tokenPath = `${dir}/session-token`;
  let token = null;
  let created = false;
  const abort = async (error) => {
    tokens.invalidate(token);
    token = null;
    const cleaned = created ? await removeHelperFiles(sftp, dir).catch(() => false) : true;
    log(`temporary helper deploy failed (${error.code || 'error'}); cleanup ${cleaned ? 'confirmed' : 'incomplete'}`);
    if (error instanceof HelperError) {
      error.cleaned = cleaned;
      throw error;
    }
    throw new HelperError('deploy', 'Could not upload the temporary connection to the computer.', { cleaned });
  };

  let channel;
  try {
    await sftpCall(sftp, 'mkdir', dir, { mode: 0o700 }); // fails if the name exists
    created = true;
    const attrs = await sftpCall(sftp, 'lstat', dir);
    if (!attrs.isDirectory?.() && (attrs.mode & 0o170000) !== 0o040000) throw new HelperError('deploy', 'The helper directory could not be created safely.');
    await sftpCall(sftp, 'chmod', dir, 0o700);
    await writeExclusive(sftp, exe, build, 0o700);
    token = tokens.mint();
    await writeExclusive(sftp, tokenPath, Buffer.from(`${token}\n`), 0o600);
    const command = [
      'exec', shellQuote(exe), '--mode', 'temporary', '--root', shellQuote(root),
      '--helper-token-file', shellQuote(tokenPath), '--helper-cleanup', '--helper-ttl', String(ttlSecs),
    ].join(' ');
    channel = await new Promise((resolve, reject) => conn.exec(command, (err, stream) => (err ? reject(new HelperError('exec', 'The computer refused to start the temporary connection.')) : resolve(stream))));
  } catch (error) {
    return abort(error);
  }
  log(`temporary helper started (${platform.os}-${platform.arch})`);

  let exited = false;
  let exitCode = null;
  let stderrTail = '';
  const exitWaiters = [];
  channel.stderr?.on('data', (chunk) => { stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL); });
  channel.on('exit', (code) => { exitCode = code; });
  channel.on('close', () => {
    exited = true;
    for (const waiter of exitWaiters.splice(0)) waiter();
  });
  const whenExited = () => (exited ? Promise.resolve() : new Promise((resolve) => exitWaiters.push(resolve)));
  let opened = false;
  let stopping = null;

  return {
    platform,
    dir,
    /** One-shot: the helper's control channel. */
    open(done) {
      if (opened || exited) return done(new Error('the temporary connection has ended'));
      opened = true;
      done(null, channel);
    },
    /** Redeem the single-use token for the hello; fails if expired or already used. */
    readToken(done) {
      if (!token || !tokens.consume(token)) return done(new Error('helper token expired or already used'));
      done(null, token);
    },
    onExit(callback) {
      whenExited().then(callback);
    },
    get exited() {
      return exited;
    },
    get stderrTail() {
      return stderrTail;
    },
    /** End the session, wait for the helper to exit, then confirm cleanup. */
    stop() {
      if (stopping) return stopping;
      stopping = (async () => {
        if (!exited) {
          try { channel.end(); } catch {}
          let timer;
          await Promise.race([whenExited(), new Promise((resolve) => { timer = setTimeout(resolve, HELPER_STOP_TIMEOUT_MS); })]);
          clearTimeout(timer);
          if (!exited) {
            try { channel.signal?.('KILL'); } catch {}
            try { channel.close(); } catch {}
          }
        }
        tokens.invalidate(token);
        token = null;
        const cleaned = await removeHelperFiles(sftp, dir).catch(() => false);
        log(`temporary helper stopped${exitCode === null ? '' : ` (exit ${exitCode})`}; cleanup ${cleaned ? 'confirmed' : 'incomplete'}`);
        return { cleaned, exitCode };
      })();
      return stopping;
    },
  };
}
