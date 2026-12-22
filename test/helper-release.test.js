import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { CHECKSUMS_FILE, writeChecksums } from '../harness/build-agent.js';
import { parseChecksums } from '../server/helper-deploy.js';

// SAA-335: the release workflow publishes helper builds with SHA-256 checksums, and
// `npm run build-agent` writes the same SHA256SUMS next to a self-built folder.

const workflow = readFileSync(path.join('.github', 'workflows', 'helper-release.yml'), 'utf8');

test('the release workflow runs only on a version tag or a manual dispatch', () => {
  assert.match(workflow, /^on:\n {2}push:\n {4}tags:\n {6}- 'v\*\.\*\.\*'\n {2}workflow_dispatch:\n/m);
  assert.doesNotMatch(workflow, /pull_request|schedule:|branches:/);
});

test('the workflow starts with no permissions, and only the publish job may write', () => {
  assert.match(workflow, /^permissions: \{\}$/m, 'no token scope at the top level');
  const writes = workflow.match(/contents: write/g) || [];
  assert.equal(writes.length, 1, 'exactly one job asks for write');
  const publish = workflow.slice(workflow.indexOf('  publish:'));
  assert.match(publish, /permissions:\n {6}contents: write/, 'the write belongs to publish');
  assert.equal((workflow.match(/contents: read/g) || []).length, 2, 'both build jobs read only');
});

test('every third-party action is pinned to a full commit SHA with its version noted', () => {
  const uses = [...workflow.matchAll(/^\s*- uses: (\S+)(.*)$/gm)].map((m) => m[1]);
  assert.ok(uses.length >= 6, 'the workflow uses actions');
  for (const ref of uses) {
    assert.match(ref, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `${ref} is pinned to a 40-character commit SHA`);
  }
  for (const line of workflow.split('\n').filter((l) => /uses: /.test(l))) {
    assert.match(line, /# v\d/, `${line.trim()} notes its version`);
  }
});

test('the workflow builds exactly the four targets the server deploys, and checks them before publishing', () => {
  for (const target of ['linux-x86_64', 'linux-aarch64', 'macos-x86_64', 'macos-aarch64']) {
    assert.match(workflow, new RegExp(`--target ${target}`));
  }
  assert.doesNotMatch(workflow, /windows/i, 'no Windows target: the server cannot deploy one');
  assert.match(workflow, /sha256sum -c SHA256SUMS/);
  assert.match(workflow, /unexpected builds/, 'a build that is missing or extra stops the release');
});

test('build-agent writes SHA256SUMS in the format the server checks', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rh-checksums-'));
  try {
    const linux = Buffer.from('linux agent bytes');
    await writeFile(path.join(dir, 'remotehub-agent-linux-x86_64'), linux);
    await writeFile(path.join(dir, 'remotehub-agent-macos-aarch64'), Buffer.from('mac agent bytes'));
    await writeFile(path.join(dir, 'unrelated.txt'), 'not a build');
    assert.equal(await writeChecksums(dir), 2, 'only the known builds are listed');
    const text = await readFile(path.join(dir, CHECKSUMS_FILE), 'utf8');
    const sums = parseChecksums(text);
    assert.equal(sums.get('remotehub-agent-linux-x86_64'), createHash('sha256').update(linux).digest('hex'));
    assert.equal(sums.size, 2);
    assert.match(text, /^[0-9a-f]{64} {2}remotehub-agent-linux-x86_64$/m, 'two spaces, as sha256sum writes it');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
