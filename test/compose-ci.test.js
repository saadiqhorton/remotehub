import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// deploy/compose-ci.yaml is the only overlay CI may use with compose.yaml. It must
// select a CI-only project and volume so `docker compose down -v` cannot touch
// Saadiq's live `remote-hub_remotehub-data` volume.

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PRODUCTION_PROJECT = 'remote-hub';
const PRODUCTION_VOLUME = 'remote-hub_remotehub-data';
const CI_PROJECT = 'remotehub-ci';
const CI_VOLUME = 'remotehub-ci_remotehub-data';

async function readRepo(...parts) {
  return fs.readFile(path.join(ROOT, ...parts), 'utf8');
}

test('compose.yaml pins the live production project and volume', async () => {
  const yaml = await readRepo('compose.yaml');
  assert.match(yaml, /^name:\s*remote-hub\s*$/m);
  assert.match(yaml, /^\s+name:\s*remote-hub_remotehub-data\s*$/m);
});

test('compose-ci overlay uses a CI-only project and volume, and never names the production volume', async () => {
  const yaml = await readRepo('deploy/compose-ci.yaml');
  assert.match(yaml, /^name:\s*remotehub-ci\s*$/m);
  assert.match(yaml, /^\s+name:\s*remotehub-ci_remotehub-data\s*$/m);
  assert.match(yaml, /host\.docker\.internal:host-gateway/);
  assert.doesNotMatch(yaml, /^\s+name:\s*remote-hub_remotehub-data\s*$/m);
});

test('README leads with Compose first-install; production.sh is the update guard', async () => {
  const readme = await readRepo('README.md');
  const firstInstall = readme.indexOf('docker compose up --build --detach --wait');
  const production = readme.indexOf('bash deploy/production.sh');
  const npmStartBlock = readme.indexOf('### Alternative: `npm start`');
  assert.ok(firstInstall >= 0, 'README must show the Compose first-install command');
  assert.ok(production > firstInstall, 'production.sh must not be the first Compose command');
  assert.ok(npmStartBlock > firstInstall, 'npm start must be documented as the alternative');
  assert.match(readme, /production-update guard, not the first-install command/);
  assert.match(readme, /`npm start` does not start guacd/);
});

test('compose-clean-install workflow proves a real VNC session on Ubuntu and never continue-on-error', async () => {
  const yml = await readRepo('.github/workflows/compose-clean-install.yml');
  assert.doesNotMatch(yml, /continue-on-error/);
  assert.doesNotMatch(yml, /self-hosted|ci-vm\.sh|windows-latest|macos-latest/);
  assert.match(yml, /runs-on:\s*ubuntu-latest/);
  assert.match(yml, /-p remotehub-ci/);
  assert.match(yml, /deploy\/compose-ci\.yaml/);
  assert.match(yml, /EXPECT_DESKTOP=real/);
  assert.match(yml, /DESKTOP_PROOF=saa351/);
  assert.match(yml, /DESKTOPS=vnc/);
  assert.match(yml, /VNC_ADDR=host\.docker\.internal/);
  assert.match(yml, /clean-install-browser\.mjs/);
  assert.match(yml, /Refusing docker compose down -v/);
  const upload = yml.match(/name: compose-clean-install\n\s+path: \|([\s\S]*?)if-no-files-found/)?.[1] ?? '';
  assert.match(upload, /compose-clean-install-diagnostics/);
  assert.doesNotMatch(upload, /ssh-server\.log/, 'upload only the sanitized diagnostics copy of ssh-server.log');
});

test('production.sh deploys the pinned project and does not load the CI overlay', async () => {
  const script = await readRepo('deploy/production.sh');
  assert.match(script, /docker compose -p remote-hub up --build --detach --wait/);
  assert.doesNotMatch(script, /compose-ci/);
});

test('merged CI compose config never attaches to the production volume', async (t) => {
  const env = { ...process.env };
  delete env.COMPOSE_PROJECT_NAME;
  delete env.COMPOSE_FILE;
  const result = await new Promise((resolve) => {
    execFile(
      'docker',
      ['compose', '-f', 'compose.yaml', '-f', 'deploy/compose-ci.yaml', 'config', '--format', 'json'],
      { cwd: ROOT, env },
      (error, stdout, stderr) => resolve({ error, stdout, stderr }),
    );
  });
  if (result.error?.code === 'ENOENT') {
    t.skip('docker is not installed in this environment');
    return;
  }
  if (result.error) {
    assert.fail(`docker compose config failed: ${result.stderr || result.error.message}`);
  }
  const config = JSON.parse(result.stdout);
  assert.equal(config.name, CI_PROJECT);
  assert.notEqual(config.name, PRODUCTION_PROJECT);
  const volume = config.volumes?.['remotehub-data'];
  assert.equal(volume?.name, CI_VOLUME);
  assert.notEqual(volume?.name, PRODUCTION_VOLUME);
  const rendered = JSON.stringify(config);
  assert.equal(rendered.includes(PRODUCTION_VOLUME), false, 'merged config must not mention the production volume');
});
