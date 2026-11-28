/**
 * G1 correction 01: cross-process serialisation of the count→create span.
 * G1 correction 03 item 1: the stale-lock steal must never take a LIVE
 * holder's lock — the guarded section can legitimately outlast any fixed
 * mtime window (the create's Retry-After budget alone is 120 s).
 *
 * A per-(caller, route) exclusive lock file under the pi-orch state dir is
 * held ONLY across the count and the create POST (the correction's rule),
 * with a bounded wait and a clear error on lock timeout. The holder records
 * its PID and token in the file. A lock is stolen only when the recorded
 * holder PID is DEAD (`process.kill(pid, 0)` → ESRCH); a LIVE holder is never
 * stolen from, however old its lock looks. The age rule ("presumed wedged")
 * applies only to a lock whose holder PID cannot be read, and its ceiling is
 * derived from the transport's worst-case guarded duration — every attempt's
 * request timeout, the Retry-After budget and the fixed sleeps — plus a margin
 * (audit pi-orch#4). A genuinely wedged live lock is cleared by hand; the
 * timeout message names the file. It never spans a --wait-for-slot wait — the
 * wait happens OUTSIDE the lock and the next attempt re-counts under a fresh
 * lock.
 */

import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, unlinkSync, writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const POLL_MS = 25;
/** Margin over the transport's guarded-request ceiling (worst case + retry budget). */
export const ROUTE_LOCK_STALE_MARGIN_MS = 30_000;
/**
 * Fallback age ceiling when the transport does not expose one, and the value
 * documented for the defaults: `maxAttempts * requestTimeoutMs + maxTotalWaitMs
 * + fixed retry sleeps + margin` = 3 × 30 s + 120 s + 2 × 0.5 s + 30 s. The age
 * rule is a last resort for a lock whose holder PID cannot be read; a LIVE
 * holder is never stolen from, whatever its age (audit pi-orch#4).
 */
export const ROUTE_LOCK_STALE_DEFAULT_CEILING_MS =
  3 * 30_000 + 120_000 + 2 * 500 + ROUTE_LOCK_STALE_MARGIN_MS;

export class RouteLockTimeoutError extends Error {
  readonly code = 'ROUTE_LOCK_TIMEOUT';
  readonly key: string;
  readonly lockPath: string;
  readonly waitedMs: number;

  constructor(key: string, lockPath: string, waitedMs: number) {
    super(`pi-orch: another spawn of this caller on the same route holds the route lock (${Math.round(waitedMs / 100) / 10}s wait; key ${key}). If this repeats with nothing running, remove the stale lock file ${lockPath}`);
    this.name = 'RouteLockTimeoutError';
    this.key = key;
    this.lockPath = lockPath;
    this.waitedMs = waitedMs;
  }
}

export function routeLockPath(dir: string, key: string): string {
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 24);
  return join(dir, `route-${digest}.lock`);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else — treat as alive.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function withRouteLock<T>(
  options: { dir: string; key: string; timeoutMs: number; staleMs?: number },
  fn: () => Promise<T>,
): Promise<T> {
  const { dir, key, timeoutMs } = options;
  const staleMs = options.staleMs ?? ROUTE_LOCK_STALE_DEFAULT_CEILING_MS;
  mkdirSync(dir, { recursive: true });
  const path = routeLockPath(dir, key);
  const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}-${process.pid}`;
  const started = Date.now();
  let fd: number | undefined;
  for (;;) {
    try {
      fd = openSync(path, 'wx');
      writeFileSync(fd, `${JSON.stringify({ token, pid: process.pid, at: new Date().toISOString(), key })}\n`);
      break;
    } catch (error) {
      if (fd !== undefined) { try { closeSync(fd); } catch { /* already closed */ } fd = undefined; }
      const code = (error as { code?: string }).code;
      if (code !== 'EEXIST') throw error;
      // Steal only from a DEAD holder — never from a live one, whatever its
      // age (audit pi-orch#4: the guarded section can legitimately outlast any
      // fixed window, and ageing a live holder's lock out is how two processes
      // end up counting and creating at once). The age rule applies only when
      // the holder PID cannot be read, and its ceiling covers the transport's
      // real worst case; a genuinely wedged LIVE lock is cleared by hand.
      let stolen = false;
      let holderPid: number | undefined;
      try {
        const holder = JSON.parse(readFileSync(path, 'utf8')) as { pid?: number };
        if (typeof holder.pid === 'number') holderPid = holder.pid;
      } catch { /* unreadable file: fall through to the age rule */ }
      if (holderPid !== undefined) {
        if (!pidAlive(holderPid)) stolen = true;
      } else {
        try {
          const age = Date.now() - statSync(path).mtimeMs;
          if (age > staleMs) stolen = true;
        } catch { /* vanished already: retry immediately */ }
      }
      if (stolen) {
        rmSync(path, { force: true });
        continue;
      }
      if (Date.now() - started >= timeoutMs) {
        throw new RouteLockTimeoutError(key, path, Date.now() - started);
      }
      await new Promise<void>((resolve) => setTimeout(resolve, POLL_MS));
    }
  }
  try {
    return await fn();
  } finally {
    // Release only if we still own it (it may have been stolen and re-created).
    try {
      const current = readFileSync(path, 'utf8');
      if (current.includes(token)) unlinkSync(path);
    } catch { /* already gone */ }
  }
}
