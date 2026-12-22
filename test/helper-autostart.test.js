import { test } from 'node:test';
import assert from 'node:assert/strict';
import { helperTokens } from '../server/helper-deploy.js';
import { httpClient, startTestApp } from './helpers/app-harness.js';
import { assertNoSecrets, HOME, sleep, startHelperFixture, waitFor } from './helpers/helper-fixture.js';

// SAA-336: per-host "start the temporary connection when Files opens". The browser only
// connects; the server decides. Every case runs the production FileSession against the real
// server and the scripted host from helper-fixture.js.

const DEPLOYS = (ssh) => ssh.events.execs.filter((command) => command === 'uname -sm').length;
// A loopback probe that cannot be answered is logged by the agent watch.
const probeFailures = (fixture) => fixture.logs.filter((line) => line.startsWith('agent watch unavailable')).length;
const ready = (session) => session.helper.available && session.state === 'ready' && !session.pending;

test('SAA-336 off by default: opening Files offers the button and starts nothing by itself', { timeout: 60_000 }, async () => {
  const fixture = await startHelperFixture({});
  const { session, ssh } = fixture;
  try {
    await waitFor(() => ready(session), 'files ready');
    await waitFor(() => session.watchRequested === HOME, 'watch requested');
    await sleep(400);
    assert.equal(session.helper.state, 'idle');
    assert.equal(DEPLOYS(ssh), 0, 'no temporary connection was uploaded');
    assert.equal(fixture.helpers.length, 0);
    assert.equal(session.helperButton.hidden, false);
    assert.equal(session.helperButton.textContent, 'Start a temporary connection for this visit');
  } finally {
    await fixture.stop();
  }
});

test('SAA-336 on: opening Files starts the temporary connection with no click, and closing Files removes it', { timeout: 60_000 }, async () => {
  // selfClean false: the helper cannot remove itself, so only RemoteHub's cleanup can pass.
  const fixture = await startHelperFixture({ selfClean: false, hostFields: { filesAutoHelper: true } });
  const { session, ssh } = fixture;
  try {
    await waitFor(() => session.liveSource === 'helper', 'live through a temporary connection nobody clicked');
    assert.equal(DEPLOYS(ssh), 1);
    assert.equal(session.helper.state, 'running');
    assert.equal(session.helperChip.hidden, false);
    const [helper] = fixture.helpers;
    // Same upload shape as the button: private directory, binary and single-use token.
    assert.deepEqual(helper.snapshot, { dirMode: 0o700, binaryMode: 0o700, tokenMode: 0o600 });
    assert.ok(!ssh.events.execs.some((command) => command.includes(helper.token)), 'token never on a command line');

    session.dispose();
    fixture.session = null;
    await waitFor(() => helper.eof && helper.exitCode === 0, 'helper told to exit on close');
    await waitFor(() => fixture.leftovers(helper.dir).length === 0, 'RemoteHub removed the helper files');
    assert.ok(ssh.events.sftp.rmdirs.includes(helper.dir));
    assert.equal(helperTokens.consume(helper.token), false, 'token invalid after Files closed');
    assertNoSecrets(fixture);
  } finally {
    await fixture.stop();
  }
});

test('SAA-336 on: a persistent agent that answers means no temporary connection, and the button stays hidden', { timeout: 60_000 }, async () => {
  const fixture = await startHelperFixture({ persistentAgent: true, hostFields: { filesAutoHelper: true } });
  const { session, ssh } = fixture;
  try {
    await waitFor(() => session.liveSource === 'agent', 'live through the persistent agent');
    await sleep(400);
    assert.equal(DEPLOYS(ssh), 0, 'nothing uploaded while the agent is connected');
    assert.equal(fixture.helpers.length, 0);
    assert.equal(session.helper.state, 'idle');
    assert.equal(session.helperButton.hidden, true, 'the button stays hidden while the installed agent is live');
    assert.deepEqual(fixture.env.app.hostStatus.reports(fixture.hostId).map((report) => [report.source, report.mode]), [['local', 'persistent']]);
  } finally {
    await fixture.stop();
  }
});

test('SAA-336 on: a persistent agent connected outbound (registered) means no temporary connection', { timeout: 60_000 }, async () => {
  const fixture = await startHelperFixture({ registeredAgent: true, hostFields: { filesAutoHelper: true } });
  const { session, ssh } = fixture;
  try {
    await waitFor(() => ready(session), 'files ready');
    await waitFor(() => session.watchRequested === HOME, 'watch requested');
    await sleep(400);
    assert.equal(DEPLOYS(ssh), 0);
    assert.equal(fixture.helpers.length, 0);
    assert.equal(session.helper.state, 'idle');
  } finally {
    await fixture.stop();
  }
});

test('SAA-336 on: a failed automatic start is not retried; the button still works afterwards', { timeout: 60_000 }, async () => {
  const fixture = await startHelperFixture({ uname: 'Windows_NT x86_64', hostFields: { filesAutoHelper: true } });
  const { session, ssh } = fixture;
  try {
    await waitFor(() => session.helper.state === 'failed', 'automatic start refused');
    // The reason must still be on screen once the first listing has landed.
    await waitFor(() => session.watchRequested === HOME && !session.pending && session.view === 'ready', 'first listing shown');
    await sleep(500);
    assert.match(session.notice, /Temporary connection couldn’t start: A temporary connection isn’t available for this computer/);
    assert.equal(DEPLOYS(ssh), 1, 'one attempt only');
    assert.equal(session.helper.state, 'failed');
    assert.equal(session.helperButton.textContent, 'Start a temporary connection for this visit', 'a user can still start it');
  } finally {
    await fixture.stop();
  }
});

test('SAA-336 on: Stop in this tab stays stopped, even when live updates are asked for again', { timeout: 60_000 }, async () => {
  const fixture = await startHelperFixture({ hostFields: { filesAutoHelper: true } });
  const { session, ssh } = fixture;
  try {
    await waitFor(() => session.liveSource === 'helper', 'started automatically');
    const before = probeFailures(fixture);
    session.toggleHelper();
    await waitFor(() => session.helper.state === 'stopped', 'stopped by the user');
    // Stopping re-asks the agent for live updates (a loopback probe). That probe must not
    // start the connection again on this tab.
    await waitFor(() => probeFailures(fixture) > before, 'live-update probe after Stop');
    await sleep(400);
    assert.equal(DEPLOYS(ssh), 1, 'no second upload');
    assert.equal(fixture.helpers.length, 1);
    assert.equal(session.helper.state, 'stopped');
    assert.equal(session.helperButton.textContent, 'Start a temporary connection for this visit');
  } finally {
    await fixture.stop();
  }
});

test('SAA-336 on: a new connection (reconnect or another tab) gets its own start, and never two running at once', { timeout: 60_000 }, async () => {
  const fixture = await startHelperFixture({ selfClean: false, hostFields: { filesAutoHelper: true } });
  const { session, ssh } = fixture;
  try {
    await waitFor(() => session.liveSource === 'helper', 'first connection started one');
    const [first] = fixture.helpers;
    session.dispose();
    fixture.session = null;
    await waitFor(() => first.eof && first.exitCode === 0 && fixture.leftovers(first.dir).length === 0, 'first connection cleaned up');

    const second = fixture.newSession();
    fixture.session = second;
    await waitFor(() => second.liveSource === 'helper', 'second connection started one');
    assert.equal(DEPLOYS(ssh), 2);
    assert.equal(fixture.helpers.filter((helper) => helper.exitCode === null).length, 1, 'only one temporary connection is running');
    assert.equal(fixture.helpers[0].exitCode, 0, 'the first one was removed before the second started');
  } finally {
    await fixture.stop();
  }
});

test('SAA-336 the setting is off by default, stored as sent, and an edit that omits it keeps the stored value', { timeout: 60_000 }, async () => {
  const t = await startTestApp();
  try {
    const client = httpClient(t.base, t.origin);
    await client.request('/api/auth/setup', { method: 'POST', body: { setupCode: t.app.setupCode, password: 'autostart-owner-pw' } });
    const created = await client.request('/api/hosts', { method: 'POST', body: { name: 'Lab', address: '127.0.0.1', port: 22, username: 'tester' } });
    assert.equal(created.status, 201);
    assert.equal(created.body.host.filesAutoHelper, false);
    const id = created.body.host.id;

    const on = await client.request(`/api/hosts/${id}`, { method: 'PUT', body: { name: 'Lab', address: '127.0.0.1', port: 22, username: 'tester', filesAutoHelper: true } });
    assert.equal(on.status, 200);
    assert.equal(on.body.host.filesAutoHelper, true);

    // The host dialog form and older clients leave the field out: the stored value stays.
    const renamed = await client.request(`/api/hosts/${id}`, { method: 'PUT', body: { name: 'Lab renamed', address: '127.0.0.1', port: 22, username: 'tester' } });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.host.filesAutoHelper, true);
    assert.equal(t.app.store.getHost(id).filesAutoHelper, true);

    const refused = await client.request(`/api/hosts/${id}`, { method: 'PUT', body: { name: 'Lab', address: '127.0.0.1', port: 22, username: 'tester', filesAutoHelper: 'yes' } });
    assert.equal(refused.status, 400);
    assert.equal(t.app.store.getHost(id).filesAutoHelper, true, 'a bad value changes nothing');

    const off = await client.request(`/api/hosts/${id}`, { method: 'PUT', body: { name: 'Lab', address: '127.0.0.1', port: 22, username: 'tester', filesAutoHelper: false } });
    assert.equal(off.body.host.filesAutoHelper, false);
    const listed = await client.request('/api/hosts');
    assert.equal(listed.body.hosts[0].filesAutoHelper, false);
  } finally {
    await t.stop();
  }
});
