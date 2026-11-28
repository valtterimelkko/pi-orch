/**
 * CLI: short verb commands, JSON with --json, human output otherwise,
 * documented exit codes. Testable: runCli takes injected deps (env, io, client
 * factory) so no test needs a server or a real process.
 */

import { readFileSync } from 'node:fs';
import { PiOrchClient } from './client.ts';
import { appendAuditRecord, auditRecordFor, defaultAuditPath } from './audit.ts';
import { parseGatesBlock, type Gate } from './gates.ts';
import { COMPLETION_REPORT_INSTRUCTION, GOAL_REPORT_INSTRUCTION } from './completion-template.ts';
import {
  agentEnd,
  goalEnd,
  goalEndMatch,
  goalPaused,
  goalPausedMatch,
  goalObjectiveConditionForms,
  stalledCondition,
  questionSentinel,
  deadlineCondition,
  buildPreflightSpec,
  validateGoalFields,
  GoalFieldValidationError,
  type GoalMatch,
} from './builders.ts';
import type { WatchConditionSpec } from './parsers.ts';
import { ApiError } from './parsers.ts';
import { ERROR_CODE_EXIT_CODES, exitCodeFor, VERIFY_EXIT_CODES } from './exit-codes.ts';
import { resolveRouteLimits, profileCapacityRefusalLine, type RouteLimitProfile } from './route-limits.ts';
import { defaultSocketPath, defaultTokenPath, loadSnapshot, liveContractVersion } from './snapshot.ts';
import { readToken } from './transport.ts';
import { loadLane, runLane, LaneConfigError, type LaneClient } from './lane-runner.ts';
import { resolveSelfSession, runSelfResolverProcess } from './self-session.ts';

export interface ClientLike {
  goalPause(sessionId: string, input: { reason?: string }): Promise<Record<string, unknown>>;
  goalResume(sessionId: string, input: { note?: string }): Promise<Record<string, unknown>>;
  goalShow(sessionId: string): Promise<Record<string, unknown>>;
  reroute(sessionId: string, input: { modelSelector: string; thinking?: string }): Promise<{ ok: boolean; hadGoal: boolean; failedStep?: string; note?: string; objectiveIntact?: boolean; steps: Array<{ step: string; ok: boolean; detail: string }>; [key: string]: unknown }>;
  cleanupOwner(ownerId: string): Promise<{ owner: string; ok: boolean; children: Array<{ sessionId: string; watchDeleted: boolean; released: boolean; deleted: boolean; notes: string[]; error?: string }> }>;
  goalStart(sessionId: string, input: { objective: string; maxTurns?: number; verifyCommand?: string; budgetTokens?: number; completionTemplate?: boolean; templateFollowUp?: boolean }): Promise<Record<string, unknown>>;
  registerWatch(sessionId: string, input: { conditions: WatchConditionSpec[]; label?: string; fireIfSettled?: boolean; pin?: boolean }): Promise<{ watchId: string; status?: string; generation?: string; raw: unknown }>;
  getWatch(sessionId: string): Promise<{ watchId: string; status?: string; label?: string; generation?: string; firingCount?: number; allFired?: boolean; firings?: Array<Record<string, unknown>> } | null>;
  deleteWatch(sessionId: string, options?: { expectedGeneration?: string }): Promise<{ success?: boolean; watchId?: string; generation?: string }>;
  spawn(input: Record<string, unknown>): Promise<{ sessionId: string; leaseId?: string; parentId?: string; resolvedModel?: string; raw?: unknown }>;
  prompt(sessionId: string, input: Record<string, unknown>): Promise<{ runId: string; sessionId: string; detached: boolean; duplicate: boolean; dispatchMode?: string; queueDepth?: number; deliver?: { chosen: string; busy: boolean; reason: string } }>;
  wait(options: { sessionId: string; runId?: string; conditions?: WatchConditionSpec[]; objective?: string; goalId?: string; deadlineMs?: number; label?: string }): Promise<{ kind: string; [key: string]: unknown }>;
  result(runId: string, options?: { includeTranscript?: boolean; final?: boolean }): Promise<Record<string, unknown>>;
  verify(input: { sessionId: string; runId?: string; gates?: Gate[]; gateTimeoutMs?: number; [key: string]: unknown }): Promise<{ implemented: false; plannedBy: string } | { sessionId: string; verdict: string; claims: Array<Record<string, unknown>>; summary: string }>;
  cleanup(sessionId: string, options?: { leaseId?: string; ownerId?: string; watchId?: string }): Promise<{ released: boolean; deleted: boolean; notes: string[] }>;
  archive(sessionId: string, options?: { updatedAt?: number }): Promise<{ ok: boolean; sessionId: string; archived: boolean; archivedAt?: number }>;
  unarchive(sessionId: string, options?: { updatedAt?: number }): Promise<{ ok: boolean; sessionId: string; archived: boolean }>;
  status(target: { parent?: string; sessionId?: string; owner?: string }): Promise<{ parent?: string; owner?: string; pruned?: number; children: Array<Record<string, unknown>> }>;
  models(runtime?: string): Promise<Array<Record<string, unknown>>>;
  capabilities(): Promise<Record<string, unknown>>;
  capacity(): Promise<Record<string, unknown>>;
  waitMany(options: { mode: 'all' | 'any'; children: Array<{ sessionId: string; runId?: string }>; objective?: string; deadlineMs?: number; label?: string }): Promise<{ mode: string; children: Array<{ sessionId: string; runId?: string; outcome?: { kind: string } }>; exitCode: number }>;
}

export interface CliDeps {
  env: Record<string, string | undefined>;
  stdout(line: string): void;
  stderr(line: string): void;
  randomId(): string;
  client(config: { parentSessionId?: string; nativeParentSessionId?: string }): ClientLike;
  /**
   * J3 (native-parent-linkage): the self-session resolver seam — who is THIS
   * process's own agent session? Production injects
   * `resolveSelfSession({ env, run: runSelfResolverProcess })` (see
   * `makeCliDeps`). When it is absent the resolver is simply not consulted, so
   * a test or an embedder can never spawn a process by accident.
   */
  selfSession?(options: { env: Record<string, string | undefined> }): { sessionRef?: string; note?: string };
}

export interface CliResult {
  exitCode: number;
  stdout?: string;
  stderr?: string;
}

// ─── arg parsing ─────────────────────────────────────────────────────────────

interface ParsedArgs {
  verb: string;
  positional: string[];
  flags: Map<string, string | boolean>;
  repeatable: Map<string, string[]>;
}

const REPEATABLE_FLAGS = new Set(['preflight-path', 'preflight-tool', 'route-limit']);
/** Flags that never consume the following token (so `--all c1@r1` keeps the id positional). */
const BOOLEAN_FLAGS = new Set(['all', 'any', 'json', 'id-only', 'no-detach', 'require-active-turn', 'help', 'transcript', 'no-completion-template', 'pin', 'fire-if-settled', 'force-unconditional', 'final', 'template-follow-up', 'goal', 'dry-run', 'no-native-parent']);

export function parseArgs(argv: string[]): ParsedArgs {
  const verb = argv[0] ?? '';
  const positional: string[] = [];
  const flags = new Map<string, string | boolean>();
  const repeatable = new Map<string, string[]>();
  let index = 1;
  while (index < argv.length) {
    const token = argv[index] as string;
    if (token.startsWith('--')) {
      const [rawName, inlineValue] = token.slice(2).split('=', 2);
      const name = rawName ?? '';
      if (REPEATABLE_FLAGS.has(name)) {
        index += 1;
        const value = inlineValue ?? argv[index];
        const list = repeatable.get(name) ?? [];
        if (value !== undefined) list.push(value);
        repeatable.set(name, list);
      } else if (inlineValue !== undefined) {
        flags.set(name, inlineValue);
      } else if (BOOLEAN_FLAGS.has(name)) {
        flags.set(name, true);
      } else {
        const next = argv[index + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags.set(name, next);
          index += 1;
        } else {
          flags.set(name, true);
        }
      }
    } else {
      positional.push(token);
    }
    index += 1;
  }
  return { verb, positional, flags, repeatable };
}

function flagString(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags.get(name);
  return typeof value === 'string' ? value : undefined;
}

function flagNumber(args: ParsedArgs, name: string): number | undefined {
  const raw = flagString(args, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new UsageError(`--${name} must be a number (got ${raw})`);
  return value;
}

function requireString(args: ParsedArgs, name: string, flag: string): string {
  const value = flagString(args, name);
  if (value === undefined) throw new UsageError(`missing required flag ${flag}`);
  return value;
}

function preflightFrom(args: ParsedArgs): ReturnType<typeof buildPreflightSpec> | undefined {
  const paths = args.repeatable.get('preflight-path') ?? [];
  const tools = args.repeatable.get('preflight-tool') ?? [];
  if (paths.length === 0 && tools.length === 0) return undefined;
  return buildPreflightSpec({ paths, tools });
}

/** G1: parse repeatable --route-limit 'selector=N|unlimited' values into an override map. */
export function routeLimitOverrides(values: string[]): Record<string, number> {
  const overrides: Record<string, number> = {};
  for (const raw of values) {
    const eq = raw.indexOf('=');
    if (eq <= 0 || eq === raw.length - 1) {
      throw new UsageError(`--route-limit expects '<model-selector>=<limit>' (for example 'zai/glm-5.3-flash=2'), got '${raw}'`);
    }
    const route = raw.slice(0, eq).trim();
    const value = raw.slice(eq + 1).trim();
    if (value === 'unlimited') {
      overrides[route] = 0;
      continue;
    }
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 0) {
      throw new UsageError(`--route-limit expects an integer >= 0 (0 = unlimited) or 'unlimited' for '${route}', got '${value}'`);
    }
    overrides[route] = parsed;
  }
  return overrides;
}

/** G1: the effective limit map the CLI passes to the client — flags win over the env, env over the defaults. */
export function mergeRouteLimits(env: Record<string, string | undefined>, overrides: Record<string, number>): Record<string, number> {
  return resolveRouteLimits({ env, overrides });
}

class UsageError extends Error {}

// ─── verbs ───────────────────────────────────────────────────────────────────

export const HELP = `usage: pi-orch <verb> [args] [--json]

Verbs:
  capabilities                         read /capabilities (contract version)
  capacity                             read /capacity (admission preflight)
  models [--runtime rt] [--match sub]  list live model selectors
  spawn --runtime rt --cwd dir [...]   create a child (retention, goal, preflight)
  goal <sessionId> start [...]         arm a goal on a CREATED child (H-b parent
                                       pattern: create, then goal) with budget
  goal <sessionId> pause [--reason R]  pause the goal (the engine will not re-arm a turn)
  goal <sessionId> resume [--note N]   resume the paused goal (same objective)
  goal <sessionId> show                read the goal projection (status, objective, runs)
  reroute <sessionId> --model-selector SEL [--thinking L]
                                       move a (busy) goal child to another model:
                                       pause goal → abort the live turn → set_model
                                       (+ thinking) → resume the SAME objective, each
                                       step reported; a session with no goal gets a
                                       plain abort + set_model; exit 1 on a failed step
  template [--goal]                    print the full END-OF-TASK report instructions (paste them into
                                       the brief file a goal objective points to; --goal adds the
                                       Status marker + field shapes). A goal child no longer gets
                                       them as a queued follow-up unless the opt-in flag under
                                       Spawn flags is passed
  watch <sessionId> register --conditions a,b [--label L] [--pin] [--fire-if-settled]
  watch <sessionId> delete [--generation G] | list
                                       delete is generation-safe (409 mismatch → exit 19,
                                       nothing deleted); with no generation available it
                                       REFUSES unless --force-unconditional (legacy blind
                                       delete — the only unconditional path)
  prompt <sessionId> --message text    detached dispatch with idempotency key
       [--mode deliver]                deliver = steer if the child has a live turn on a
                                       runtime that can steer, else follow_up; reports
                                       what was done (and the queue depth if known)
  wait <sessionId> [--run-id id]       watch-based wait; never polls; deadline
       [--all|--any id[@runId] ...]    several children in ONE call (no shell loop)
  result <runId> [--transcript]        receipt final text + evidence pointers
         [--final]                     only the answer: the parsed completion block, else
                                       the receipt text, else the last non-empty assistant
                                       message (never an empty tool-call tail)
  verify <sessionId> [--run-id id]     re-check completion claims (read-only git):
       [--since ref] [--rerun "cmd"]   commits exist in their repos (reachability
       [--cwd dir] [--repo dir]        checked against --since), filesChanged
       [--rerun-timeout S]             CHANGE evidence, blocked needs a reason;
                                       --rerun runs ONLY the command you name, in
                                       the child's cwd. Verdicts: verified (0) /
                                       contradicted (20) / unverifiable (21)
       [--gates-file brief.md]         re-run the GATES: block ('- <cmd> → <exit>' lines)
       [--gate-timeout S]              of a brief in the child's cwd (or --cwd), default
                                       1800s per gate; a gate whose exit differs →
                                       contradicted (20) with expected/actual and the
                                       last 20 output lines. A GATE IS ARBITRARY SHELL
                                       run in this process with your privileges — trust
                                       the brief it comes from. The literal denylist
                                       (git push, hard reset, rm -rf /, npm
                                       ci/install) is a courtesy, NOT a sandbox: a hit is
                                       REFUSED (not run) → unverifiable (21)
  lane run <lane-dir> [--dry-run]      the lane runner: for ONE lane, spawn the implementer,
       [--continue correction]         register the watch, dispatch (goal or prompt) from
       [--deadline S]                  brief.md, wait, run the brief's GATES, spawn a
                                       cross-family reviewer (review-brief.md), read its
                                       VERDICT, and EXIT ONLY at judgement events. Keeps
                                       runner-journal.jsonl + runner-state.json in the lane
                                       dir (re-running resumes; nothing is re-spawned or
                                       re-sent) and writes runner-exit.json. Exits: 0 done ·
                                       3 deadline · 25 capacity · 40 question · 41 gates red
                                       after the one correction · 42 verdict to adjudicate ·
                                       43 runner error. --dry-run validates and prints the
                                       plan with no API call; --continue correction (after
                                       42) sends the reviewer's findings as ONE correction
                                       and runs a closure review on the same reviewer
  cleanup <sessionId> [--lease id --owner id] [--watch id]
                                       release the owned lease (the spawn ledger's lease
                                       when --lease is omitted), then delete
  archive <sessionId> [--updated-at MS]   the Internal API archive route: the same
  unarchive <sessionId> [--updated-at MS] archive state the web UI sidebar writes
                                       (contract 1.65.0, gated on features.sessionArchive;
                                       --updated-at is the last-writer-wins stamp and
                                       defaults to now). A pinned session refuses with
                                       exit 27; a live turn with exit 12
  cleanup --owner ID                   EVERY ledger child of that owner (only that owner):
                                       cancel its watch (generation-safe), release the
                                       stored lease, delete; one report line per child;
                                       exit 1 if any child could not be cleaned
  status [--parent id] | [--owner id] | [sessionId]
                                       children by parent OR by retention owner
                                       (Claude Code parents: owner is the only
                                       lineage): busy, goal, last run

Scripting: use --json for full machine output, or --id-only (spawn: prints the
sessionId; prompt: prints the runId; watch register/list: prints the watchId)
for $(...) capture. never parse the human-readable output (its wording can change at any time).

Common flags: --socket P --token-path P --api-base URL --parent-session ID --json
  --no-native-parent (never send a declared native parent: not
  CLAUDE_CODE_SESSION_ID, not the PI_SESSION_ID dual send, and not the
  self-session resolver; on a 1.63.0+ server a spawn with no managed parent
  identity sends the body fields parentSessionId + parentKind "native" so the
  child is linked in every lineage surface)
  --parent-session ID: a managed parent id (sent as X-Parent-Session). An id
  equal to this process's own CLAUDE_CODE_SESSION_ID is a Claude Code session,
  not a managed Internal API session, so it is sent as the declared native
  parent instead (the header would orphan the child into "mine").
  Parenting order: --parent-session / PI_ORCH_PARENT_SESSION →
  PI_WEB_UI_SESSION_ID → PI_SESSION_ID (managed, AND declared native, so a bare
  Pi CLI parent still links when the server cannot resolve the id) →
  CLAUDE_CODE_SESSION_ID (declared native) → the self-session resolver (below).
  Self-session resolver: with no identity at all, pi-orch runs
  'agent-os board self --json' (argv, no shell, 3000 ms hard timeout) to learn
  this process's own board session and declares that ref as the native parent,
  so children of Devin, the Antigravity CLI, the Command Code CLI and a bare
  'pi' CLI are linked too. PI_ORCH_SELF_RESOLVER names another program to run
  instead, or 'off' disables it. Any failure (missing binary, non-zero exit,
  timeout, junk output, no session, an unusable ref) means no native parent,
  with at most one short stderr note — never a failed spawn.
  --snapshot P (compare the live /capabilities against this snapshot copy)

Spawn flags: --model-selector SEL | --model-match SUB, --thinking LEVEL,
  --class validation (contract 1.65.0, gated on features.sessionClass: the
    session's class, recorded once at creation. 'validation' is the only
    storable value — a child is derived from its parent link and 'mine' is the
    absence of both; any other value is a usage error, and a server that does
    not advertise the feature is refused with exit 26 before anything is
    created),
  --owner ID [--ttl S] [--label L] (durable retention with your ownerId),
  --goal-objective OBJ [--goal-max-turns N] [--goal-verify CMD]
    [--goal-budget-tokens N] (token budget for the goal engine; the server
    default 5,000,000 pauses long goals mid-run — programme lanes used 60M on
    zai, ~40M DeepSeek),
  --template-follow-up (with --goal-objective, and on 'goal start': ALSO queue the
    full report instructions as a follow-up message — the old C3b behaviour, and the
    only way exit 22 TEMPLATE_NOT_DELIVERED can occur),
  --preflight-path P (repeatable), --preflight-tool T (repeatable),
  --agent-os-capture enabled|disabled,
  --route-limit 'SEL=N' (repeatable; per-call per-route concurrency cap;
    N=0 or 'unlimited' lifts the cap; wins over PI_ORCH_ROUTE_LIMITS),
  --wait-for-slot S (instead of refusing over the limit, watch the live
    children on that route and spawn when one settles; exit 3 on timeout),
  --wait-admission S (a 429 ADMISSION_CAPACITY_EXHAUSTED with reason
    'quarantined_debt' is quarantined leases clearing on their own: wait the
    server's Retry-After and retry the create until S seconds; every other
    refusal and every transport loss is still surfaced at once)

Prompt flags: --mode prompt|follow_up|steer|deliver, --no-detach, --idempotency-key K,
  --verbosity answers|tasks|full, --require-active-turn, --preflight-path/--preflight-tool,
  --owner ID (route counting only: the per-route gate counts THIS owner's
    live children when the prompt would start a new turn on an idle child),
  --no-completion-template (both spawn and prompt: skip the C3b END-OF-TASK
  REPORT instruction, which rides by default on every dispatched message and
  on a create-time goal objective)

Wait flags: --run-id RUNID, --objective OBJ (goal children: goal_end + paused +
  the Wave K auto-continue progress matched), --goal-id ID (contract 1.62.0:
  match the stable top-level goalId instead of the objective forms; pass it
  explicitly, or leave it off and wait reads the LIVE projection and keys on the
  id only while a goal is active — a ledger-recorded id is never used), --deadline S (default 1800),
  --label L, --conditions a,b
  (agent_end|goal_end|paused|stalled|question:TEXT|deadline:S; goal_end/paused
  without --objective wake on ANY goal, so pass --objective or --goal-id on a
  reused child; stalled matches the goal_state the server emits when a running
  goal's session has been idle past GOAL_STALL_MINUTES — a stalled goal is not
  a finished one, and wait never reports it as paused),
  --all|--any <sessionId>[@<runId>] ...  wait several children in one call:
  --all settles every child, --any returns the first to settle. Unknown runs
  or sessions fail fast (exit 16) instead of sitting out the deadline.
  Wave K: a server auto-continue of a restart-interrupted goal child is
  progress — the JSON reports autoContinues: <n>; a visible stop the server
  did NOT continue settles as interrupted (exit 5) with the cause, the
  continueCount and a resume/re-dispatch note; provider-aborted goals end
  as before (a failed goal_end); status shows the same facts.

Exit codes: 0 ok · 1 error · 2 usage · 3 deadline · 4 run failed · 5 interrupted
  6 never started · 7 budget exceeded · 8 cancelled · 9 transport lost
  10 admission refused · 11 preflight failed · 12 refused busy · 14 prompt not
  executed · 15 turn stalled · 16 wait target not found · 17 goal cleared
  18 create unknown · 19 watch conflict · 20 verify contradicted
  21 verify unverifiable · 22 template not delivered · 23 credential in repo
  · 40 lane question · 41 lane gates red · 42 lane verdict · 43 lane runner error
  · 24 remote api base refused · 25 route limit (G1/W0d: spawn refused before any
  child was created; a Claude profile route defaults to the server-advertised
  cap, and the message names the cap and the owner-authorised PAYG overflow
  route; --wait-for-slot waits instead)
  · 26 FEATURE_UNSUPPORTED (the server does not advertise the capability the
  command needs, or /capabilities could not be read — nothing was created or
  changed) · 27 SESSION_PINNED (archive refused: the session is pinned).
  Full table: README.md

Parent patterns (J2): a Claude Code parent is not a Pi Web UI session — its
  children carry only the --owner id (convention:
  orch-<programme>-<parentShort8>-<lane>). To wait idle, register a watch
  (watch ... register, or the watch-wake mod) and END THE TURN; pi-orch wait
  blocks the caller's turn. status --owner and cleanup --owner are the lineage
  surface; goals need --goal-budget-tokens when the child may run long.
`;

// J2 P3: every flag a verb reads, name by name. An unknown flag used to be
// stored by parseArgs and silently dropped (Phase A receipt:
// --goal-budget-tokens exited 0 while the goal armed with the 5M default) —
// now a usage error before the client factory runs.
const COMMON_FLAGS = new Set(['socket', 'token-path', 'api-base', 'parent-session', 'no-native-parent', 'json', 'snapshot']);
const VERB_FLAGS: Record<string, Set<string>> = {
  capabilities: new Set([]),
  capacity: new Set([]),
  models: new Set(['runtime', 'match']),
  spawn: new Set(['runtime', 'cwd', 'owner', 'ttl', 'label', 'model-selector', 'model-match', 'thinking', 'goal-objective', 'goal-max-turns', 'goal-verify', 'goal-budget-tokens', 'wait-for-slot', 'wait-admission', 'agent-os-capture', 'no-completion-template', 'template-follow-up', 'id-only', 'preflight-path', 'preflight-tool', 'route-limit', 'class']),
  prompt: new Set(['message', 'mode', 'no-detach', 'idempotency-key', 'verbosity', 'require-active-turn', 'owner', 'no-completion-template', 'id-only', 'preflight-path', 'preflight-tool', 'route-limit']),
  wait: new Set(['deadline', 'objective', 'conditions', 'run-id', 'all', 'any', 'label', 'slice', 'goal-id']),
  result: new Set(['transcript', 'final']),
  verify: new Set(['run-id', 'since', 'rerun', 'rerun-timeout', 'cwd', 'repo', 'gates-file', 'gate-timeout']),
  cleanup: new Set(['lease', 'owner', 'watch']),
  archive: new Set(['updated-at']),
  unarchive: new Set(['updated-at']),
  status: new Set(['parent', 'owner']),
  goal: new Set(['goal-objective', 'goal-max-turns', 'goal-verify', 'goal-budget-tokens', 'no-completion-template', 'template-follow-up', 'reason', 'note']),
  template: new Set(['goal']),
  reroute: new Set(['model-selector', 'thinking']),
  lane: new Set(['dry-run', 'continue', 'deadline']),
  watch: new Set(['conditions', 'objective', 'label', 'pin', 'fire-if-settled', 'id-only', 'generation', 'force-unconditional', 'goal-id']),
};

/** The full allowed flag set for a verb (connection flags included), or undefined for an unknown verb. */
export function allowedFlagsFor(verb: string): Set<string> | undefined {
  const verbFlags = VERB_FLAGS[verb];
  if (!verbFlags) return undefined;
  return new Set([...COMMON_FLAGS, ...verbFlags]);
}

// ─── J3 native-parent-linkage: one parent resolution ─────────────────────────

/** How a child's parent will be named, before any request is made. */
export interface ParentLink {
  /** The managed parent id, sent as X-Parent-Session (the server resolves it). */
  parentSessionId?: string;
  /** The declared native parent id, sent as create-body parentSessionId + parentKind "native". */
  nativeParentSessionId?: string;
  /** No identity is known and native declaration is allowed: the self-session resolver may name one. */
  mayResolveSelf: boolean;
}

/**
 * The ONE parent resolution, shared by the spawn path and `lane run` (and so by
 * every batch-shaped flow pi-orch has). Precedence:
 * `declared` (a --parent-session / PI_ORCH_PARENT_SESSION value, or the lane's
 * own parentSessionId) → PI_WEB_UI_SESSION_ID → PI_SESSION_ID (managed) →
 * CLAUDE_CODE_SESSION_ID (declared native) → the self-session resolver.
 */
export function parentLink(options: { env: Record<string, string | undefined>; declared?: string; noNative: boolean }): ParentLink {
  const { env, declared, noNative } = options;
  const claudeNativeId = env.CLAUDE_CODE_SESSION_ID;
  /** Is `id` this process's own PI_SESSION_ID, so it should ride both channels? */
  const piSessionDualSend = (id: string | undefined): boolean =>
    !noNative && id !== undefined && env.PI_WEB_UI_SESSION_ID === undefined && env.PI_SESSION_ID !== undefined && id === env.PI_SESSION_ID;
  // w11-orch: an explicit parent equal to the caller's own native
  // CLAUDE_CODE_SESSION_ID is a Claude Code session, NOT a managed Internal API
  // session. The server cannot resolve it via X-Parent-Session (the child would
  // be orphaned into the owner's "mine" list), so it rides as the declared
  // native parent instead.
  if (declared !== undefined) {
    if (!noNative && claudeNativeId !== undefined && declared === claudeNativeId) {
      return { nativeParentSessionId: declared, mayResolveSelf: false };
    }
    // The same rule for the OTHER identity source: a declared id that IS this
    // process's own PI_SESSION_ID rides both channels. `lane run` can only ever
    // carry an explicit parent (lane.json requires one), so without this a bare
    // Pi CLI parent's lane children would orphan even though its id is known.
    return {
      parentSessionId: declared,
      ...(piSessionDualSend(declared) ? { nativeParentSessionId: declared } : {}),
      mayResolveSelf: false,
    };
  }
  const managed = env.PI_WEB_UI_SESSION_ID ?? env.PI_SESSION_ID;
  if (managed !== undefined) {
    // Behaviour 3 (J3): a PI_SESSION_ID parent also rides as the declared native
    // parent, so a child still links when the server cannot resolve that id as a
    // managed session (a bare Pi CLI parent). The server keeps header precedence
    // when the header DOES resolve (Pi Web UI linkChildFromRequest), so a managed
    // Pi parent is unchanged.
    return {
      parentSessionId: managed,
      ...(piSessionDualSend(managed) ? { nativeParentSessionId: managed } : {}),
      mayResolveSelf: false,
    };
  }
  // Step 1i.2 C (contract 1.63.0): with NO managed identity, the caller's
  // native session id rides as the declared parent; --no-native-parent opts out.
  if (!noNative && claudeNativeId !== undefined) {
    return { nativeParentSessionId: claudeNativeId, mayResolveSelf: false };
  }
  return { mayResolveSelf: !noNative };
}

/**
 * Behaviour 2 (J3): with nothing known, ask the self-session resolver once.
 * A resolution only ever ADDS a declared native parent; an unresolved one is at
 * most one short note and never a failed spawn.
 */
export function resolveUnlinkedParent(
  link: ParentLink,
  options: {
    env: Record<string, string | undefined>;
    selfSession?: (input: { env: Record<string, string | undefined> }) => { sessionRef?: string; note?: string };
    stderr(line: string): void;
  },
): ParentLink {
  if (!link.mayResolveSelf || options.selfSession === undefined) return { ...link, mayResolveSelf: false };
  const resolution = options.selfSession({ env: options.env });
  if (resolution.note !== undefined && resolution.note !== '') options.stderr(resolution.note);
  if (resolution.sessionRef === undefined || resolution.sessionRef === '') return { ...link, mayResolveSelf: false };
  return { nativeParentSessionId: resolution.sessionRef, mayResolveSelf: false };
}

/** The client factory config for one resolution (only the fields that exist). */
function clientConfig(link: ParentLink): { parentSessionId?: string; nativeParentSessionId?: string } {
  return {
    ...(link.parentSessionId !== undefined ? { parentSessionId: link.parentSessionId } : {}),
    ...(link.nativeParentSessionId !== undefined ? { nativeParentSessionId: link.nativeParentSessionId } : {}),
  };
}

export async function runCli(argv: string[], deps: CliDeps): Promise<CliResult> {
  try {
    const result = await dispatch(argv, deps);
    return await withSnapshotStaleness(argv, deps, result);
  } catch (error) {
    if (error instanceof UsageError) {
      const message = `pi-orch: ${error.message}\n\n${HELP}`;
      return { exitCode: 2, stderr: message };
    }
    return mapError(error);
  }
}

/**
 * Correction 04 item 7: the runtime comparison the docs promise. After a
 * successful API verb, compare the loaded snapshot's contractVersion with the
 * live /capabilities version. Stale → a SNAPSHOT_STALE warning on stderr and a
 * `snapshot` field in JSON output; the command itself is never blocked.
 */
async function withSnapshotStaleness(argv: string[], deps: CliDeps, result: CliResult): Promise<CliResult> {
  if (result.exitCode !== 0 || result.stdout === undefined) return result;
  const args = parseArgs(argv);
  const KNOWN_API_VERBS = new Set(['capabilities', 'capacity', 'models', 'spawn', 'prompt', 'wait', 'result', 'cleanup', 'status', 'archive', 'unarchive']);
  if (!KNOWN_API_VERBS.has(args.verb)) return result;
  let snapshot;
  try {
    const envOverride = flagString(args, 'snapshot');
    snapshot = loadSnapshot({ env: { ...deps.env, ...(envOverride ? { PI_ORCH_SNAPSHOT_PATH: envOverride } : {}) } }).snapshot;
  } catch {
    return result; // snapshot unavailable: the command stands on its own
  }
  let serverVersion: string | undefined;
  try {
    const capabilities = await deps.client({}).capabilities();
    serverVersion = liveContractVersion(capabilities);
  } catch {
    return result; // unreachable server: the verb already handled its own errors
  }
  if (serverVersion === undefined) return result;
  const stale = serverVersion !== snapshot.contractVersion;
  if (stale) {
    const warning = `SNAPSHOT_STALE: contract snapshot is ${snapshot.contractVersion} but the server reports ${serverVersion} — set PI_ORCH_SNAPSHOT_PATH or update the bundled contract/ copy (regenerate server-side with scripts/generate-client-snapshot.ts)`;
    deps.stderr(warning);
  }
  if (args.flags.has('json')) {
    try {
      const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
      parsed.snapshot = { stale, snapshotVersion: snapshot.contractVersion, serverVersion };
      return { ...result, stdout: `${JSON.stringify(parsed, null, 2)}` };
    } catch {
      return result;
    }
  }
  return result;
}

async function dispatch(argv: string[], deps: CliDeps): Promise<CliResult> {
  const args = parseArgs(argv);
  const json = args.flags.has('json');

  if (args.verb === '' && !args.flags.has('help')) {
    return { exitCode: 2, stderr: HELP };
  }
  if (args.verb === 'help' || args.verb === '-h' || args.verb === '--help' || args.flags.has('help')) {
    // C1 carried-over item: usage on STDOUT with exit 0 (it went to stderr and
    // was dropped by the exit-0 printing rules — `pi-orch help` printed nothing).
    return { exitCode: 0, stdout: HELP };
  }

  // Validate the verb BEFORE touching the client factory (a bad command must
  // be a usage error, not a transport error).
  const KNOWN_VERBS = new Set(['capabilities', 'capacity', 'models', 'spawn', 'prompt', 'wait', 'result', 'verify', 'cleanup', 'status', 'goal', 'watch', 'reroute', 'template', 'lane', 'archive', 'unarchive']);
  if (!KNOWN_VERBS.has(args.verb)) {
    throw new UsageError(`unknown verb '${args.verb}'`);
  }
  // J2 P3: unknown flags are a usage error BEFORE anything runs — never a
  // silent drop (the Phase A footgun). Names the offending flags.
  const allowedFlags = allowedFlagsFor(args.verb) as Set<string>;
  const unknownFlags = [...args.flags.keys(), ...args.repeatable.keys()].filter((name) => !allowedFlags.has(name));
  if (unknownFlags.length > 0) {
    throw new UsageError(`unknown flag(s) for '${args.verb}': ${unknownFlags.map((name) => `--${name}`).join(', ')}`);
  }
  // Correction 01 item 7: junk --route-limit values must surface as a usage
  // error (exit 2) through runCli — never as an uncaught stack from the real
  // client factory. Validated here (the factory re-parses the same pure
  // function when it builds the actual client).
  if (args.repeatable.has('route-limit')) {
    routeLimitOverrides(args.repeatable.get('route-limit') ?? []);
  }

  // ── J3 (native-parent-linkage): ONE parent resolution ─────────────────────
  // The spawn path and `lane run` both resolve through `parentLink`, so a lane
  // child is linked exactly like a spawned child. Order (unchanged where it
  // existed): --parent-session / PI_ORCH_PARENT_SESSION → PI_WEB_UI_SESSION_ID
  // → PI_SESSION_ID (managed) → CLAUDE_CODE_SESSION_ID (declared native) → NEW
  // the self-session resolver (declared native). --no-native-parent disables
  // every native declaration, including the resolver.
  const noNative = args.flags.has('no-native-parent');
  const declaredParent = flagString(args, 'parent-session') ?? deps.env.PI_ORCH_PARENT_SESSION;
  const link = parentLink({
    env: deps.env,
    ...(declaredParent !== undefined ? { declared: declaredParent } : {}),
    noNative,
  });
  // The resolver runs at most once per invocation, only on a create path, and
  // only when nothing above named a parent.
  let resolvedLink: ParentLink | undefined;
  const createLink = (): ParentLink => (resolvedLink ??= resolveUnlinkedParent(link, {
    env: deps.env,
    ...(deps.selfSession !== undefined ? { selfSession: deps.selfSession } : {}),
    stderr: deps.stderr,
  }));

  // Lazy: flags must be validated (cheap usage errors) before the client
  // factory runs (which reads tokens and can fail with transport errors).
  let cachedClient: ClientLike | undefined;
  const getClient = (): ClientLike => (cachedClient ??= deps.client(clientConfig(link)));
  // The create path resolves the self-session fallback before building the
  // client, so its one resolution is the one that reaches the create body.
  let cachedCreateClient: ClientLike | undefined;
  const getCreateClient = (): ClientLike => (cachedCreateClient ??= deps.client(clientConfig(createLink())));

  switch (args.verb) {
    case 'template': {
      // W2-g: the full report instructions, for the parent to paste into the brief file the objective points to.
      return { exitCode: 0, stdout: args.flags.has('goal') ? GOAL_REPORT_INSTRUCTION : COMPLETION_REPORT_INSTRUCTION };
    }
    case 'lane': {
      // W4-a: `lane run <lane-dir>` — validated BEFORE the client factory runs.
      const sub = args.positional[0];
      if (sub !== 'run') throw new UsageError('lane supports: lane run <lane-dir> [--dry-run] [--continue correction] [--deadline S]');
      const laneDir = args.positional[1];
      if (!laneDir) throw new UsageError('lane run needs <lane-dir>');
      if (args.positional.length > 2) throw new UsageError(`lane run takes one <lane-dir>, got ${args.positional.length - 1} arguments`);
      const continueFlag = args.flags.get('continue');
      if (continueFlag !== undefined && continueFlag !== 'correction') throw new UsageError("--continue takes the value 'correction' (lane run <dir> --continue correction)");
      const deadlineSeconds = flagNumber(args, 'deadline');
      if (args.flags.has('deadline') && (deadlineSeconds === undefined || !(deadlineSeconds > 0))) throw new UsageError('--deadline must be a positive number of seconds');
      let lane;
      try {
        lane = loadLane(laneDir);
      } catch (error) {
        if (error instanceof LaneConfigError) throw new UsageError(error.message);
        throw error;
      }
      const laneOptions = {
        laneDir,
        json,
        ...(args.flags.has('dry-run') ? { dryRun: true } : {}),
        ...(continueFlag === 'correction' ? { continueCorrection: true } : {}),
        ...(deadlineSeconds !== undefined ? { deadlineMs: deadlineSeconds * 1000 } : {}),
      };
      if (laneOptions.dryRun) return runLane(laneOptions, { client: {} as LaneClient });
      const laneManaged = flagString(args, 'parent-session') ?? lane.config.parentSessionId;
      // J3: the lane path resolves through the same function as spawn. A lane
      // parent equal to this process's native CLAUDE_CODE_SESSION_ID is a Claude
      // Code session, not a managed Internal API session (w11-orch), so it is
      // declared natively so the lane's children are not orphaned into "mine".
      const laneLink = resolveUnlinkedParent(parentLink({ env: deps.env, declared: laneManaged, noNative }), {
        env: deps.env,
        ...(deps.selfSession !== undefined ? { selfSession: deps.selfSession } : {}),
        stderr: deps.stderr,
      });
      const laneClient = deps.client(clientConfig(laneLink));
      return runLane(laneOptions, { client: laneClient as unknown as LaneClient });
    }
    case 'capabilities': {
      const body = await getClient().capabilities();
      return output(json, body, () => 'capabilities: use --json for the full body');
    }
    case 'capacity': {
      const body = await getClient().capacity();
      return output(json, body, () => 'capacity: use --json for the full body');
    }
    case 'models': {
      const runtime = flagString(args, 'runtime');
      const match = flagString(args, 'match');
      const entries = await getClient().models(runtime);
      const filtered = match ? entries.filter((entry) => String(entry.selector ?? '').includes(match)) : entries;
      const body = {
        count: filtered.length,
        models: filtered.map((entry) => ({ selector: entry.selector, provider: entry.provider, thinkingLevels: entry.thinkingLevels })),
      };
      return output(json, body, () => `${body.count} selector(s); use --json for the list`);
    }
    case 'spawn': {
      const runtime = requireString(args, 'runtime', '--runtime');
      const cwd = requireString(args, 'cwd', '--cwd');
      const owner = flagString(args, 'owner');
      const goalObjective = flagString(args, 'goal-objective');
      const goalBudget = flagNumber(args, 'goal-budget-tokens');
      const preflight = preflightFrom(args);
      // Step 1k (contract 1.65.0): the session class. A bad value — or the flag
      // with no value — is a USAGE error before the client factory runs; the
      // capability gate (server advertises features.sessionClass) lives in the
      // client, and refuses BEFORE anything is created.
      const sessionClass = flagString(args, 'class');
      if (args.flags.has('class') && sessionClass !== 'validation') {
        throw new UsageError(sessionClass === undefined
          ? "--class needs a value: --class validation (the only storable class)"
          : `--class '${sessionClass}' is not a storable session class — 'validation' is the only accepted value (a child is derived from its parent link, and 'mine' is the absence of both; the server 400s any other value)`);
      }
      // 02-correction 1: the shared goal-field validation as a usage error
      // BEFORE the client factory — the Luna probe (1e12 budget) never
      // reaches a request now.
      // 04-correction B: ANY goal flag (an objective present even if empty,
      // a budget, max-turns, verify) opts this spawn into goal validation —
      // goal flags without an objective used to be silently dropped and a
      // PLAIN child created.
      const goalFlagsGiven = args.flags.has('goal-objective') || args.flags.has('goal-budget-tokens') || args.flags.has('goal-max-turns') || args.flags.has('goal-verify');
      if (goalFlagsGiven) {
        validatedGoalFields({ objective: goalObjective ?? '', maxTurns: flagNumber(args, 'goal-max-turns'), verifyCommand: flagString(args, 'goal-verify'), budgetTokens: goalBudget });
      }
      // G1: validate the flag (cheap usage error) BEFORE the client factory runs.
      const waitForSlotMs = args.flags.has('wait-for-slot') ? waitForSlotSeconds(args) : undefined;
      // W2h (W2-f): the quarantined-admission wait budget, validated before any request.
      const waitAdmissionMs = args.flags.has('wait-admission') ? waitAdmissionSeconds(args) : undefined;
      const body = await getCreateClient().spawn({
        runtime,
        cwd,
        modelSelector: flagString(args, 'model-selector'),
        modelMatch: flagString(args, 'model-match'),
        thinkingLevel: flagString(args, 'thinking'),
        retention: owner ? { mode: 'durable', ttlSeconds: flagNumber(args, 'ttl'), ownerId: owner, label: flagString(args, 'label') } : undefined,
        goal: goalObjective
          ? {
              objective: goalObjective,
              maxTurns: flagNumber(args, 'goal-max-turns'),
              verifyCommand: flagString(args, 'goal-verify'),
              ...(goalBudget !== undefined ? { budgetTokens: goalBudget } : {}),
            }
          : undefined,
        preflight,
        agentOsCapture: flagString(args, 'agent-os-capture'),
        completionTemplate: args.flags.has('no-completion-template') ? false : undefined,
        ...(sessionClass !== undefined ? { sessionClass: sessionClass as 'validation' } : {}),
        ...(args.flags.has('template-follow-up') ? { templateFollowUp: true } : {}),
        ...(waitForSlotMs !== undefined ? { waitForSlotMs } : {}),
        ...(waitAdmissionMs !== undefined ? { waitAdmissionMs } : {}),
      });
      const rendered = output(json, body, (value) => {
        const spawned = value as { sessionId: string; leaseId?: string; parentId?: string; resolvedModel?: string };
        if (args.flags.has('id-only')) return spawned.sessionId;
        return [
          `session ${spawned.sessionId}`,
          spawned.leaseId ? `lease ${spawned.leaseId}` : undefined,
          spawned.parentId ? `parent ${spawned.parentId}` : undefined,
          spawned.resolvedModel ? `model ${spawned.resolvedModel}` : undefined,
        ]
          .filter(Boolean)
          .join('\n');
      });
      // Correction 01 item 5: a template that could NOT be delivered (both
      // follow-up attempts failed) is a real failure the parent must see —
      // distinct exit 22 + a clear warning; --json keeps the raw fields.
      // (Checked BEFORE the budget note — the note must never mask a failure.)
      const templateError = ((body as { raw?: { __templateFollowUpError?: unknown } }).raw)?.__templateFollowUpError;
      if (templateError !== undefined) {
        return {
          ...rendered,
          exitCode: 22,
          stderr: `pi-orch: TEMPLATE_NOT_DELIVERED — the completion template could not be delivered to ${(body as { sessionId?: string }).sessionId ?? 'the child'}: ${String(templateError)}. The child holds only the pointer objective, not the full report instructions; re-send the template with 'prompt <sessionId> --message <instructions>' or re-dispatch.`,
        };
      }
      // J2 P1/P2: an omitted budget must be visible, not silent — the Phase A
      // receipt armed a 5M goal believing it was 60M. A note, never an error.
      if (goalObjective && goalBudget === undefined) {
        return { ...rendered, stderr: DEFAULT_BUDGET_NOTE };
      }
      return rendered;
    }
    case 'goal': {
      // J2 P2: the H-b parent pattern's create-then-goal order.
      const sessionId = args.positional[0];
      const action = args.positional[1];
      if (!sessionId) throw new UsageError('goal needs <sessionId>');
      if (action === 'pause' || action === 'resume' || action === 'show') {
        // W2c: per-action flag strictness — VERB_FLAGS is verb-wide, so a flag
        // that belongs to another action must not be silently dropped here.
        const own = action === 'pause' ? ['reason'] : action === 'resume' ? ['note'] : [];
        const stray = [...args.flags.keys()].filter((name) => !COMMON_FLAGS.has(name) && !own.includes(name));
        if (stray.length > 0) throw new UsageError(`unknown flag(s) for 'goal ${action}': ${stray.map((name) => `--${name}`).join(', ')}`);
        if (action === 'pause') {
          const body = await getClient().goalPause(sessionId, { ...(flagString(args, 'reason') !== undefined ? { reason: flagString(args, 'reason') } : {}) });
          return output(json, body, goalLine);
        }
        if (action === 'resume') {
          const body = await getClient().goalResume(sessionId, { ...(flagString(args, 'note') !== undefined ? { note: flagString(args, 'note') } : {}) });
          return output(json, body, goalLine);
        }
        const body = await getClient().goalShow(sessionId);
        return output(json, body, (value) => {
          const goal = value as { status?: string; objective?: string; runs?: number; maxRuns?: number | null; pausedReason?: string | null; lastReason?: string | null };
          return [
            goalLine(value),
            goal.runs !== undefined ? `runs ${goal.runs}${goal.maxRuns != null ? `/${goal.maxRuns}` : ''}` : undefined,
            goal.pausedReason ? `paused: ${goal.pausedReason}` : undefined,
            goal.lastReason ? `last: ${goal.lastReason}` : undefined,
          ].filter(Boolean).join('\n');
        });
      }
      if (action !== 'start') throw new UsageError("goal supports start|pause|resume|show (goal <sessionId> start --goal-objective OBJ | pause [--reason R] | resume [--note N] | show)");
      if (args.flags.has('reason') || args.flags.has('note')) throw new UsageError(`unknown flag(s) for 'goal start': ${['reason', 'note'].filter((name) => args.flags.has(name)).map((name) => `--${name}`).join(', ')}`);
      const objective = flagString(args, 'goal-objective');
      if (!objective) throw new UsageError('goal start needs --goal-objective OBJ');
      const budget = flagNumber(args, 'goal-budget-tokens');
      const maxTurns = flagNumber(args, 'goal-max-turns');
      const verifyCommand = flagString(args, 'goal-verify');
      // 02-correction 1: same validation, same usage-class failure, before
      // anything runs.
      validatedGoalFields({ objective, maxTurns, verifyCommand, budgetTokens: budget });
      const completionTemplate = args.flags.has('no-completion-template') ? false : undefined;
      const body = await getClient().goalStart(sessionId, {
        objective,
        ...(maxTurns !== undefined ? { maxTurns } : {}),
        ...(verifyCommand !== undefined ? { verifyCommand } : {}),
        ...(budget !== undefined ? { budgetTokens: budget } : {}),
        ...(completionTemplate !== undefined ? { completionTemplate } : {}),
        ...(args.flags.has('template-follow-up') ? { templateFollowUp: true } : {}),
      });
      const rendered = output(json, body, (value) => {
        const goal = value as { status?: string; objective?: string };
        return `goal ${goal.status ?? 'unknown'}${goal.objective ? ` — ${goal.objective.slice(0, 80)}` : ''}`;
      });
      // 02-correction 3: a goal child armed through the verb is the same
      // receipt-less class — a template that could not be delivered is a real
      // failure (exit 22), exactly like on spawn.
      const templateError = ((body as { raw?: { __templateFollowUpError?: unknown } }).raw)?.__templateFollowUpError;
      if (templateError !== undefined) {
        return {
          ...rendered,
          exitCode: 22,
          stderr: `pi-orch: TEMPLATE_NOT_DELIVERED — the completion template could not be delivered to ${(body as { sessionId?: string }).sessionId ?? sessionId}: ${String(templateError)}. The child holds only the pointer objective, not the full report instructions; re-send the template with 'prompt <sessionId> --message <instructions>' or re-dispatch.`,
        };
      }
      return budget === undefined ? { ...rendered, stderr: DEFAULT_BUDGET_NOTE } : rendered;
    }
    case 'reroute': {
      const sessionId = args.positional[0];
      if (!sessionId) throw new UsageError('reroute needs <sessionId>');
      const modelSelector = flagString(args, 'model-selector');
      if (!modelSelector) throw new UsageError('reroute needs --model-selector SEL');
      const thinking = flagString(args, 'thinking');
      const outcome = await getClient().reroute(sessionId, { modelSelector, ...(thinking !== undefined ? { thinking } : {}) });
      const lines = outcome.steps.map((step) => `${step.ok ? 'ok  ' : 'FAIL'} ${step.step}: ${step.detail}`);
      if (outcome.note) lines.push(outcome.note);
      lines.push(outcome.ok ? `reroute ok${outcome.hadGoal ? ' — goal resumed with the same objective' : ''}` : `reroute FAILED at ${outcome.failedStep ?? 'unknown'}`);
      const stdout = json ? `${JSON.stringify(outcome, null, 2)}` : lines.join('\n');
      return outcome.ok ? { exitCode: 0, stdout } : { exitCode: 1, stdout, stderr: `pi-orch: reroute failed at ${outcome.failedStep ?? 'unknown'} — see each step's result${json ? ' in the JSON on stdout' : ' above'}` };
    }
    case 'watch': {
      // J2 P4: register/list/delete WITHOUT waiting — the idle-parent pattern:
      // register, print the watchId, exit; the wake arrives via the watch-wake
      // mod (Claude Code) or the server's onFire (Pi sessions).
      const sessionId = args.positional[0];
      const sub = args.positional[1];
      if (!sessionId || !sub) throw new UsageError('watch needs <sessionId> register|list|delete');
      if (sub === 'register') {
        const conditionsFlag = flagString(args, 'conditions');
        if (!conditionsFlag) throw new UsageError('watch register needs --conditions (agent_end|goal_end|paused|stalled|question:TEXT|deadline:S)');
        // W2h (contract 1.62.0): a known goal id keys goal conditions on the
        // top-level dataMatch {goalId} — never woken by a reused child's old goal.
        const goalId = flagString(args, 'goal-id');
        const conditions = parseConditionList(conditionsFlag, flagString(args, 'objective'), goalId);
        const fireIfSettled = args.flags.has('fire-if-settled') ? true : undefined;
        const pin = args.flags.has('pin') ? true : undefined;
        const body = await getClient().registerWatch(sessionId, {
          conditions,
          ...(flagString(args, 'label') !== undefined ? { label: flagString(args, 'label') } : {}),
          ...(fireIfSettled !== undefined ? { fireIfSettled } : {}),
          ...(pin !== undefined ? { pin } : {}),
        });
        return output(json, body, (value) => {
          const watch = value as { watchId: string; status?: string };
          if (args.flags.has('id-only')) return watch.watchId;
          return `watch ${watch.watchId} (${watch.status ?? 'active'})`;
        });
      }
      if (sub === 'list') {
        const watch = await getClient().getWatch(sessionId);
        return output(json, { watch }, (value) => {
          const entry = (value as { watch: Record<string, unknown> | null }).watch;
          if (!entry) return 'no watch registered';
          if (args.flags.has('id-only')) return String(entry.watchId);
          return `watch ${String(entry.watchId)} status=${String(entry.status ?? 'unknown')} firings=${String(entry.firingCount ?? 0)}${entry.allFired ? ' (all fired)' : ''}${entry.label ? ` label=${String(entry.label)}` : ''}`;
        });
      }
      if (sub === 'delete') {
        // 04-correction A1: fail closed. A delete carries the server's CAS
        // precondition (expectedGeneration) from --generation or from a fresh
        // read; when NO generation is available (nothing registered, or a
        // read without one) the unconditional delete is REFUSED — exit 19 —
        // unless the caller passes --force-unconditional, the documented
        // legacy escape. 04-correction A2: the acknowledgement is validated
        // (success:true, watchId present, generation equal to the one sent)
        // before anything is reported as deleted.
        const force = args.flags.has('force-unconditional');
        let expectedGeneration = flagString(args, 'generation');
        if (expectedGeneration === undefined && !force) {
          const watch = await getClient().getWatch(sessionId);
          if (!watch) {
            return {
              exitCode: 19,
              stderr: `pi-orch: no watch registered for ${sessionId} — refusing an unconditional delete (pass --generation <g> to target a known watch, or --force-unconditional for the legacy blind delete)`,
            };
          }
          if (watch.generation === undefined) {
            return {
              exitCode: 19,
              stderr: `pi-orch: the watch on ${sessionId} reported no generation — refusing an unconditional delete (pass --generation <g>, or --force-unconditional for the legacy blind delete)`,
            };
          }
          expectedGeneration = watch.generation;
        }
        try {
          const body = await getClient().deleteWatch(sessionId, expectedGeneration !== undefined ? { expectedGeneration } : undefined);
          return output(json, body, (value) => {
            const deleted = value as { generation?: string };
            return `watch deleted${deleted.generation ? ` (generation ${deleted.generation})` : ''}`;
          });
        } catch (error) {
          const mismatch = error as { code?: string; expectedGeneration?: string; currentGeneration?: string; message?: string };
          if (mismatch.code === 'WATCH_GENERATION_MISMATCH') {
            return {
              exitCode: 19,
              stderr: `pi-orch: WATCH_GENERATION_MISMATCH — deleted nothing; the watch was replaced since it was read (expected ${mismatch.expectedGeneration ?? 'unknown'}, current ${mismatch.currentGeneration ?? 'unknown'})`,
            };
          }
          if (mismatch.code === 'WATCH_DELETE_ACK_FAILED') {
            return {
              exitCode: 19,
              stderr: mismatch.message ?? 'pi-orch: WATCH_DELETE_ACK_FAILED — nothing is reported as deleted',
            };
          }
          throw error;
        }
      }
      throw new UsageError(`unknown watch subcommand '${sub}' (register|list|delete — the verb never waits)`);
    }
    case 'prompt': {
      const sessionId = args.positional[0];
      if (!sessionId) throw new UsageError('prompt needs <sessionId>');
      const message = flagString(args, 'message');
      if (message === undefined) throw new UsageError('prompt needs --message');
      const preflight = preflightFrom(args);
      const body = await getClient().prompt(sessionId, {
        message,
        mode: flagString(args, 'mode'),
        detach: !args.flags.has('no-detach'),
        idempotencyKey: flagString(args, 'idempotency-key'),
        verbosity: flagString(args, 'verbosity'),
        requireActiveTurn: args.flags.has('require-active-turn') ? true : undefined,
        preflight,
        completionTemplate: args.flags.has('no-completion-template') ? false : undefined,
        // Correction 01 item 4: counting owner for the prompt-side route gate.
        ...(flagString(args, 'owner') !== undefined ? { routeOwner: flagString(args, 'owner') } : {}),
      });
      return output(json, body, (value) => {
        const prompt = value as { runId: string; duplicate: boolean; dispatchMode?: string; queueDepth?: number; deliver?: { chosen: string; reason: string } };
        if (args.flags.has('id-only')) return prompt.runId;
        return [
          `run ${prompt.runId}${prompt.duplicate ? ' (duplicate: idempotent replay)' : ''}`,
          prompt.dispatchMode ? `dispatch ${prompt.dispatchMode}` : undefined,
          prompt.deliver ? `delivered ${prompt.deliver.chosen} — ${prompt.deliver.reason}` : undefined,
          prompt.queueDepth !== undefined ? `queue depth ${prompt.queueDepth}` : undefined,
        ]
          .filter(Boolean)
          .join('\n');
      });
    }
    case 'wait': {
      const deadlineSeconds = flagNumber(args, 'deadline') ?? 1800;
      const objective = flagString(args, 'objective');
      const goalId = flagString(args, 'goal-id');
      const conditionsFlag = flagString(args, 'conditions');
      // 02-correction 5: --slice never did anything; accepted as a deprecated
      // no-op so existing callers do not break silently.
      const sliceNote = args.flags.has('slice')
        ? 'pi-orch: note — --slice is a deprecated no-op (it never had any effect); it will be removed in a future release'
        : undefined;
      if (args.flags.has('all') || args.flags.has('any')) {
        const mode = args.flags.has('all') ? 'all' as const : 'any' as const;
        if (args.positional.length === 0) throw new UsageError(`wait --${mode} needs at least one <sessionId>[@<runId>]`);
        const children = args.positional.map((token) => {
          const at = token.indexOf('@');
          return at === -1 ? { sessionId: token } : { sessionId: token.slice(0, at), runId: token.slice(at + 1) };
        });
        const body = await getClient().waitMany({ mode, children, objective, deadlineMs: deadlineSeconds * 1000, label: flagString(args, 'label') });
        const stdout = json ? `${JSON.stringify(body, null, 2)}` : body.children
          .map((child) => `${child.sessionId}: ${child.outcome?.kind ?? 'no outcome'}`)
          .join('\n');
        return { exitCode: body.exitCode, stdout, ...(sliceNote ? { stderr: sliceNote } : {}) };
      }
      const sessionId = args.positional[0];
      if (!sessionId) throw new UsageError('wait needs <sessionId>');
      // C3b correction 01 item 1: no pre-baked default conditions — the client
      // detects an active goal when neither --conditions nor --objective is
      // given and applies goal or plain conditions AFTER detection.
      const conditions = conditionsFlag ? parseConditionList(conditionsFlag, objective, goalId) : undefined;
      const outcome = await getClient().wait({
        sessionId,
        runId: flagString(args, 'run-id'),
        conditions,
        objective,
        ...(goalId !== undefined ? { goalId } : {}),
        deadlineMs: deadlineSeconds * 1000,
        label: flagString(args, 'label'),
      });
      const exitCode = exitCodeFor({ kind: outcome.kind });
      const stdout = json ? `${JSON.stringify(outcome, null, 2)}` : `wait: ${outcome.kind}${outcome.note ? ` — ${outcome.note as string}` : ''}`;
      const waitStderr = exitCode === 0
        ? sliceNote
        : [stdout, sliceNote].filter(Boolean).join('\n');
      return { exitCode, stdout, ...(waitStderr !== undefined ? { stderr: waitStderr } : {}) };
    }
    case 'result': {
      const runId = args.positional[0];
      if (!runId) throw new UsageError('result needs <runId>');
      const wantFinal = args.flags.has('final');
      const body = await getClient().result(runId, { includeTranscript: args.flags.has('transcript'), ...(wantFinal ? { final: true } : {}) });
      if (wantFinal && !json) {
        const final = (body as { final?: { source: string; text?: string; completion?: unknown; note?: string } }).final;
        if (final?.text) return { exitCode: 0, stdout: final.text };
        if (final?.completion) return { exitCode: 0, stdout: JSON.stringify(final.completion, null, 2) };
        return { exitCode: 0, stdout: `(${final?.note ?? 'no final answer found'})` };
      }
      return output(json, body, (value) => {
        const result = value as { status: string; finalText?: string; outputClass?: 'command' | 'final_text' | 'no_text'; outputClassBasis?: string; evidence: { transcript: string } };
        // I1 (H2 item 1): a handler-return receipt is a COMMAND — it has no
        // final text by design, so it must not read as an empty final answer.
        const outputLine = result.outputClass === 'command'
          ? `output command (slash-command handler return${result.outputClassBasis ? `: ${result.outputClassBasis}` : ''} — no final text is expected on this receipt)`
          : (result.finalText ?? '(no final text on the receipt — read the transcript)');
        return [
          `status ${result.status}`,
          outputLine,
          `transcript ${result.evidence.transcript}`,
        ].join('\n');
      });
    }
    case 'verify': {
      // C3b: re-check the child's completion claims against the filesystem.
      // Read-only; only the parent-named --rerun command is ever executed.
      const sessionId = args.positional[0];
      if (!sessionId) throw new UsageError('verify needs <sessionId>');
      const rerunTimeout = flagNumber(args, 'rerun-timeout');
      // W2-g: the brief's GATES block, parsed BEFORE the client factory runs.
      let gates: Gate[] | undefined;
      const gatesFile = flagString(args, 'gates-file');
      if (args.flags.has('gates-file') && gatesFile === undefined) throw new UsageError('--gates-file needs a path');
      if (gatesFile !== undefined) {
        let text: string;
        try {
          text = readFileSync(gatesFile, 'utf8');
        } catch (error) {
          throw new UsageError(`--gates-file ${gatesFile}: ${(error as Error).message}`);
        }
        const parsed = parseGatesBlock(text);
        if (!parsed.found) throw new UsageError(`--gates-file ${gatesFile}: no 'GATES:' block found (a line 'GATES:' followed by '- <command> → <expected exit>' lines)`);
        if (parsed.malformed.length > 0) throw new UsageError(`--gates-file ${gatesFile}: malformed gate line(s): ${parsed.malformed.join(' | ')} (expected '- <command> → <expected exit>')`);
        if (parsed.gates.length === 0) throw new UsageError(`--gates-file ${gatesFile}: the GATES: block has no gates`);
        gates = parsed.gates;
      }
      const gateTimeout = flagNumber(args, 'gate-timeout');
      if (args.flags.has('gate-timeout') && (gateTimeout === undefined || !(gateTimeout > 0))) throw new UsageError('--gate-timeout must be a positive number of seconds');
      const body = await getClient().verify({
        ...(gates !== undefined ? { gates } : {}),
        ...(gateTimeout !== undefined ? { gateTimeoutMs: gateTimeout * 1000 } : {}),
        sessionId,
        ...(flagString(args, 'run-id') !== undefined ? { runId: flagString(args, 'run-id') } : {}),
        ...(flagString(args, 'since') !== undefined ? { since: flagString(args, 'since') } : {}),
        ...(flagString(args, 'rerun') !== undefined ? { rerun: flagString(args, 'rerun') } : {}),
        ...(rerunTimeout !== undefined ? { rerunTimeoutMs: rerunTimeout * 1000 } : {}),
        ...(flagString(args, 'cwd') !== undefined ? { cwd: flagString(args, 'cwd') } : {}),
        ...(flagString(args, 'repo') !== undefined ? { repo: flagString(args, 'repo') } : {}),
      });
      const verdict = (body as { verdict: string }).verdict;
      const exitCode = VERIFY_EXIT_CODES[verdict as 'verified' | 'contradicted' | 'unverifiable'] ?? 1;
      return {
        exitCode,
        stdout: json ? `${JSON.stringify(body, null, 2)}` : renderVerifyHuman(body as unknown as { verdict: string; claims: Array<{ kind: string; claim: string; result: string; detail?: string }>; summary: string }),
      };
    }
    case 'cleanup': {
      const sessionId = args.positional[0];
      const owner = flagString(args, 'owner');
      if (!sessionId && owner && !args.flags.has('lease') && !args.flags.has('watch')) {
        // W2c verb 6: bulk — every ledger child of this owner, none of anyone else's.
        const report = await getClient().cleanupOwner(owner);
        const lines = report.children.map((child) => `${child.sessionId}: watch=${child.watchDeleted ? 'deleted' : 'none'} lease=${child.released ? 'released' : 'none'} deleted=${child.deleted}${child.error ? ` ERROR ${child.error}` : ''}${child.notes.length > 0 ? ` (${child.notes.join('; ')})` : ''}`);
        lines.push(`owner ${owner}: ${report.children.length} child(ren) processed, ${report.children.filter((child) => child.deleted).length} deleted${report.ok ? '' : ' — SOME FAILED (re-run to retry; failed children stay in the ledger)'}`);
        const stdout = json ? `${JSON.stringify(report, null, 2)}` : lines.join('\n');
        return report.ok ? { exitCode: 0, stdout } : { exitCode: 1, stdout, stderr: 'pi-orch: cleanup --owner: at least one child could not be fully cleaned (see the report)' };
      }
      if (!sessionId) throw new UsageError('cleanup needs <sessionId>, or --owner <id> alone to clean every ledger child of that owner');
      const body = await getClient().cleanup(sessionId, {
        leaseId: flagString(args, 'lease'),
        ownerId: flagString(args, 'owner'),
        watchId: flagString(args, 'watch'),
      });
      return output(json, body, (value) => {
        const cleanup = value as { released: boolean; deleted: boolean; notes: string[] };
        return [`released ${cleanup.released}`, `deleted ${cleanup.deleted}`, ...cleanup.notes].join('\n');
      });
    }
    case 'archive':
    case 'unarchive': {
      // Step 1k (contract 1.65.0): the archive verbs. The capability gate and
      // the acknowledgement check live in the client; this only validates the
      // command line (a bad --updated-at is a usage error before any request).
      const sessionId = args.positional[0];
      if (!sessionId) throw new UsageError(`${args.verb} needs <sessionId>`);
      if (args.positional.length > 1) throw new UsageError(`${args.verb} takes one <sessionId>, got ${args.positional.length}`);
      const updatedAt = flagNumber(args, 'updated-at');
      if (args.flags.has('updated-at') && (updatedAt === undefined || !Number.isInteger(updatedAt) || updatedAt <= 0)) {
        throw new UsageError('--updated-at must be a positive epoch-ms integer (the last-writer-wins stamp of the archive record)');
      }
      const options = updatedAt !== undefined ? { updatedAt } : undefined;
      const archiving = args.verb === 'archive';
      const body = archiving ? await getClient().archive(sessionId, options) : await getClient().unarchive(sessionId, options);
      return output(json, body, (value) => {
        const result = value as { sessionId: string; archived: boolean; archivedAt?: number };
        if (archiving) {
          return [
            `archived ${result.sessionId}${result.archivedAt !== undefined ? ` (archivedAt ${result.archivedAt})` : ''}`,
            'the archived flag on every list surface flips with it (one archive state, not two); the retention funnel keys on archivedAt',
          ].join('\n');
        }
        return `unarchived ${result.sessionId} (the archived flag and its dwell stamp are cleared)`;
      });
    }
    case 'status': {
      const sessionId = args.positional[0];
      const parent = flagString(args, 'parent');
      const owner = flagString(args, 'owner');
      // J2 P5: the external-parent lineage — Claude Code parents' children
      // carry only the retention ownerId, never a parentSessionId.
      if (owner) {
        if (sessionId || parent) throw new UsageError('--owner cannot combine with a sessionId or --parent');
        const body = await getClient().status({ owner });
        return output(json, body, (value) => {
          const status = value as { owner?: string; pruned?: number; children: Array<Record<string, unknown>> };
          const lines = status.children.map((child) => `${String(child.sessionId)} busy=${String(child.busy)} goal=${String(child.goalStatus)} last=${String((child.lastRun as { status?: string } | undefined)?.status)}${classSuffix(child)}${nativeParentSuffix(child)}${interruptionSuffix(child)}`);
          lines.push(`owner ${String(status.owner)}: ${status.children.length} child(ren), ${String(status.pruned ?? 0)} stale ledger entr(y/ies) pruned`);
          return lines.join('\n');
        });
      }
      if (!sessionId && !parent) throw new UsageError('status needs <sessionId>, --parent <id> or --owner <id>');
      const body = await getClient().status({ sessionId, parent });
      return output(json, body, (value) => {
        const status = value as { children: Array<Record<string, unknown>> };
        return status.children
          .map((child) => `${String(child.sessionId)} busy=${String(child.busy)} goal=${String(child.goalStatus)} last=${String((child.lastRun as { status?: string } | undefined)?.status)}${classSuffix(child)}${interruptionSuffix(child)}`)
          .join('\n');
      });
    }
    default:
      throw new UsageError(`unknown verb '${args.verb}'`);
  }
}

/**
 * Wave K: the interruption suffix on a status child line, present only when
 * the server holds interruption facts for the child's goal.
 */
function interruptionSuffix(child: Record<string, unknown>): string {
  const facts = child.goalInterruption as { cause?: string; continueCount?: number; autoContinued?: boolean } | undefined;
  if (!facts) return '';
  return ` interrupted cause=${facts.cause ?? 'unknown'} continueCount=${facts.continueCount ?? 0} autoContinued=${facts.autoContinued === true}`;
}

/**
 * Step 1i.2 C (criterion 3): the native parent a child was spawned with,
 * shown on the `status --owner` line when the ledger recorded one.
 */
function nativeParentSuffix(child: Record<string, unknown>): string {
  const nativeParent = child.nativeParentSessionId;
  return typeof nativeParent === 'string' && nativeParent !== '' ? ` nativeParent=${nativeParent}` : '';
}

/**
 * Step 1k (contract 1.65.0): the class a child's line carries — only when the
 * SERVER echoed one (a registry-known validation session). Nothing is shown
 * for an absent class: the client never infers a class from the ledger.
 */
function classSuffix(child: Record<string, unknown>): string {
  const sessionClass = child.sessionClass;
  return typeof sessionClass === 'string' && sessionClass !== '' ? ` class=${sessionClass}` : '';
}

function goalLine(value: unknown): string {
  const goal = value as { status?: string; objective?: string };
  return `goal ${goal.status ?? 'unknown'}${goal.objective ? ` — ${goal.objective.slice(0, 80)}` : ''}`;
}

function renderVerifyHuman(body: { verdict: string; claims: Array<{ kind: string; claim: string; result: string; detail?: string }>; summary: string }): string {
  const lines = body.claims.map((claim) => `  ${claim.kind}\t${claim.claim}\t${claim.result}${claim.detail ? ` — ${claim.detail}` : ''}`);
  return [`verify: ${body.verdict}`, ...lines, body.summary].join('\n');
}

function waitForSlotSeconds(args: ParsedArgs): number {
  const seconds = flagNumber(args, 'wait-for-slot');
  if (seconds === undefined || seconds <= 0) throw new UsageError('--wait-for-slot must be a positive number of seconds');
  return seconds * 1000;
}

/** W2h: the --wait-admission budget in seconds, as a usage error before any request. */
function waitAdmissionSeconds(args: ParsedArgs): number {
  const seconds = flagNumber(args, 'wait-admission');
  if (seconds === undefined || seconds <= 0) throw new UsageError('--wait-admission must be a positive number of seconds');
  return seconds * 1000;
}

function parseConditionList(raw: string, objective: string | undefined, goalId?: string): WatchConditionSpec[] {
  const match: GoalMatch = {
    ...(goalId !== undefined && goalId !== '' ? { goalId } : {}),
    ...(objective !== undefined ? { objective } : {}),
  };
  return raw.split(',').flatMap((token) => {
    const trimmed = token.trim();
    if (trimmed === 'agent_end') return [agentEnd()];
    // 01-correction (finding F2, second path): a caller-typed --objective is
    // the RAW text; a goal spawned with the default completion template stores
    // applyGoalObjectiveTemplate(raw), and the server matches dataMatch by
    // strict equality. Register every form pi-orch knows (the same rule as
    // callerObjectiveConditions) so the watch can actually fire; an
    // already-stored objective yields one form. No objective = no filter.
    // W2h: a known goalId keys on the top-level id instead (contract 1.62.0);
    // `stalled` matches the top-level stalled goal_state.
    if (trimmed === 'goal_end') return goalId !== undefined && goalId !== '' ? [goalEndMatch(match)] : goalObjectiveForms(objective).map((form) => goalEnd(form));
    if (trimmed === 'paused') return goalId !== undefined && goalId !== '' ? [goalPausedMatch(match)] : goalObjectiveForms(objective).map((form) => goalPaused(form));
    if (trimmed === 'stalled') return [stalledCondition(match)];
    if (trimmed.startsWith('question:')) return [questionSentinel(trimmed.slice('question:'.length))];
    if (trimmed.startsWith('deadline:')) return [deadlineCondition(Number(trimmed.slice('deadline:'.length)))];
    throw new UsageError(`unknown condition '${trimmed}' (agent_end|goal_end|paused|stalled|question:TEXT|deadline:S)`);
  });
}

/**
 * The objective forms a `--conditions goal_end|paused` token must match: the
 * caller's raw form plus its stored (templated) expansion, or a single
 * unfiltered condition when no objective was given.
 */
function goalObjectiveForms(objective: string | undefined): Array<string | undefined> {
  return objective === undefined ? [undefined] : goalObjectiveConditionForms(objective);
}

function mapError(error: unknown): CliResult {
  const anyError = error as { code?: string; status?: number; httpCode?: string; failures?: unknown; retryAfterSeconds?: number; message?: string; hint?: string; details?: string; data?: Record<string, unknown> };
  const code = anyError.httpCode ?? anyError.code;
  // Correction 04 item 3: an unknown create outcome gets a distinct exit code
  // and a machine-readable {outcome, hint} body telling the caller to
  // reconcile — never to blindly re-spawn.
  const rawMessage = anyError.message ?? String(error);
  if (code === 'CREATE_UNKNOWN') {
    let hint = anyError.hint;
    if (!hint && anyError.details) {
      try { hint = (JSON.parse(anyError.details) as { hint?: string }).hint; } catch { hint = anyError.details; }
    }
    return {
      exitCode: 18,
      stdout: `${JSON.stringify({ outcome: 'unknown', hint: hint ?? 'reconcile with status --parent before re-spawning' }, null, 2)}`,
      stderr: `pi-orch: ${rawMessage}`,
    };
  }
  const lines = [code ? `pi-orch: ${code}: ${rawMessage}` : rawMessage.startsWith('pi-orch:') ? rawMessage : `pi-orch: ${rawMessage}`];
  if (anyError.failures !== undefined) lines.push(`failures: ${JSON.stringify(anyError.failures)}`);
  // W2h (W2-f, contract 1.62.0): name quarantined admission debt for what it
  // is — the refusal is quarantined leases, not free capacity — and point at
  // the wait flag; without it the caller decides, never a silent sit-out.
  if (code === 'ADMISSION_CAPACITY_EXHAUSTED' && (anyError.data as { reason?: unknown } | undefined)?.reason === 'quarantined_debt') {
    const data = anyError.data ?? {};
    const runs = typeof data.quarantinedRuns === 'number'
      ? ` (${data.quarantinedRuns} quarantined run(s)${typeof data.quarantinedOldestAgeMs === 'number' ? `, oldest ${Math.round(data.quarantinedOldestAgeMs / 1000)}s` : ''})`
      : '';
    lines.push(`quarantined admission debt${runs}: the refusal is quarantined leases, not free capacity — retry with 'spawn --wait-admission S' to wait it out, or wait for the quarantine to clear`);
  }
  // W0d: the server's typed profile-capacity refusal (429, contract 1.61.0)
  // happens BEFORE any run receipt, so it is the same class as the local
  // route-limit refusal: exit 25, with the profile cap named and the
  // owner-authorised overflow route spelled out — never a bare HTTP error.
  if (code === 'PROFILE_CAPACITY_EXHAUSTED') {
    const data = anyError.data ?? {};
    const profile: RouteLimitProfile = {
      profileId: typeof data.profileId === 'string' ? data.profileId : 'unknown',
      ...(typeof data.maxConcurrent === 'number' ? { maxConcurrent: data.maxConcurrent } : {}),
      ...(typeof data.active === 'number' ? { active: data.active } : {}),
    };
    lines.push(profileCapacityRefusalLine(profile));
    if (anyError.retryAfterSeconds !== undefined) lines.push(`retry-after: ${anyError.retryAfterSeconds}s`);
    return { exitCode: 25, stderr: lines.join('\n') };
  }
  const message = lines.join('\n');
  if (code !== undefined && code in ERROR_CODE_EXIT_CODES) {
    return { exitCode: ERROR_CODE_EXIT_CODES[code] ?? 1, stderr: message };
  }
  if (anyError.status === 429 || anyError.status === 503) {
    if (anyError.retryAfterSeconds !== undefined) {
      return { exitCode: 10, stderr: `${message}\nretry-after: ${anyError.retryAfterSeconds}s` };
    }
    return { exitCode: 10, stderr: message };
  }
  if (anyError.status === 409) return { exitCode: 12, stderr: message };
  return { exitCode: 1, stderr: message };
}

function output<T>(json: boolean, body: T, human: (value: T) => string): CliResult {
  return { exitCode: 0, stdout: json ? `${JSON.stringify(body, null, 2)}` : human(body) };
}

/** J2 P1/P2: printed on stderr (never an error) when a goal is armed without an explicit budget. */
const DEFAULT_BUDGET_NOTE = 'pi-orch: note — no --goal-budget-tokens given; the server default budget is 5,000,000 tokens, which pauses long goals mid-run';

/** 02-correction 1: validate the CLI-assembled goal fields as a USAGE error (exit 2) before any request. */
function validatedGoalFields(goal: { objective: string; maxTurns?: number; verifyCommand?: string; budgetTokens?: number }): void {
  try {
    validateGoalFields(goal);
  } catch (error) {
    if (error instanceof GoalFieldValidationError) throw new UsageError(error.message.replace(/^pi-orch: /, ''));
    throw error;
  }
}

// ─── process entry ───────────────────────────────────────────────────────────

export function makeClientFactory(argv: string[]): (config: { parentSessionId?: string; nativeParentSessionId?: string }) => ClientLike {
  const args = parseArgs(argv);
  const socket = flagString(args, 'socket') ?? process.env.PI_WEB_UI_SOCKET ?? defaultSocketPath(process.env);
  const tokenPath = flagString(args, 'token-path') ?? process.env.PI_WEB_UI_TOKEN_PATH ?? defaultTokenPath(process.env);
  const apiBase = flagString(args, 'api-base') ?? process.env.PI_WEB_UI_API_BASE;
  // Correction 03 item 4: the route-limit flags are parsed LAZILY, inside the
  // closure — runCli calls the factory within its own try, so a junk value
  // surfaces as a UsageError → exit 2 with the usage text, never an uncaught
  // stack from main() before runCli can map it.
  let routeLimits: Record<string, number> | undefined;
  return ({ parentSessionId, nativeParentSessionId }) => {
    routeLimits ??= mergeRouteLimits(process.env, routeLimitOverrides(args.repeatable.get('route-limit') ?? []));
    const token = readToken(tokenPath);
    return new PiOrchClient({
      transport: { socketPath: apiBase ? undefined : socket, apiBase, token },
      parentSessionId,
      nativeParentSessionId,
      routeLimits,
    }) as unknown as ClientLike;
  };
}

/**
 * The production deps for one invocation. Exported so a test can inspect the
 * wiring without running it (the resolver is only enterable through
 * `deps.selfSession`, so a fake there means no test ever spawns a process).
 */
export function makeCliDeps(processObject: NodeJS.Process): CliDeps {
  return {
    env: processObject.env,
    stdout: (line) => processObject.stdout.write(`${line}\n`),
    stderr: (line) => processObject.stderr.write(`${line}\n`),
    randomId: () => `piorch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    client: makeClientFactory(processObject.argv.slice(2)),
    // J3: the real self-session resolver (`agent-os board self --json`, argv, no
    // shell, 3000 ms hard timeout). Its runner is a pure seam, so the parsing
    // and failure rules are tested without spawning anything.
    selfSession: (options) => resolveSelfSession({ env: options.env, run: runSelfResolverProcess }),
  };
}

export async function main(processObject: NodeJS.Process): Promise<void> {
  const argv = processObject.argv.slice(2);
  const deps: CliDeps = makeCliDeps(processObject);
  const startedAt = Date.now();
  const result = await runCli(argv, deps);
  // W2-e: one audit record per invocation; best-effort, never fails the command.
  try {
    appendAuditRecord(defaultAuditPath(processObject.env), auditRecordFor(argv, result, processObject.env, Date.now() - startedAt));
  } catch {
    // ignored
  }
  if (result.stdout !== undefined) deps.stdout(result.stdout);
  // J2 P1/P2: stderr prints whenever present — success notes (the 5M default
  // budget note) must reach the caller, not just errors.
  if (result.stderr !== undefined) deps.stderr(result.stderr);
  processObject.exitCode = result.exitCode;
}

const invokedDirectly = process.argv[1]?.endsWith('cli.ts') || process.argv[1]?.endsWith('pi-orch');
if (invokedDirectly) void main(process);
