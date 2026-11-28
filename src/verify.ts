/**
 * C3b item 3 — `verify`: re-check the cheap facts of a child's completion
 * block against the filesystem.
 *
 * WHAT IS READ-ONLY, AND WHAT IS NOT (audit pi-orch#3):
 *   - the CLAIM CHECKS are read-only: git runs through an allow-list of
 *     read-only subcommands, spawned with argv arrays (never a shell), with
 *     executable repository config overridden and a scrubbed environment, so
 *     neither block content nor a target repository's config can inject
 *     anything; claimed files are only ever probed, never written;
 *   - the completion block is DATA: its claimed commits are checked where they
 *     claim to live, but they never choose the repository file claims are
 *     checked in (only the parent-supplied repo or the child's cwd does);
 *   - GATES and the parent-named `--rerun` are NOT read-only. Each is run by
 *     `/bin/bash -c` in the child's cwd with the caller's privileges, so it is
 *     arbitrary shell in the parent's context. Treat a GATES block as trusted,
 *     parent-authored text; the literal denylist in gates.ts is a courtesy
 *     against obvious mistakes, NOT a sandbox (and not a read-only boundary);
 *   - commands claimed by the child are recorded, never re-run automatically.
 *
 * Verdict precedence: any contradicted claim → `contradicted` (exit 20);
 * else any unverifiable claim (or nothing independently checkable) →
 * `unverifiable` (exit 21); else `verified` (exit 0).
 */

import { execFile } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

import type { CompletionBlock, CompletionParseError } from './completion.ts';
import { DEFAULT_GATE_TIMEOUT_MS, gateRefusal, outputTail, type Gate, type GateResult } from './gates.ts';

export interface VerifyInput {
  sessionId: string;
  runId?: string;
  /** Claimed commits must be reachable from this base (a ref/sha the parent names; the schema has no branch field). */
  since?: string;
  /** The ONE command verify may execute — the parent names it, verbatim. */
  rerun?: string;
  rerunTimeoutMs?: number;
  /** The child's cwd: default repo for filesChanged and cwd for --rerun. */
  cwd?: string;
  /** Explicit repo override for filesChanged resolution; must sit inside the verification root. */
  repo?: string;
  /** W2-g: the brief's GATES, re-run in the child's cwd; a red gate contradicts. */
  gates?: Gate[];
  gateTimeoutMs?: number;
}

export type { Gate, GateResult };

export type VerifyClaimResult = 'verified' | 'contradicted' | 'unverifiable' | 'recorded';

export interface VerifyClaim {
  kind: 'commit' | 'file' | 'command' | 'test' | 'status' | 'gate';
  claim: string;
  check: string;
  result: VerifyClaimResult;
  detail?: string;
}

export interface VerifyResult {
  sessionId: string;
  runId?: string;
  verdict: 'verified' | 'contradicted' | 'unverifiable';
  completionSource?: 'receipt' | 'session_surface';
  claims: VerifyClaim[];
  /** W2-g: one entry per gate when verify ran with a GATES block. */
  gates?: GateResult[];
  summary: string;
}

export interface CompletionLoad {
  block?: CompletionBlock;
  error?: CompletionParseError;
  source?: 'receipt' | 'session_surface';
}

export interface VerifyDeps {
  /** Read-only git: `-C <repo> <args...>`; rejects non-read-only subcommands. */
  git(args: string[], options: { repo: string; timeoutMs?: number }): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  fileExists(path: string): boolean;
  /** Runs the parent-named command via `bash -c` in the given cwd, bounded. */
  runCommand(command: string, options: { cwd: string; timeoutMs: number }): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut?: boolean }>;
}

const READ_ONLY_GIT = new Set([
  'cat-file', 'merge-base', 'diff-tree', 'log', 'rev-parse', 'ls-files', 'status', 'show', 'branch', 'tag', 'describe', 'shortlog',
]);

/**
 * Command-scoped safety config (audit pi-orch#2): repository-local config may
 * name executable helpers — `core.fsmonitor` is run by `git status`, hooks by
 * many commands — so every git invocation overrides them. The read-only
 * subcommand allow-list above prevents shell/argv injection; this prevents the
 * TARGET repository from making git execute something.
 */
export const GIT_SAFETY_ARGS: readonly string[] = [
  '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.pager=cat',
  '-c', 'core.editor=true',
];

/**
 * The environment verify gives git: an allow-list, so no inherited `GIT_*`
 * variable (GIT_CONFIG_COUNT/GIT_CONFIG_KEY_n, GIT_DIR, GIT_EXTERNAL_DIFF, …)
 * can inject configuration or a helper into a read-only check. System and
 * global config are switched off with it; the repository's own config is still
 * read, which is why {@link GIT_SAFETY_ARGS} overrides the executable keys.
 */
function gitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: process.env.HOME ?? '/nonexistent',
    LANG: 'C',
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_ASKPASS: '/bin/false',
    GIT_PAGER: 'cat',
    GIT_EDITOR: 'true',
  };
}

/** True when `candidate` resolves to `root` or sits inside it (symlinks followed). */
function isInsideRoot(root: string, candidate: string): boolean {
  try {
    const realRoot = realpathSync(resolve(root));
    const realCandidate = realpathSync(resolve(candidate));
    return realCandidate === realRoot || realCandidate.startsWith(realRoot + sep);
  } catch {
    return false;
  }
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_RERUN_TIMEOUT_MS = 120_000;
const SHA_PATTERN = /^[0-9a-f]{7,64}$/i;

export function makeNodeVerifyDeps(): VerifyDeps {
  return {
    git(args, options) {
      const subcommand = (args[0] ?? '').split(' ')[0] ?? '';
      if (!READ_ONLY_GIT.has(subcommand)) {
        return Promise.reject(new Error(`pi-orch verify: git subcommand '${subcommand}' is not on the read-only allow-list`));
      }
      return new Promise((resolvePromise) => {
        execFile(
          'git',
          [...GIT_SAFETY_ARGS, '-C', options.repo, ...args],
          { timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, env: gitEnv() },
          (error, stdout, stderr) => {
            const exitCode = error === null ? 0 : typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1;
            resolvePromise({ exitCode, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
          },
        );
      });
    },
    fileExists(path) {
      try {
        return statSync(path).isFile();
      } catch {
        return false;
      }
    },
    runCommand(command, options) {
      return new Promise((resolvePromise) => {
        execFile(
          '/bin/bash',
          ['-c', command],
          { cwd: options.cwd, timeout: options.timeoutMs, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, killSignal: 'SIGTERM' },
          (error, stdout, stderr) => {
            if (error === null) {
              resolvePromise({ exitCode: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
              return;
            }
            const err = error as { code?: unknown; killed?: boolean; signal?: string };
            const timedOut = err.killed === true;
            const exitCode = typeof err.code === 'number' ? err.code : timedOut ? 124 : 1;
            resolvePromise({ exitCode, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), ...(timedOut ? { timedOut } : {}) });
          },
        );
      });
    },
  };
}

function claimRow(kind: VerifyClaim['kind'], claim: string, check: string, result: VerifyClaimResult, detail?: string): VerifyClaim {
  return { kind, claim, check, result, ...(detail !== undefined ? { detail } : {}) };
}

/** A path is safe to probe only when it is relative and stays inside the repo. */
function safeRelativePath(candidate: string, repo: string): boolean {
  if (!candidate || candidate.length === 0) return false;
  if (candidate.startsWith('/') || candidate.includes('\0')) return false;
  const resolved = resolve(repo, candidate);
  const repoRoot = resolve(repo);
  return resolved === repoRoot || resolved.startsWith(repoRoot + sep);
}

export async function verifyChild(
  input: VerifyInput,
  deps: VerifyDeps,
  loadCompletion: (input: VerifyInput) => Promise<CompletionLoad>,
): Promise<VerifyResult> {
  const claims: VerifyClaim[] = [];
  let loaded: CompletionLoad;
  try {
    loaded = await loadCompletion(input);
  } catch (error) {
    return {
      sessionId: input.sessionId,
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      verdict: 'unverifiable',
      claims: [],
      summary: `unverifiable: the completion could not be loaded (${(error as Error).message})`,
    };
  }
  const base = {
    sessionId: input.sessionId,
    ...(input.runId !== undefined ? { runId: input.runId } : {}),
    ...(loaded.source !== undefined ? { completionSource: loaded.source } : {}),
    claims,
  } as const;
  if (!loaded.block && input.gates === undefined) {
    const reason = loaded.error ? `${loaded.error.code} from the ${loaded.source ?? 'unknown'} record` : 'no completion was captured (neither on the receipt nor on the session surface)';
    return { ...base, verdict: 'unverifiable', summary: `unverifiable: ${reason}` };
  }
  // W2-g: with gates, a missing completion block no longer ends the verify —
  // the gates are the evidence; the block-derived claims are simply empty.
  const block: CompletionBlock = loaded.block ?? { schema: 'pi-completion/v1', status: 'done' };
  const noBlock = loaded.block === undefined;

  // ── status structure ────────────────────────────────────────────────────────
  if (noBlock) {
    // gates-only verify: nothing to say about status
  } else if (block.status === 'blocked') {
    if (block.blockedReason && block.blockedReason.length > 0) {
      claims.push(claimRow('status', 'blocked', 'blocked status carries blockedReason', 'verified', block.blockedReason));
    } else {
      claims.push(claimRow('status', 'blocked', 'blocked status carries blockedReason', 'contradicted', 'status is "blocked" but blockedReason is missing'));
    }
  } else {
    claims.push(claimRow('status', block.status, 'status recorded', 'recorded'));
  }

  // ── commits ────────────────────────────────────────────────────────────────
  for (const commit of block.commits ?? []) {
    const label = commit.sha;
    void label;
    if (!SHA_PATTERN.test(commit.sha)) {
      claims.push(claimRow('commit', label, `git -C ${commit.repo} cat-file -e ${commit.sha}^{commit}`, 'contradicted', `sha does not match the pi-completion/v1 shape: ${commit.sha}`));
      continue;
    }
    if (!commit.repo || !commit.repo.startsWith('/')) {
      claims.push(claimRow('commit', label, 'repo must be an absolute path', 'unverifiable', `repo is not absolute: ${commit.repo}`));
      continue;
    }
    try {
      statSync(commit.repo);
    } catch {
      claims.push(claimRow('commit', label, `git -C ${commit.repo} cat-file -e ${commit.sha}^{commit}`, 'unverifiable', `repo path does not exist: ${commit.repo}`));
      continue;
    }
    const cat = await deps.git(['cat-file', '-e', `${commit.sha}^{commit}`], { repo: commit.repo });
    if (cat.exitCode !== 0) {
      claims.push(claimRow('commit', label, `git -C ${commit.repo} cat-file -e ${commit.sha}^{commit}`, 'contradicted', `no such commit in ${commit.repo}: ${cat.stderr.trim().slice(0, 200)}`));
      continue;
    }
    if (input.since !== undefined) {
      const ancestor = await deps.git(['merge-base', '--is-ancestor', commit.sha, input.since], { repo: commit.repo });
      if (ancestor.exitCode !== 0) {
        claims.push(claimRow('commit', label, `git -C ${commit.repo} merge-base --is-ancestor ${commit.sha} ${input.since}`, 'contradicted', `commit exists but is NOT reachable from ${input.since}`));
        continue;
      }
      claims.push(claimRow('commit', label, `git -C ${commit.repo} cat-file -e + merge-base --is-ancestor ${input.since}`, 'verified'));
    } else {
      claims.push(claimRow('commit', label, `git -C ${commit.repo} cat-file -e ${commit.sha}^{commit}`, 'verified'));
    }
  }

  // ── filesChanged ───────────────────────────────────────────────────────────
  // Audit pi-orch#2: the completion block is DATA. Its claimed commit repos are
  // never used to pick the repository file claims are checked in — a child could
  // otherwise steer `git status` (and its executable repo config) into a
  // repository it controls. Only parent-supplied paths are candidates, and they
  // must sit inside the verification root (`--repo`, else the child's cwd).
  const repoCandidates = [input.repo, input.cwd].filter(Boolean) as string[];
  const isWorkTree = async (candidate: string): Promise<boolean> => {
    const inside = await deps.git(['rev-parse', '--is-inside-work-tree'], { repo: candidate }).catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
    return inside.exitCode === 0 && inside.stdout.trim() === 'true';
  };
  // The verification root is the parent's --repo when it really is a repository,
  // else the child's cwd. Any other candidate must sit inside it.
  let verificationRoot: string | undefined;
  for (const candidate of repoCandidates) {
    if (await isWorkTree(candidate)) {
      verificationRoot = candidate;
      break;
    }
  }
  let filesRepo: string | undefined;
  for (const candidate of repoCandidates) {
    if (verificationRoot !== undefined && !isInsideRoot(verificationRoot, candidate)) continue;
    if (await isWorkTree(candidate)) {
      filesRepo = candidate;
      break;
    }
  }
  for (const file of block.filesChanged ?? []) {
    if (filesRepo === undefined) {
      claims.push(claimRow('file', file, 'resolve a repo (--repo, or the child cwd, inside the verification root)', 'unverifiable', 'no git repository available to check against (a repo named only by the claimed commits is never used)'));
      continue;
    }
    if (!safeRelativePath(file, filesRepo)) {
      claims.push(claimRow('file', file, 'path safety (relative, inside the repo)', 'unverifiable', 'unsafe path: not a relative path inside the repo'));
      continue;
    }
    // Correction 01 item 4 (parent decision): filesChanged means CHANGED.
    // Evidence is (a) the path appears in a claimed commit's diff, or (b) the
    // working tree shows it modified/added/deleted/untracked. A path that
    // exists but is clean and absent from every claimed commit is contradicted.
    let evidence: string | undefined;
    for (const commit of block.commits ?? []) {
      if (commit.repo !== filesRepo) continue;
      const nameStatus = await deps.git(['diff-tree', '--root', '--no-commit-id', '--name-status', '-r', commit.sha], { repo: filesRepo });
      if (nameStatus.exitCode === 0) {
        const changed = nameStatus.stdout.split('\n').some((line) => {
          const [status, ...pathParts] = line.trim().split('\t');
          return status !== undefined && status.length > 0 && pathParts.join('\t') === file;
        });
        if (changed) {
          evidence = `changed in ${commit.sha.slice(0, 12)}`;
          break;
        }
      }
    }
    if (evidence === undefined) {
      const status = await deps.git(['status', '--porcelain', '--', file], { repo: filesRepo });
      const line = status.stdout.split('\n').map((entry) => entry.trim()).filter((entry) => entry.length > 0)[0];
      if (line !== undefined) {
        evidence = `working tree: ${line}`;
      }
    }
    if (evidence !== undefined) {
      claims.push(claimRow('file', file, `change evidence in ${filesRepo}`, 'verified', evidence));
    } else if (deps.fileExists(join(filesRepo, file))) {
      claims.push(claimRow('file', file, `change evidence in ${filesRepo}`, 'contradicted', 'exists but unchanged: clean in the working tree and absent from every claimed commit diff'));
    } else {
      claims.push(claimRow('file', file, `change evidence in ${filesRepo}`, 'contradicted', 'no change evidence: the file is absent and no claimed commit changed it'));
    }
  }

  // ── commands: recorded, never re-run from the child's block ────────────────
  for (const command of block.commands ?? []) {
    claims.push(claimRow('command', command.command, 'recorded from the block (never re-run automatically)', 'recorded', `claimed exit ${command.exitCode}`));
  }

  // ── tests: recorded; re-run ONLY the parent-named command ──────────────────
  const passClaims = (block.tests ?? []).filter((entry) => entry.result === 'pass');
  const failClaims = (block.tests ?? []).filter((entry) => entry.result === 'fail');
  if (input.rerun !== undefined) {
    const cwd = input.cwd ?? filesRepo;
    if (!cwd) {
      for (const entry of block.tests ?? []) {
        claims.push(claimRow('test', entry.name, `--rerun '${input.rerun}'`, 'unverifiable', 'no cwd available to run the parent-named command in'));
      }
    } else {
      const rerun = await deps.runCommand(input.rerun, { cwd, timeoutMs: input.rerunTimeoutMs ?? DEFAULT_RERUN_TIMEOUT_MS });
      const detail = rerun.timedOut
        ? `parent-named rerun '${input.rerun}' TIMED OUT after ${input.rerunTimeoutMs ?? DEFAULT_RERUN_TIMEOUT_MS}ms in ${cwd}`
        : `parent-named rerun '${input.rerun}' exited ${rerun.exitCode} in ${cwd}`;
      for (const entry of block.tests ?? []) {
        if (entry.result === 'pass') {
          claims.push(claimRow('test', entry.name, `--rerun '${input.rerun}'`, rerun.exitCode === 0 ? 'verified' : 'contradicted', detail));
        } else if (entry.result === 'fail') {
          claims.push(claimRow('test', entry.name, `--rerun '${input.rerun}'`, rerun.exitCode === 0 ? 'contradicted' : 'verified', detail));
        } else {
          claims.push(claimRow('test', entry.name, 'recorded from the block', 'recorded', 'skip'));
        }
      }
    }
  } else {
    for (const entry of block.tests ?? []) {
      claims.push(claimRow('test', entry.name, 'recorded from the block (re-run only with the parent-named --rerun)', 'recorded', `claimed ${entry.result}`));
    }
  }
  void passClaims;
  void failClaims;

  // ── W2-g gates: re-run the brief's GATES in the child's cwd ────────────────
  let gateResults: GateResult[] | undefined;
  if (input.gates !== undefined) {
    gateResults = [];
    // Gates run only where the caller or the session said: never a directory guessed from claimed commits.
    const gateCwd = input.cwd;
    const timeoutMs = input.gateTimeoutMs ?? DEFAULT_GATE_TIMEOUT_MS;
    for (const gate of input.gates) {
      const check = `gate '${gate.command}' → expected exit ${gate.expectedExit}`;
      const refused = gateRefusal(gate.command);
      if (refused !== undefined) {
        gateResults.push({ command: gate.command, expectedExit: gate.expectedExit, result: 'unverifiable', refused, outputTail: [] });
        claims.push(claimRow('gate', gate.command, check, 'unverifiable', refused));
        continue;
      }
      if (!gateCwd) {
        const reason = 'no cwd available to run the gate in (pass --cwd)';
        gateResults.push({ command: gate.command, expectedExit: gate.expectedExit, result: 'unverifiable', refused: reason, outputTail: [] });
        claims.push(claimRow('gate', gate.command, check, 'unverifiable', reason));
        continue;
      }
      const run = await deps.runCommand(gate.command, { cwd: gateCwd, timeoutMs });
      const tail = outputTail(run.stdout, run.stderr);
      const matched = !run.timedOut && run.exitCode === gate.expectedExit;
      gateResults.push({
        command: gate.command,
        expectedExit: gate.expectedExit,
        actualExit: run.exitCode,
        result: matched ? 'verified' : 'contradicted',
        ...(run.timedOut ? { timedOut: true } : {}),
        outputTail: tail,
      });
      const detail = run.timedOut ? `TIMED OUT after ${timeoutMs}ms (expected exit ${gate.expectedExit}) in ${gateCwd}` : `expected exit ${gate.expectedExit}, actual exit ${run.exitCode} in ${gateCwd}`;
      claims.push(claimRow('gate', gate.command, check, matched ? 'verified' : 'contradicted', matched ? detail : `${detail}${tail.length > 0 ? `\n${tail.map((line) => `    | ${line}`).join('\n')}` : ''}`));
    }
  }

  // ── verdict ────────────────────────────────────────────────────────────────
  const contradicted = claims.filter((entry) => entry.result === 'contradicted');
  const unverifiable = claims.filter((entry) => entry.result === 'unverifiable');
  const verified = claims.filter((entry) => entry.result === 'verified');
  let verdict: VerifyResult['verdict'];
  let summary: string;
  if (contradicted.length > 0) {
    verdict = 'contradicted';
    summary = `contradicted: ${contradicted.length} claim(s) contradicted, ${verified.length} verified, ${unverifiable.length} unverifiable, ${claims.length - contradicted.length - verified.length - unverifiable.length} recorded — first: ${contradicted[0]?.kind} '${contradicted[0]?.claim}': ${(contradicted[0]?.detail ?? contradicted[0]?.check ?? '').split('\n')[0]}`;
  } else if (verified.length === 0 || unverifiable.length > 0) {
    verdict = 'unverifiable';
    summary = `unverifiable: ${verified.length} verified, ${unverifiable.length} unverifiable, ${claims.length - verified.length - unverifiable.length} recorded${unverifiable.length > 0 ? ` — first: ${unverifiable[0]?.kind} '${unverifiable[0]?.claim}': ${unverifiable[0]?.detail ?? ''}` : ' — nothing independently checkable in the block'}`;
  } else {
    verdict = 'verified';
    summary = `verified: ${verified.length} claim(s) verified against the filesystem, ${claims.length - verified.length} recorded, 0 contradicted`;
  }
  if (noBlock) summary = `${summary} (no completion block was captured; verdict from the gates alone)`;
  return { ...base, ...(gateResults !== undefined ? { gates: gateResults } : {}), verdict, summary };
}
