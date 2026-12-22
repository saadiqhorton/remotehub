import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CWD_COMMAND, helperTokens } from '../server/helper-deploy.js';
import { assertNoSecrets, HOME, row, sleep, startHelperFixture, waitFor } from './helpers/helper-fixture.js';

// SAA-299 end to end: see test/helpers/helper-fixture.js for the production FileSession,
// the real server and the scripted host.

test('temporary helper: deploy, live updates marked as helper, then stop removes it and reuse fails', { timeout: 60_000 }, async () => {
  // This helper does not delete itself, so RemoteHub's own SFTP cleanup is what is proven.
  const fixture = await startHelperFixture({ selfClean: false });
  const { session, ssh } = fixture;
  try {
    await waitFor(() => session.helper.available && session.state === 'ready' && !session.pending, 'helper offered');
    assert.equal(session.helperButton.hidden, false);
    assert.equal(session.helperButton.textContent, 'Start a temporary connection for this visit');
    await waitFor(() => session.watchRequested === HOME, 'watch requested');

    session.toggleHelper();
    await waitFor(() => session.livePath === HOME && session.liveSource === 'helper', 'live through the helper');
    const [helper] = fixture.helpers;
    // Upload shape: private dir, private binary, private single-use token file.
    assert.match(helper.dir, /^\/tmp\/remotehub-helper-[0-9a-f]{16}$/);
    assert.deepEqual(helper.snapshot, { dirMode: 0o700, binaryMode: 0o700, tokenMode: 0o600 });
    assert.equal(fixture.remoteTree.get(`${helper.dir}/remotehub-agent`).size, 70_000);
    assert.equal(fixture.remoteTree.has(`${helper.dir}/session-token`), false, 'token file gone once read');
    assert.deepEqual(helper.requests.slice(0, 2), ['hello', 'watchDirectory']);
    assert.ok(!ssh.events.execs.some((command) => command.includes(helper.token)), 'token never on a command line');

    // Visibly distinguished from a persistent agent.
    assert.equal(session.liveBadge.hidden, false);
    assert.equal(session.liveBadge.textContent, 'Live \u00b7 temporary connection for this visit');
    assert.equal(session.liveBadge.className, 'files-live files-live-helper');
    assert.equal(session.helperChip.hidden, false);
    assert.equal(session.helperChip.textContent, 'Temporary connection for this visit \u00b7 linux-x86_64');
    assert.equal(session.helperButton.textContent, 'Stop the temporary connection');
    assert.equal(session.pollTimer, null, 'no polling while the helper is live');

    // SAA-300: the host's live status shows the helper and the capability it adds.
    const liveReports = () => [...fixture.env.app.hostStatus.hosts.values()].flatMap((reports) => [...reports.values()]);
    assert.deepEqual(liveReports().map((report) => [report.source, report.mode, report.capabilities.files.watch]), [['helper', 'temporary', true]]);

    // Enhanced capability: a change on the host shows up from one event.
    await sleep(300);
    await waitFor(() => !session.pending, 'catch-up re-list');
    fixture.remoteTree.set(`${HOME}/from-helper.txt`, { type: 'file', mode: 0o644, size: 2, mtime: 1700000900, content: Buffer.from('hi') });
    helper.emit({ event: 'filesystemEvent', watchId: 1, change: 'create', path: `${HOME}/from-helper.txt` });
    await waitFor(() => row(session, 'from-helper.txt') && !session.pending, 'helper event refreshes the listing');

    // The token was single-use: redeeming it again fails.
    assert.equal(helperTokens.consume(helper.token), false);

    // Normal close of the helper from the UI.
    session.toggleHelper();
    await waitFor(() => session.helper.state === 'stopped', 'helper stopped');
    assert.deepEqual(liveReports(), [], 'stopping the helper withdraws its capability');
    assert.equal(helper.eof, true, 'helper got EOF (session ended)');
    assert.deepEqual(fixture.leftovers(helper.dir), [], 'binary and directory removed by RemoteHub');
    assert.ok(ssh.events.sftp.rmdirs.includes(helper.dir));
    assert.match(session.notice, /stopped and removed from the computer/);
    assert.equal(session.livePath, null);
    assert.equal(session.helperChip.hidden, true);
    assert.equal(session.helperButton.textContent, 'Start a temporary connection for this visit');
    await waitFor(() => session.pollTimer !== null, 'polling resumes');
    assertNoSecrets(fixture);
  } finally {
    await fixture.stop();
  }
});

test('closing Files stops a running helper; nothing persists on the host', { timeout: 60_000 }, async () => {
  const fixture = await startHelperFixture({ selfClean: true });
  const { session } = fixture;
  try {
    await waitFor(() => session.helper.available && session.state === 'ready' && !session.pending, 'helper offered');
    session.toggleHelper();
    await waitFor(() => session.liveSource === 'helper', 'live through the helper');
    const [helper] = fixture.helpers;
    session.dispose();
    fixture.session = null;
    await waitFor(() => helper.eof && helper.exitCode === 0, 'helper told to exit on close');
    await waitFor(() => fixture.leftovers(helper.dir).length === 0, 'helper files removed');
    assert.equal(fixture.env.app.hostStatus.hosts.size, 0, 'closing Files withdraws the helper from host status');
    assert.equal(helperTokens.consume(helper.token), false, 'token invalid after the session');
    assertNoSecrets(fixture);
  } finally {
    await fixture.stop();
  }
});

test('closing Files removes a helper that cannot remove itself: RemoteHub stops it before the SSH connection ends', { timeout: 60_000 }, async () => {
  // SAA-318: teardown must stop the helper over SFTP while the connection is still open.
  // A helper that does not delete its own files is the case only RemoteHub can clean up.
  const fixture = await startHelperFixture({ selfClean: false });
  const { session } = fixture;
  try {
    await waitFor(() => session.helper.available && session.state === 'ready' && !session.pending, 'helper offered');
    session.toggleHelper();
    await waitFor(() => session.liveSource === 'helper', 'live through the helper');
    const [helper] = fixture.helpers;
    session.dispose();
    fixture.session = null;
    await waitFor(() => helper.eof && helper.exitCode === 0, 'helper told to exit on close');
    await waitFor(() => fixture.leftovers(helper.dir).length === 0, 'RemoteHub removed the helper files');
    assert.equal(helperTokens.consume(helper.token), false, 'token invalid after the session');
    assertNoSecrets(fixture);
  } finally {
    await fixture.stop();
  }
});

test('an SSH drop while a helper runs ends it and removes its files; the token is gone', { timeout: 60_000 }, async () => {
  // SAA-318: the SSH connection fails under a live helper. The exec channel closes, the
  // helper sees EOF and removes itself (selfClean), and RemoteHub never reuses the token.
  const fixture = await startHelperFixture({ selfClean: true });
  const { session, ssh } = fixture;
  try {
    await waitFor(() => session.helper.available && session.state === 'ready' && !session.pending, 'helper offered');
    session.toggleHelper();
    await waitFor(() => session.liveSource === 'helper', 'live through the helper');
    const [helper] = fixture.helpers;
    ssh.closeClients();
    await waitFor(() => helper.eof && helper.exitCode === 0, 'helper saw the channel end');
    await waitFor(() => fixture.leftovers(helper.dir).length === 0, 'helper files removed after the SSH drop');
    assert.equal(helperTokens.consume(helper.token), false, 'token invalid after the SSH drop');
    assertNoSecrets(fixture);
  } finally {
    await fixture.stop();
  }
});

test('failures: unsupported OS uploads nothing; a refused helper is still cleaned up', { timeout: 60_000 }, async () => {
  const unsupported = await startHelperFixture({ uname: 'Windows_NT x86_64' });
  try {
    const { session, ssh } = unsupported;
    await waitFor(() => session.helper.available && session.state === 'ready' && !session.pending, 'helper offered');
    session.toggleHelper();
    await waitFor(() => session.helper.state === 'failed', 'deploy failed');
    assert.match(session.notice, /Temporary connection couldn’t start: A temporary connection isn’t available for this computer/);
    assert.deepEqual(ssh.events.execs, ['uname -sm']);
    assert.ok(!ssh.events.sftp.mkdirs.some((dir) => dir.startsWith('/tmp/')), 'nothing uploaded');
    assert.equal(session.helperButton.textContent, 'Start a temporary connection for this visit', 'can retry');
  } finally {
    await unsupported.stop();
  }

  // The helper refuses the session (as if handed a stale token) and exits without
  // deleting itself: RemoteHub still removes everything it uploaded.
  const refused = await startHelperFixture({ selfClean: false, expectToken: 'f'.repeat(64) });
  try {
    const { session } = refused;
    await waitFor(() => session.helper.available && session.state === 'ready' && !session.pending, 'helper offered');
    session.toggleHelper();
    await waitFor(() => session.helper.state === 'stopped', 'refused helper stopped');
    const [helper] = refused.helpers;
    assert.equal(helper.exitCode, 3);
    assert.deepEqual(refused.leftovers(helper.dir), [], 'cleanup attempted and confirmed after failure');
    assert.equal(session.livePath, null, 'never went live');
    assertNoSecrets(refused);
  } finally {
    await refused.stop();
  }
});

test('before deploying, stale own helper folders are swept; fresh, in-use, cwd-in-use, linked, foreign and symlinked ones are kept', { timeout: 60_000 }, async () => {
  const NOW = 1700010000;
  const dir = (c) => `/tmp/remotehub-helper-${c.repeat(16)}`;
  const folder = (mtime, uid = 1000) => ({ type: 'dir', mode: 0o700, uid, mtime, atime: mtime });
  const file = (uid = 1000) => ({ type: 'file', mode: 0o700, uid, size: 4, mtime: NOW - 9000, content: Buffer.from('bin!') });
  const fixture = await startHelperFixture({
    hostNow: NOW,
    ps: `sshd: tester\n${dir('3')}/remotehub-agent --mode temporary --root /home/tester\n`,
    cwd: `C /home/tester\nC ${dir('6')}\nRH_CWD_OK\n`,
    hardlinks: [`${dir('8')}/remotehub-agent`],
    extraEntries: [
      [dir('1'), folder(NOW - 2 * 3600)], [`${dir('1')}/remotehub-agent`, file()], // stale, own, idle
      [dir('2'), folder(NOW - 600)], [`${dir('2')}/remotehub-agent`, file()], // fresh
      [dir('3'), folder(NOW - 3 * 3600)], [`${dir('3')}/remotehub-agent`, file()], // in use
      [dir('4'), folder(NOW - 3 * 3600, 0)], [`${dir('4')}/remotehub-agent`, file(0)], // other owner
      [dir('5'), { type: 'symlink', target: `${HOME}/documents`, mode: 0o777, mtime: NOW - 3 * 3600 }], // symlink
      [dir('6'), folder(NOW - 3 * 3600)], [`${dir('6')}/remotehub-agent`, file()], // a shell's working directory
      [dir('7'), folder(NOW - 3 * 3600)], [`${dir('7')}/remotehub-agent`, file()], // contains a symlink
      [`${dir('7')}/escape`, { type: 'symlink', target: `${HOME}/documents`, mode: 0o777, mtime: NOW - 9000 }],
      [dir('8'), folder(NOW - 3 * 3600)], [`${dir('8')}/remotehub-agent`, file()], // contains a hard link
    ],
  });
  const { session, ssh } = fixture;
  try {
    await waitFor(() => session.helper.available && session.state === 'ready' && !session.pending, 'helper offered');
    session.toggleHelper();
    await waitFor(() => session.liveSource === 'helper', 'live through the helper');
    const tree = fixture.remoteTree;
    assert.equal(tree.has(dir('1')), false, 'stale folder swept');
    assert.ok(tree.has(`${HOME}/documents`), 'symlink target untouched');
    assert.equal(tree.get(`${dir('7')}/escape`)?.type, 'symlink', 'link inside a kept folder untouched');
    for (const c of ['2', '3', '4', '6', '7', '8']) assert.ok(tree.has(`${dir(c)}/remotehub-agent`), `${dir(c)} kept`);
    assert.equal(tree.get(dir('5'))?.type, 'symlink', 'symlinked folder kept');
    assert.ok(!ssh.events.sftp.opendirPaths.includes(dir('5')), 'symlinked folder never listed');
    assert.ok(!ssh.events.sftp.removes.some((p) => ['2', '3', '4', '6', '7', '8'].some((c) => p.startsWith(dir(c)))));
    assert.deepEqual(ssh.events.sftp.rmdirs, [dir('1')], 'only the stale folder removed before deploy');
    // The sweep ran before the new helper was uploaded.
    const order = ssh.events.execs;
    assert.ok(order.indexOf('ps -ww -A -o args=') < order.findIndex((c) => c.startsWith('exec ')));
    assert.ok(fixture.logs.some((line) => line.includes('swept 1 stale temporary helper folder(s)')));
  } finally {
    await fixture.stop();
  }
});

test('a second temporary connection on the same host keeps a leftover folder without rescanning it (SAA-339 wiring)', { timeout: 60_000 }, async () => {
  // The sweep's keep memory must reach the production path: sftp-bridge builds the
  // scope, deployHelper passes it on. Without it every start re-runs the process and
  // working-directory scans for the same kept folder.
  const NOW = 1700010000;
  const leftover = `/tmp/remotehub-helper-${'1'.repeat(16)}`;
  const fixture = await startHelperFixture({
    hostNow: NOW,
    ps: `sshd: tester\n${leftover}/remotehub-agent --mode temporary --root /home/tester\n`, // in use: kept
    extraEntries: [
      [leftover, { type: 'dir', mode: 0o700, uid: 1000, mtime: NOW - 3 * 3600, atime: NOW - 3 * 3600 }],
      [`${leftover}/remotehub-agent`, { type: 'file', mode: 0o700, uid: 1000, size: 4, mtime: NOW - 9000, content: Buffer.from('bin!') }],
    ],
  });
  const { session, ssh } = fixture;
  const scans = () => ({
    ps: ssh.events.execs.filter((c) => c === 'ps -ww -A -o args=').length,
    cwd: ssh.events.execs.filter((c) => c === CWD_COMMAND).length,
  });
  try {
    await waitFor(() => session.helper.available && session.state === 'ready' && !session.pending, 'helper offered');
    session.toggleHelper();
    await waitFor(() => session.liveSource === 'helper', 'first temporary connection live');
    assert.deepEqual(scans(), { ps: 1, cwd: 1 }, 'first start scans the leftover once');
    assert.ok(fixture.remoteTree.has(`${leftover}/remotehub-agent`), 'leftover kept on first start');

    session.toggleHelper();
    await waitFor(() => session.helper.state === 'stopped', 'first temporary connection stopped');
    session.toggleHelper();
    await waitFor(() => session.liveSource === 'helper' && fixture.helpers.length === 2, 'second temporary connection live');

    assert.deepEqual(scans(), { ps: 1, cwd: 1 }, 'second start does not rescan the kept folder');
    assert.ok(fixture.remoteTree.has(`${leftover}/remotehub-agent`), 'leftover still kept on second start');
    assert.ok(!ssh.events.sftp.rmdirs.includes(leftover), 'leftover never removed');
    assert.ok(!ssh.events.sftp.opendirPaths.includes(leftover), 'leftover never listed on second start');
  } finally {
    await fixture.stop();
  }
});
