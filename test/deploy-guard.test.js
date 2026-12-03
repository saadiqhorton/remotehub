import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// deploy/production.sh is the production gate: it decides whether `docker compose up` may
// touch the running stack. These cases drive the real script against throwaway repos with a
// stub `docker` first on PATH, so every refusal path, the exact deploy argv and exit-code
// propagation are asserted without Docker, a network, or the live stack.

const SCRIPT = fileURLToPath(new URL('../deploy/production.sh', import.meta.url));

function git(cwd, ...args) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, env: gitEnv() }, (error, stdout) => (error ? reject(error) : resolve(stdout.trim())));
  });
}

// A clean environment: the runner's global git config (init.defaultBranch, hooks, signing)
// must not decide what these repos look like.
function gitEnv(extra = {}) {
  return { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_TERMINAL_PROMPT: '0', ...extra };
}

async function run(cwd, script, { dockerExit = 0 } = {}) {
  const binDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-deploy-bin-'));
  const docker = path.join(binDir, 'docker');
  await fs.writeFile(docker, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$STUB_LOG"\nexit ${dockerExit}\n`, { mode: 0o755 });
  const logFile = path.join(binDir, 'calls');
  await fs.writeFile(logFile, '');
  const result = await new Promise((resolve) => {
    execFile('bash', [script], {
      cwd,
      env: gitEnv({ PATH: `${binDir}:/usr/bin:/bin`, STUB_LOG: logFile }),
    }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }));
  });
  const calls = (await fs.readFile(logFile, 'utf8')).split('\n').filter(Boolean);
  await fs.rm(binDir, { recursive: true, force: true });
  return { ...result, calls };
}

/** A bare origin plus a working clone of it, already on `main` with one commit. */
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-deploy-repo-'));
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  await git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  await git(root, 'clone', '-q', origin, work);
  await git(work, 'config', 'user.email', 'test@example.invalid');
  await git(work, 'config', 'user.name', 'Test');
  await fs.mkdir(path.join(work, 'deploy'), { recursive: true });
  await fs.copyFile(SCRIPT, path.join(work, 'deploy', 'production.sh'));
  await fs.writeFile(path.join(work, 'compose.yaml'), 'services: {}\n');
  await git(work, 'add', '-A');
  await git(work, 'commit', '-qm', 'init');
  await git(work, 'push', '-q', 'origin', 'main');
  return { root, origin, work, script: path.join(work, 'deploy', 'production.sh'), cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}

test('deploy guard: refuses anything that is not a clean, exact main, before Docker runs', async () => {
  const f = await fixture();
  const script = f.script;
  try {
    await git(f.work, 'checkout', '-qb', 'feature');
    let r = await run(f.work, script);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Refusing production deploy from branch feature/);
    assert.deepEqual(r.calls, [], 'docker never ran');

    await git(f.work, 'checkout', '-q', '--detach');
    r = await run(f.work, script);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /detached HEAD/);
    assert.deepEqual(r.calls, []);

    await git(f.work, 'checkout', '-q', 'main');
    await fs.appendFile(path.join(f.work, 'compose.yaml'), '# dirty\n');
    r = await run(f.work, script);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /dirty checkout/);
    assert.deepEqual(r.calls, []);
    await git(f.work, 'checkout', '-q', '--', 'compose.yaml');

    await fs.writeFile(path.join(f.work, 'untracked.txt'), 'x\n');
    r = await run(f.work, script);
    assert.equal(r.code, 1, 'an untracked file is also a dirty checkout');
    assert.deepEqual(r.calls, []);
    await fs.rm(path.join(f.work, 'untracked.txt'));
  } finally { await f.cleanup(); }
});

test('deploy guard: names the direction when main differs from origin, then deploys exact main', async () => {
  const f = await fixture();
  const script = f.script;
  try {
    const other = path.join(f.root, 'other');
    await git(f.root, 'clone', '-q', f.origin, other);
    await git(other, 'config', 'user.email', 'test@example.invalid');
    await git(other, 'config', 'user.name', 'Test');
    await fs.writeFile(path.join(other, 'new.txt'), 'x\n');
    await git(other, 'add', '-A');
    await git(other, 'commit', '-qm', 'advance');
    await git(other, 'push', '-q', 'origin', 'main');

    // Behind: fast-forward is the fix.
    let r = await run(f.work, script);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /1 commit\(s\) behind origin\/main/);
    assert.match(r.stderr, /git pull --ff-only origin main/);
    assert.deepEqual(r.calls, []);

    // Ahead: pushing or resetting is the fix, and "pull" would loop forever.
    await git(f.work, 'fetch', '-q', 'origin', 'main');
    await git(f.work, 'reset', '-q', '--hard', 'origin/main');
    await fs.writeFile(path.join(f.work, 'stray.txt'), 'x\n');
    await git(f.work, 'add', '-A');
    await git(f.work, 'commit', '-qm', 'stray');
    r = await run(f.work, script);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /1 commit\(s\) not on origin\/main/);
    assert.doesNotMatch(r.stderr, /git pull/);
    assert.deepEqual(r.calls, []);
    await git(f.work, 'reset', '-q', '--hard', 'origin/main');

    // Clean and exact: one Compose call with the pinned project, and its exit code is ours.
    r = await run(f.work, script);
    assert.equal(r.code, 0);
    assert.deepEqual(r.calls, ['compose -p remote-hub up --build --detach --wait']);
    r = await run(f.work, script, { dockerExit: 42 });
    assert.equal(r.code, 42, 'a failed deploy fails the script with the same code');
  } finally { await f.cleanup(); }
});

test('deploy guard: guards its own repository when invoked by path from another one', async () => {
  const f = await fixture();
  try {
    const decoy = path.join(f.root, 'decoy');
    await git(f.root, 'init', '-q', '-b', 'main', decoy);
    await git(decoy, 'config', 'user.email', 'test@example.invalid');
    await git(decoy, 'config', 'user.name', 'Test');
    await fs.writeFile(path.join(decoy, 'compose.yaml'), 'services: {}\n');
    await git(decoy, 'add', '-A');
    await git(decoy, 'commit', '-qm', 'decoy');

    const r = await run(decoy, path.join(f.work, 'deploy', 'production.sh'));
    assert.equal(r.code, 0, 'the clean main of the script\u2019s repo deploys despite the caller cwd');
    assert.deepEqual(r.calls, ['compose -p remote-hub up --build --detach --wait']);
  } finally { await f.cleanup(); }
});
