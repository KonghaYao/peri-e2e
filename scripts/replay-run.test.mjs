import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkReplayTemp, prepareReplayRun } from './replay-run.mjs';
import { waitForMonitorStopWindow } from '../tests/replay-v2/monitor-stop-window.ts';

async function sandbox(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'peri-report-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('reject a Git ancestor of TMPDIR even behind a symlink or worktree pointer', async (t) => {
  const dir = await sandbox(t);
  const tmp = path.join(dir, 'checkout', 'tmp');
  await mkdir(tmp, { recursive: true });
  await writeFile(path.join(dir, 'checkout', '.git'), 'gitdir: elsewhere');
  await symlink(tmp, path.join(dir, 'link'));
  await assert.rejects(checkReplayTemp(tmp), /TMPDIR.*inside Git worktree/);
  await assert.rejects(checkReplayTemp(path.join(dir, 'link')), /TMPDIR.*inside Git worktree/);
});

function catalog(results, expectedStatus) {
  const script = fileURLToPath(new URL('./check-replay-catalog.mjs', import.meta.url));
  const args = results ? ['--results', results] : [];
  const child = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(child.status, expectedStatus, child.stderr || child.stdout);
  return JSON.parse(child.stdout);
}

test('one invocation covers every worker and stale passes cannot fill missing cases', async (t) => {
  const dir = await sandbox(t);
  const label = { PERI_E2E_REPLAY_INVOCATION: 'shared-label' };
  const run = await prepareReplayRun(dir, 'replay', label);
  const results = run.PERI_E2E_REPLAY_RESULTS;
  const ids = catalog(null, 0).executed;
  const proxy = {
    mode: 'replay', passed: true, finalized: true, upstreamCalls: 0,
    active: 0, pendingCleanup: 0, pendingDurable: 0, errors: [], missing: [],
  };
  const report = async (id, changes = {}) => {
    const dest = path.join(results, id);
    await mkdir(dest, { recursive: true });
    await writeFile(path.join(dest, 'report.json'), JSON.stringify({
      invocation: run.PERI_E2E_REPLAY_INVOCATION, attempt: run.PERI_E2E_REPLAY_ATTEMPT,
      id, mode: 'replay', status: 'passed', proxy, ...changes,
    }));
  };
  for (const id of ids) await report(id);
  assert.equal(catalog(results, 0).results.reports, ids.length);
  await report(ids[0], { status: 'running' });
  await report(ids[1], { proxy: { ...proxy, upstreamCalls: 1 } });
  await report(ids[2], { proxy: { ...proxy, finalized: false } });
  await rm(path.join(results, ids[3], 'report.json'));
  await report(ids[4], { proxy: { ...proxy, pendingCleanup: 1 } });
  await report(ids[5], { status: 'failed', proxy: { ...proxy, errors: [
    { code: 'binding_value_mismatch', details: { path: '/system/1/text', body: 'DO_NOT_LOG' } },
  ] } });
  const failed = catalog(results, 1);
  assert.ok(failed.errors.some((message) => message.includes('binding_value_mismatch /system/1/text')));
  assert.doesNotMatch(JSON.stringify(failed), /DO_NOT_LOG/);
  for (const id of ids.slice(0, 6)) assert.ok(failed.errors.some((message) => message.includes(id)));
  for (const id of ids.slice(0, 6)) await report(id);

  const retry = await prepareReplayRun(dir, 'replay', label);
  assert.notEqual(retry.PERI_E2E_REPLAY_ATTEMPT, run.PERI_E2E_REPLAY_ATTEMPT);
  await report(ids[0], { attempt: retry.PERI_E2E_REPLAY_ATTEMPT });
  const stale = catalog(results, 1);
  assert.equal(stale.errors.filter((message) => message.includes('不属于本次运行')).length, ids.length - 1);
});

test('missing result root is a structured gate failure', async (t) => {
  const dir = await sandbox(t);
  const missing = catalog(path.join(dir, 'missing'), 1);
  assert.equal(missing.passed, false);
  assert.equal(missing.results.reports, 0);
  assert.ok(missing.errors.some((message) => message.includes('replay-invocation.json')));
});

test('monitor stop uses the receipt as its origin and rechecks a late wakeup', async () => {
  let now = 10_990;
  const delays = [];
  const result = await waitForMonitorStopWindow(10_000, () => now, async (ms) => {
    delays.push(ms);
    now += ms + (delays.length === 1 ? 600 : 0);
  });
  assert.deepEqual(delays, [260, 400]);
  assert.equal(result.phaseMs, 250);
  assert.equal(result.waitedMs, 1260);
  const ready = await waitForMonitorStopWindow(10_000, () => now, async () => assert.fail('unnecessary delay'));
  assert.equal(ready.waitedMs, 0);
});

test('a missed monitor window fails explicitly instead of matching a reordered request', async () => {
  let now = 900;
  await assert.rejects(waitForMonitorStopWindow(0, () => now, async () => { now += 1000; }), /5 poll intervals/);
});
