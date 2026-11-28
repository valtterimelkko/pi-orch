import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { withRouteLock, routeLockPath, ROUTE_LOCK_STALE_DEFAULT_CEILING_MS, ROUTE_LOCK_STALE_MARGIN_MS } from '../src/route-lock.ts';
import { Transport } from '../src/transport.ts';

/**
 * G1 correction 03 item 1: the stale-lock steal must never take a LIVE
 * holder's lock. The guarded section can legitimately last longer than any
 * fixed mtime window (the create's Retry-After budget alone is 120 s), so a
 * lock is stolen only when the recorded holder PID is DEAD, or the lock is
 * older than a ceiling derived from the transport config (request timeout +
 * retry budget + margin). The holder records its PID and token in the file.
 */

function deadPid(): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn('sleep', ['30']);
    child.on('spawn', () => {
      child.kill('SIGKILL');
      child.on('exit', () => resolve(child.pid as number));
    });
  });
}

test('a LIVE holder keeps its lock even when its mtime is backdated past the stale window', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'piorch-lock3-'));
  let firstInside = false;
  let firstDone = false;
  let releaseFirst: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });

  const first = withRouteLock({ dir, key: 'route-a', timeoutMs: 5_000 }, async () => {
    firstInside = true;
    await gate;
    firstDone = true;
  });
  // Wait until the first holder is inside (lock file exists with its token).
  const lockPath = routeLockPath(dir, 'route-a');
  for (let i = 0; i < 200 && !firstInside; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(firstInside);
  // Backdate the LIVE holder's lock past the OLD 60 s window but well under
  // the new derived ceiling — the mtime alone must not trigger a steal.
  const past = new Date(Date.now() - 70_000);
  utimesSync(lockPath, past, past);

  // A second entrant must WAIT (timeout), never steal the live holder's lock.
  await assert.rejects(
    withRouteLock({ dir, key: 'route-a', timeoutMs: 400 }, async () => 'entered'),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'ROUTE_LOCK_TIMEOUT');
      return true;
    },
  );
  assert.equal(firstDone, false, 'the first holder is still inside — its lock was not stolen');
  releaseFirst?.();
  assert.equal(await first, undefined);
  assert.ok(firstDone);

  // After release, the route is free again.
  const result = await withRouteLock({ dir, key: 'route-a', timeoutMs: 5_000 }, async () => 'second-entered');
  assert.equal(result, 'second-entered');
});

test('a DEAD-PID lock is stolen at once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'piorch-lock3-'));
  const pid = await deadPid();
  const lockPath = routeLockPath(dir, 'route-b');
  // The exact on-disk shape the lock writes: token + holder pid.
  writeFileSync(lockPath, `${JSON.stringify({ token: 'dead-token', pid, at: new Date().toISOString(), key: 'route-b' })}\n`);
  const started = Date.now();
  let onDisk: { token: string; pid: number } | undefined;
  const result = await withRouteLock({ dir, key: 'route-b', timeoutMs: 800 }, async () => {
    // Read the lock INSIDE the held section (it is unlinked on release).
    onDisk = JSON.parse(readFileSync(routeLockPath(dir, 'route-b'), 'utf8')) as { token: string; pid: number };
    return 'stolen-and-entered';
  });
  assert.equal(result, 'stolen-and-entered');
  assert.ok(Date.now() - started < 700, `a dead-PID lock is stolen immediately (took ${Date.now() - started}ms)`);
  assert.ok(onDisk, 'the lock file existed while held');
  assert.notEqual(onDisk?.token, 'dead-token');
  assert.equal(onDisk?.pid, process.pid, 'the new holder recorded its own PID');
});

/**
 * Audit pi-orch#4 (secaudit 2026-11-27): the steal ceiling was arithmetically
 * lower than the guarded section's real worst case. The transport permits
 * maxAttempts requests of requestTimeoutMs each, plus the full Retry-After
 * budget, plus a fixed sleep between attempts; with the defaults that is
 * 3 × 30 s + 120 s + 2 × 0.5 s = 211 s of legitimate work — against a 150 s
 * ceiling. Age alone must therefore never take a LIVE holder's lock, and the
 * age ceiling itself must cover that worst case plus the margin.
 */

test('a LIVE holder is never age-stolen, however old its lock looks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'piorch-lock4-'));
  const lockPath = routeLockPath(dir, 'route-live-old');
  // The default ceiling's worst case is 241 s (211 s + 30 s margin); 300 s is
  // past it. A live PID still must not be stolen from: an operator clears a
  // genuinely wedged lock.
  writeFileSync(lockPath, `${JSON.stringify({ token: 'live-token', pid: process.pid, at: new Date().toISOString(), key: 'route-live-old' })}\n`);
  const backdated = new Date(Date.now() - 300_000);
  utimesSync(lockPath, backdated, backdated);
  await assert.rejects(
    withRouteLock({ dir, key: 'route-live-old', timeoutMs: 400 }, async () => 'entered'),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'ROUTE_LOCK_TIMEOUT');
      assert.match((error as Error).message, /remove the stale lock file/, 'the message names the manual escape hatch');
      return true;
    },
  );
});

test('the steal ceiling covers the guarded section worst case at the 30 s / 3 / 120 s defaults', async () => {
  const { guardedRequestCeilingMs } = new Transport({ socketPath: '/tmp/does-not-matter.sock', token: 'sk-test-FAKE' });
  // 3 attempts × 30 s + 120 s Retry-After budget + 2 × 500 ms retry sleeps.
  assert.equal(guardedRequestCeilingMs, 211_000);
  assert.equal(ROUTE_LOCK_STALE_DEFAULT_CEILING_MS, guardedRequestCeilingMs + ROUTE_LOCK_STALE_MARGIN_MS);
  assert.equal(ROUTE_LOCK_STALE_DEFAULT_CEILING_MS, 241_000);
  const custom = new Transport({ socketPath: '/tmp/does-not-matter.sock', token: 'sk-test-FAKE', requestTimeoutMs: 5_000, retry: { maxAttempts: 5, maxTotalWaitMs: 60_000 } });
  assert.equal(custom.guardedRequestCeilingMs, 5 * 5_000 + 60_000 + 4 * 500);
});

test('age alone steals only past the worst-case ceiling (an unreadable holder PID at 200 s vs 300 s)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'piorch-lock4-'));
  const lockPath = routeLockPath(dir, 'route-aged');
  writeFileSync(lockPath, 'not json: no readable holder pid\n');
  const young = new Date(Date.now() - 200_000); // inside 241 s: a legitimate holder may still be working
  utimesSync(lockPath, young, young);
  await assert.rejects(
    withRouteLock({ dir, key: 'route-aged', timeoutMs: 300 }, async () => 'entered'),
    (error: unknown) => (error as { code?: string }).code === 'ROUTE_LOCK_TIMEOUT',
  );
  const wedged = new Date(Date.now() - 300_000); // past 241 s: presumed wedged
  utimesSync(lockPath, wedged, wedged);
  const result = await withRouteLock({ dir, key: 'route-aged', timeoutMs: 2_000 }, async () => 'entered-after-ceiling');
  assert.equal(result, 'entered-after-ceiling');
});
