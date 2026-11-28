/**
 * The wait verb: watch-based, idle until woken, with a deadline. The process
 * blocks inside the server's long poll (GET /watches/wait) — it never sleeps
 * in a polling loop. Receipt reconciliation happens at slice boundaries (once
 * per long-poll return, bounded) so receipt-only terminals that emit no event
 * (NEVER_STARTED, RUN_TRANSPORT_LOST, cancelled) surface without polling.
 *
 * Restart survival: a broken long poll is reconnected with the SAME cursor; if
 * the watch itself is gone (404) or detached, it is re-registered with
 * fireIfSettled:true so a child that settled during downtime yields one
 * reconciled firing, and the cursor resets to 0 for the new ledger.
 */

import { defaultConditions, callerObjectiveConditions, type GoalMatch } from './builders.ts';
import type { WatchConditionSpec } from './parsers.ts';
import { OUTCOME_EXIT_CODES } from './exit-codes.ts';
import { classifyReceipt, isTerminalReceipt, parseWatchesWait, type Receipt, type ReceiptClassification } from './parsers.ts';

/**
 * Wave K (contract 1.60.0): the additive interruption facts the server puts
 * on the goal projection (GET /sessions/:id/goal) and on every goal_state
 * event's data (which also carries top-level `autoContinued` for watch
 * matching). After K's 03-correction scope cut, a VISIBLE stop (never
 * auto-continued) has one of exactly these causes: `restart_interruption` or
 * `rehydrate_pause` that could not be continued, `second_transient`,
 * `continue_failed` (ambiguous or unverified delivery), or
 * `unsupported_runtime` (non-Pi goals, boot sweep only). `autoContinued:
 * true` marks the one automatic continue (restart interruptions only).
 */
export interface GoalInterruptionFacts {
  cause?: string;
  source?: string;
  detectedAt?: number;
  continueCount?: number;
  autoContinued?: boolean;
  continueNote?: string;
  inFlightToolCall?: { name: string; argsSummary: string } | null;
}

export interface WaitDeps {
  longPoll(input: { ids: string[]; cursor?: string; timeoutMs: number }): Promise<{ kind: 'fired'; body: unknown } | { kind: 'timeout' }>;
  getReceipt(runId: string): Promise<Receipt>;
  getSessionEvidence(sessionId: string): Promise<{ runs: Array<{ runId?: string; status?: string; errorCode?: string }> }>;
  /** Existence preflight: null when the registry has no such session (404). */
  getSession(sessionId: string): Promise<{ sessionId: string; status?: string } | null>;
  /** Goal projection for goal_end classification (correction 04 item 1), Wave K interruption facts, and the W2h goalId/stalled facts. */
  getGoal(sessionId: string): Promise<{ status?: string; objective?: string; goalId?: string; stalled?: boolean; stalledForMs?: number; pausedReason?: string | null; lastReason?: string | null; interruption?: GoalInterruptionFacts }>;
  registerWatch(sessionId: string, body: Record<string, unknown>): Promise<{ watchId: string; status?: string }>;
  getWatch(sessionId: string): Promise<{ watchId: string; status?: string; conditions?: Array<{ id?: string; spec?: Record<string, unknown> }>; label?: string } | null>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

/**
 * Wave K: `autoContinues` rides on every GOAL wait's result (0 when none); a
 * visible stop (not auto-continued) carries the projection's `interruption`
 * facts on the `interrupted` outcome.
 */
export type WaitOutcome = WaitOutcomeBody & { autoContinues?: number };

type WaitOutcomeBody =
  | { kind: 'completed'; receipt?: Receipt; note?: string }
  | { kind: 'failed'; receipt?: Receipt; note?: string }
  | { kind: 'never_started'; receipt?: Receipt; note?: string }
  | { kind: 'budget_exceeded'; receipt?: Receipt; note?: string }
  | { kind: 'transport_lost'; receipt?: Receipt; note?: string }
  | { kind: 'prompt_not_executed'; receipt?: Receipt; note?: string }
  | { kind: 'turn_stalled'; receipt?: Receipt; note?: string }
  | { kind: 'interrupted'; receipt?: Receipt; interruptedByRestart: boolean; interruption?: GoalInterruptionFacts; note?: string }
  | { kind: 'cancelled'; receipt?: Receipt; note?: string }
  | { kind: 'paused'; evidence?: string; note?: string }
  | { kind: 'question'; evidence?: string; note?: string }
  | { kind: 'goal_achieved'; evidence?: string; note?: string }
  | { kind: 'goal_failed'; evidence?: string; note?: string }
  | { kind: 'deadline'; note?: string }
  | { kind: 'run_not_found'; note?: string }
  | { kind: 'session_not_found'; note?: string }
  | { kind: 'goal_cleared'; evidence?: string; note?: string }
  | { kind: 'watch_conflict'; note?: string };

export interface WaitOptions {
  sessionId: string;
  runId?: string;
  conditions?: WatchConditionSpec[];
  objective?: string;
  /**
   * W2h (contract 1.62.0): the stable goal identity, when pi-orch knows it
   * (an explicit --goal-id, or the spawn ledger filled by `goal start` /
   * `goal show` / goal detection). With an id the goal conditions match the
   * top-level `dataMatch {goalId}` instead of the objective forms, so a reused
   * child's OLD goal cannot wake the wait.
   */
  goalId?: string;
  /**
   * I1: true when {@link objective} was auto-DETECTED from the goal projection
   * (waitOnChild / waitOnChildren per-child detection). The projection carries
   * the STORED objective, so the single-form default conditions are exact. A
   * caller-supplied objective (the raw `spawn --goal-objective` form) needs
   * the dual-form {@link callerObjectiveConditions} instead.
   */
  objectiveFromProjection?: boolean;
  /** Overall deadline in ms (client-side). */
  deadlineMs: number;
  /** Long-poll slice in ms; the server caps any single wait at 300000. */
  sliceMs?: number;
  label?: string;
  deps: WaitDeps;
}

const MAX_SLICE_MS = 300_000;
const RECOVERY_ATTEMPTS = 10;
const RECOVERY_BACKOFF_MS = 1_000;

/**
 * The run-less re-check bound: `agent_end` can arrive BEFORE the run receipt
 * becomes terminal (Pi Web UI's Devin service emits the closing event, then
 * persists the turn, then finishes the receipt; the contract promises no
 * ordering between them). The receipt is the truth, so a run-less wait whose
 * latest run still reads non-terminal re-reads the evidence at this short
 * interval — as a bounded long-poll slice, never a sleep loop — because the
 * once-only agent_end condition will never fire again.
 */
const RUNLESS_RECHECK_MS = 3_000;

/**
 * Correction 01 item 2: before any watch is registered, wait knows whether its
 * target exists and whether the run already ended. An unknown/malformed run id
 * or a nonexistent session returns IMMEDIATELY with a distinct outcome (exit
 * 16) instead of sitting out the full deadline — a scripting parent waiting 600
 * s for a mistyped id is exactly the loop this verb exists to remove. An
 * already-terminal receipt returns its classified outcome immediately.
 */
async function preflightWait(
  child: { sessionId: string; runId?: string; objective?: string; goalId?: string },
  deps: WaitDeps,
): Promise<WaitOutcome | null> {
  try {
    const session = await deps.getSession(child.sessionId);
    if (!session) return { kind: 'session_not_found', note: `no session ${child.sessionId} in the registry` };
  } catch {
    // Existence check is best-effort; the receipt check below is decisive.
  }
  if (!child.runId) return null;
  try {
    const receipt = await deps.getReceipt(child.runId);
    // Correction 04 item 4: a receipt that belongs to a DIFFERENT session is a
    // caller mistake (typo, stale id) — fail fast on it, never wait on it.
    if (receipt.sessionId !== child.sessionId) {
      return {
        kind: 'run_not_found',
        note: `mismatch: run ${child.runId} belongs to session ${receipt.sessionId}, not ${child.sessionId}`,
      };
    }
    const classified = fromClassification(classifyReceipt(receipt), receipt);
    // Correction 04 (run-5 lesson): an OBJECTIVE-ARMED wait does not complete
    // on the brief run's receipt while the goal is unsettled — the classified
    // goal outcome is the result (goals.md: prefer goal_end).
  if (classified?.kind === 'completed' && (child.objective !== undefined || child.goalId !== undefined)) {
      const settled = await settledGoalOutcome(child.sessionId, deps);
      if (settled) return settled;
      return null; // goal unsettled: fall through into the watch loop
    }
    return classified;
  } catch (error) {
    const status = (error as { status?: number }).status;
    const code = (error as { code?: string }).code;
    if (status === 404 || code === 'RUN_NOT_FOUND') {
      return { kind: 'run_not_found', note: `run ${child.runId} is unknown or malformed` };
    }
    return null; // transient receipt-read failure: proceed into the wait
  }
}

/**
 * C1 carried-over item: when a caller gives neither conditions nor objective,
 * read the goal projection ONCE; an ACTIVE or RUNNING goal adopts the goal
 * conditions and settlement automatically (a forgotten --objective on a goal
 * child must not produce an early false `completed` from a per-turn agent_end).
 * An unreadable projection or a settled/idle goal leaves the plain path.
 */
async function detectActiveGoal(sessionId: string, deps: WaitDeps): Promise<GoalMatch | null> {
  try {
    const goal = await deps.getGoal(sessionId);
    if ((goal.status === 'running' || goal.status === 'wrapping_up') && (goal.objective || goal.goalId)) {
      return {
        ...(goal.objective !== undefined ? { objective: goal.objective } : {}),
        ...(goal.goalId !== undefined ? { goalId: goal.goalId } : {}),
      };
    }
  } catch {
    // no readable projection: plain wait
  }
  return null;
}

const AUTO_GOAL_NOTE = 'goal auto-detected on the child (no --objective given): goal conditions and settlement used';

function withAutoGoalNote(outcome: WaitOutcome): WaitOutcome {
  if ('note' in outcome && outcome.note) return { ...outcome, note: `${outcome.note}; ${AUTO_GOAL_NOTE}` };
  return { ...outcome, note: AUTO_GOAL_NOTE } as WaitOutcome;
}

export async function waitOnChild(options: WaitOptions): Promise<WaitOutcome> {
  if (!options.conditions && !options.objective && !options.goalId) {
    const detected = await detectActiveGoal(options.sessionId, options.deps);
    if (detected) {
      const outcome = await waitOnChildCore({
        ...options,
        objective: detected.objective,
        ...(detected.goalId !== undefined ? { goalId: detected.goalId } : {}),
        objectiveFromProjection: true,
      });
      return withAutoGoalNote(outcome);
    }
  }
  return waitOnChildCore(options);
}

/**
 * Wave K: every GOAL wait (objective armed, caller-supplied or auto-detected)
 * counts the distinct auto-continues it observed and reports them as
 * `autoContinues` on the result (0 when none). A plain wait has no goal
 * conditions to see a continue with and reports nothing.
 */
async function waitOnChildCore(options: WaitOptions): Promise<WaitOutcome> {
  if (!options.objective && !options.goalId) return waitLoop(options);
  const seen = new Set<string | number>();
  const outcome = await waitLoop(options, seen);
  return { autoContinues: seen.size, ...outcome };
}

async function waitLoop(options: WaitOptions, seenAutoContinues?: Set<string | number>): Promise<WaitOutcome> {
  const { deps } = options;
  const fast = await preflightWait({ sessionId: options.sessionId, runId: options.runId, objective: options.objective, goalId: options.goalId }, deps);
  if (fast) return fast;
  const sliceMs = Math.min(options.sliceMs ?? 45_000, MAX_SLICE_MS);
  const start = deps.now();
  // W2h: a stalled goal_state is PROGRESS, never a settlement. Remember that a
  // stall was seen so the deadline outcome reports it instead of hiding it.
  const progress: { stalled: boolean } = { stalled: false };
  // I1 (H2 item 6): a CALLER objective is matched against both its raw and its
  // stored (templated) form — the server stores applyGoalObjectiveTemplate(X)
  // and compares dataMatch.objective strictly, so raw-only conditions never
  // fire. A projection-detected objective is already the stored form.
  const conditions = options.conditions ?? (options.objectiveFromProjection
    ? defaultConditions(options.objective, options.deadlineMs, options.goalId)
    : callerObjectiveConditions(options.objective, options.deadlineMs, options.goalId));
  const conditionsById = new Map(conditions.flatMap((condition) => (condition.id ? [[condition.id, condition] as const] : [])));

  let watch = await registerOrReuse(options.sessionId, conditions, options.label, deps);
  if (watch.conflict) return { kind: 'watch_conflict', note: watch.conflict };
  let watchId = watch.watchId as string;
  let cursor: string | undefined = undefined; // fresh ledger view on first registration
  let recoveryAttempts = 0;
  let receiptChecks = 0;
  // Set when a run-less agent_end found a latest run that is not terminal yet:
  // each subsequent long poll is bounded to the short re-check interval so the
  // receipt's terminal classification is read promptly (never only at the
  // deadline, because the once-only agent_end condition will not fire again).
  const runlessPending: { shortenPollMs?: number } = {};

  while (true) {
    const elapsed = deps.now() - start;
    const remaining = options.deadlineMs - elapsed;
    if (remaining <= 0) {
      return { kind: 'deadline', note: `waited ${elapsed}ms without a terminal outcome${progress.stalled ? '; the goal reported a stall (running while its session was idle) — check the child before re-waiting' : ''}` };
    }

    let result: { kind: 'fired'; body: unknown } | { kind: 'timeout' };
    try {
      const slice = Math.min(sliceMs, remaining);
      result = await deps.longPoll({ ids: [watchId], cursor, timeoutMs: Math.max(1, Math.min(slice, runlessPending.shortenPollMs ?? slice)) });
    } catch {
      // Transport break or watch loss. Reconnect with bounded retries; on a
      // 404-shaped loss, re-register with fireIfSettled and reset the cursor.
      recoveryAttempts += 1;
      if (recoveryAttempts > RECOVERY_ATTEMPTS) {
        return { kind: 'deadline', note: `transport lost past ${RECOVERY_ATTEMPTS} recovery attempts` };
      }
      await deps.sleep(RECOVERY_BACKOFF_MS);
      const existing = await deps.getWatch(options.sessionId).catch(() => null);
      if (!existing || existing.status === 'detached') {
        watch = await registerOrReuse(options.sessionId, conditions, options.label, deps, true);
        if (watch.conflict) return { kind: 'watch_conflict', note: watch.conflict };
        watchId = watch.watchId as string;
        cursor = undefined; // new ledger: start at 0 so a reconciled firing is seen
      }
      continue;
    }
    recoveryAttempts = 0;

    if (result.kind === 'fired') {
      const parsed = parseWatchesWait(result.body);
      cursor = parsed.nextCursor;
      const outcome = await outcomeFromFirings(parsed.watches.flatMap((watch_) => watch_.firings), options, deps, conditionsById, () => {
        receiptChecks += 1;
        return receiptChecks;
      }, seenAutoContinues, progress, runlessPending);
      if (outcome) return outcome;
      continue;
    }

    // Slice timed out: one bounded receipt reconciliation (catches
    // receipt-only terminals), then loop back into the long poll.
    const outcome = await reconcileReceipt(options, deps, () => {
      receiptChecks += 1;
      return receiptChecks;
    }, seenAutoContinues);
    if (outcome) return outcome;
  }
}

/** Semantic condition shape for compatibility: EVERY behaviour-affecting field (correction 05 item 1); ids and labels are the only ignored values. */
function conditionShape(condition: WatchConditionSpec): Record<string, unknown> {
  return {
    type: condition.type,
    ...(condition.eventType !== undefined ? { eventType: condition.eventType } : {}),
    ...(condition.dataMatch !== undefined ? { dataMatch: condition.dataMatch } : {}),
    ...(condition.toolName !== undefined ? { toolName: condition.toolName } : {}),
    ...(condition.phase !== undefined ? { phase: condition.phase } : {}),
    ...(condition.argIncludes !== undefined ? { argIncludes: condition.argIncludes } : {}),
    ...(condition.contains !== undefined ? { contains: condition.contains } : {}),
    ...(condition.pattern !== undefined ? { pattern: condition.pattern } : {}),
    ...(condition.patternFlags !== undefined ? { patternFlags: condition.patternFlags } : {}),
    ...(condition.source !== undefined ? { source: condition.source } : {}),
    ...(condition.afterSeconds !== undefined ? { afterSeconds: condition.afterSeconds } : {}),
    ...(condition.once !== undefined ? { once: condition.once } : {}),
  };
}

function sameConditions(a: Array<Record<string, unknown>>, b: Array<Record<string, unknown>>): boolean {
  if (a.length !== b.length) return false;
  const key = (shape: Record<string, unknown>): string => JSON.stringify(Object.keys(shape).sort().reduce((out, k) => ({ ...out, [k]: shape[k] }), {}));
  const aKeys = a.map(key).sort();
  const bKeys = b.map(key).sort();
  return aKeys.every((value, index) => value === bKeys[index]);
}

/**
 * Correction 04 item 5: an ACTIVE watch is reused only when its conditions are
 * compatible (semantically equal) AND carry no RELATIVE deadline. A deadline's
 * `afterSeconds` clock started when its watch was registered, so reusing it
 * would hand this wait someone else's — possibly spent — window and settle
 * early (audit pi-orch#5; the lane runner's D18 note documents the same failure
 * mode). Otherwise: replace only a watch this client owns (same label); a
 * foreign watch yields an explicit watch_conflict — never a silent run to the
 * deadline, never a replaced foreign observer. A watch with semantically equal
 * conditions is the SAME wait shape, so with a relative deadline in it the
 * replace path is taken: that resets the clock for this wait instead of
 * finishing on an old one.
 */
async function registerOrReuse(
  sessionId: string,
  conditions: WatchConditionSpec[],
  label: string | undefined,
  deps: WaitDeps,
  recovery = false,
): Promise<{ watchId?: string; conflict?: string }> {
  if (!recovery) {
    const existing = await deps.getWatch(sessionId).catch(() => null);
    if (existing && existing.status === 'active') {
      const existingShapes = ((existing.conditions ?? []) as Array<{ spec?: Record<string, unknown> }>).map((state) => conditionShape((state.spec ?? state) as WatchConditionSpec));
      const wantedShapes = conditions.map((condition) => conditionShape(condition));
      const sameShape = sameConditions(existingShapes, wantedShapes);
      // Relative deadlines are never reusable state (their clock belongs to the
      // registration that created them).
      const reusable = sameShape && !conditions.some((condition) => condition.afterSeconds !== undefined);
      if (reusable) {
        return { watchId: existing.watchId };
      }
      if (label !== undefined && existing.label === label) {
        // Our own watch from a previous attempt: replace it.
      } else if (!sameShape) {
        return { conflict: `session ${sessionId} has an active watch${existing.label ? ` labelled '${existing.label}'` : ''} with incompatible conditions; the client never replaces foreign watches` };
      }
      // else: same shape with a relative deadline — replace it so THIS wait
      // gets its own full window (see the note above).
    }
  }
  const body: Record<string, unknown> = { conditions };
  if (label !== undefined) body.label = label;
  body.fireIfSettled = true;
  const registered = await deps.registerWatch(sessionId, body);
  return { watchId: registered.watchId };
}

/** Correction 04 item 1: a goal_end is classified from the live projection — never assumed success. */
async function goalEndOutcome(
  sessionId: string,
  evidence: string,
  deps: WaitDeps,
  seenAutoContinues?: Set<string | number>,
): Promise<WaitOutcome> {
  // I1 (H2 item 7, restart edge): the server's B4 restart reconciliation emits
  // a SYNTHETIC goal_end — data carries interruptedByRestart: true and no
  // objective, and the condition evaluator states it in the FIRING EVIDENCE
  // ('event goal_end (interrupted by restart: …'). The projection at that
  // moment still reads running, so the projection classification below would
  // report a false goal_failed on every restart. The honest outcome for that
  // firing is interrupted.
  const restart = restartInterruptedOutcome(evidence);
  if (restart) return restart;
  try {
    const goal = await deps.getGoal(sessionId);
    switch (goal.status) {
      case 'achieved':
        return { kind: 'goal_achieved', evidence };
      case 'failed':
        return { kind: 'goal_failed', evidence, note: `goal failed (${goal.pausedReason ?? goal.lastReason ?? 'reason unknown'})` };
      case 'cleared':
        return { kind: 'goal_cleared', evidence, note: 'goal cleared — not achieved; read the session before re-arming' };
      case 'paused':
        // Wave K: a projection reading paused+interrupted is the visible stop,
        // whether it arrives via goal_state (the normal path) or is read here.
        if (goal.pausedReason === 'interrupted') return interruptedStopOutcome(goal);
        return { kind: 'paused', evidence, note: `goal paused (${goal.pausedReason ?? 'reason unknown'})` };
      default:
        // Wave K: a continue visible only on the projection (the wake was missed)
        // still counts — the wait is staying in the loop anyway.
        markAutoContinue(seenAutoContinues, goal.interruption);
        return { kind: 'goal_failed', evidence, note: `goal projection status '${String(goal.status)}' after goal_end` };
    }
  } catch {
    // Projection unreadable: a goal_end that is not provably achieved is not
    // reported as success (correction 04 item 1).
    return { kind: 'goal_failed', evidence, note: 'goal_end fired but the projection was unreadable' };
  }
}

/**
 * I1: the interrupted outcome for a restart-reconciled goal_end firing, or
 * null when the evidence is a real goal event. The marker string is the
 * server condition-evaluator's fixed evidence shape for an event whose data
 * carries interruptedByRestart (internal-api/watch/condition-evaluator.ts:
 * `event ${type} (interrupted by restart: run ${runId}, ${reason})`).
 */
function restartInterruptedOutcome(evidence: string | undefined): WaitOutcome | null {
  if (evidence === undefined || !evidence.includes('interrupted by restart')) return null;
  return {
    kind: 'interrupted',
    interruptedByRestart: true,
    note: 'goal_end fired by the server restart reconciliation — the run(s) were interrupted, the goal did not fail',
  };
}

// ─── Wave K (contract 1.60.0): auto-continue progress, visible-stop settlement ──

/** True when the condition is the top-level autoContinued goal_state condition (goalAutoContinue). */
function isAutoContinueCondition(condition: WatchConditionSpec | undefined): boolean {
  return condition?.eventType === 'goal_state'
    && (condition.dataMatch as Record<string, unknown> | undefined)?.autoContinued === true;
}

/** True when the condition is the W2h stalled-goal_state condition (stalledCondition). */
function isStalledCondition(condition: WatchConditionSpec | undefined): boolean {
  return condition?.eventType === 'goal_state'
    && (condition.dataMatch as Record<string, unknown> | undefined)?.stalled === true;
}

/** Count one distinct auto-continue, keyed by detectedAt (or the cause when the server sent none). */
function markAutoContinue(seen: Set<string | number> | undefined, interruption: GoalInterruptionFacts | undefined): void {
  if (!seen || !interruption?.autoContinued) return;
  seen.add(interruption.detectedAt ?? `cause:${interruption.cause ?? 'unknown'}`);
}

/**
 * The visible-stop outcome (Wave K): the server did NOT continue the child.
 * Exit 5; the projection's interruption facts ride on the result; the note is
 * the parent's move in one line (resume or re-dispatch).
 */
function interruptedStopOutcome(goal: { interruption?: GoalInterruptionFacts }): WaitOutcome {
  const interruption = goal.interruption;
  const cause = interruption?.cause ?? 'unknown';
  const continues = interruption?.continueCount ?? 0;
  return {
    kind: 'interrupted',
    interruptedByRestart: false,
    ...(interruption ? { interruption } : {}),
    note: `visible stop, not continued (cause ${cause}, continueCount ${continues}) — resume with goal resume / POST /goal {"action":"resume"}, or re-dispatch`,
  };
}

/**
 * Wave K: classify a goal_state firing against the live projection.
 * - auto-continued (the projection carries the continue facts, or the firing
 *   came from the top-level autoContinued condition): PROGRESS — the server
 *   carried the child across a restart interruption; count it and keep
 *   waiting in the same poll (null = no settlement).
 * - `paused` + `pausedReason: "interrupted"`: the visible stop — settle
 *   `interrupted` (exit 5) with cause and continueCount in the result.
 * - anything else: the ordinary pause, exactly as before this contract.
 */
async function goalStateFiringOutcome(
  sessionId: string,
  firing: { conditionId: string; eventType: string; evidence?: string },
  condition: WatchConditionSpec | undefined,
  deps: WaitDeps,
  seen?: Set<string | number>,
  progress?: { stalled: boolean },
): Promise<WaitOutcome | null> {
  const fromAutoContinueCondition = isAutoContinueCondition(condition);
  const fromStalledCondition = isStalledCondition(condition);
  if (fromStalledCondition) progress && (progress.stalled = true);
  try {
    const goal = await deps.getGoal(sessionId);
    if (goal.interruption?.autoContinued) {
      markAutoContinue(seen, goal.interruption);
      return null; // progress, never a settlement
    }
    // W2h: a STALLED goal is not a finished one (nor a pause) — the goal still
    // reads `running` while its session sat idle. It settles only if the
    // projection has actually settled since; otherwise the wait keeps going and
    // the stall is reported on the deadline outcome.
    if (fromStalledCondition) {
      if (goal.status === 'achieved' || goal.status === 'failed' || goal.status === 'cleared') {
        return goalEndOutcome(sessionId, firing.evidence ?? '', deps, seen);
      }
      if (goal.status === 'paused' && goal.pausedReason === 'interrupted') return interruptedStopOutcome(goal);
      return null;
    }
    if (goal.status === 'paused' && goal.pausedReason === 'interrupted') {
      return interruptedStopOutcome(goal);
    }
    if (fromAutoContinueCondition) return null; // the wake says continue; never turn it into a settlement
    return { kind: 'paused', evidence: firing.evidence, note: 'goal paused — read the session before resuming' };
  } catch {
    // Projection unreadable: an auto-continue or stalled wake stays progress;
    // any other goal_state firing keeps today's behaviour.
    if (fromAutoContinueCondition || fromStalledCondition) return null;
    return { kind: 'paused', evidence: firing.evidence, note: 'goal paused — read the session before resuming' };
  }
}

async function outcomeFromFirings(
  firings: Array<{ conditionId: string; eventType: string; evidence?: string }>,
  options: WaitOptions,
  deps: WaitDeps,
  conditionsById: Map<string, WatchConditionSpec>,
  countReceiptCheck: () => void,
  seenAutoContinues?: Set<string | number>,
  progress?: { stalled: boolean },
  runlessPending?: { shortenPollMs?: number },
): Promise<WaitOutcome | null> {
  for (const firing of firings) {
    // Correction 04 item 2: classify by the condition ID we registered —
    // normalized text firings carry the underlying event type (for example
    // `message_update`), never the literal condition type.
    const condition = conditionsById.get(firing.conditionId);
    if (condition?.type === 'text') {
      return { kind: 'question', evidence: firing.evidence, note: 'question sentinel matched' };
    }
    if (firing.eventType === 'goal_state' || condition?.eventType === 'goal_state') {
      const outcome = await goalStateFiringOutcome(options.sessionId, firing, condition, deps, seenAutoContinues, progress);
      if (outcome) return outcome;
      continue; // auto-continue / stall: progress — keep waiting in the same poll
    }
    if (firing.eventType === 'goal_end' || condition?.eventType === 'goal_end') {
      return goalEndOutcome(options.sessionId, firing.evidence ?? '', deps, seenAutoContinues);
    }
    if (firing.eventType === 'agent_end' || firing.eventType === 'deadline') {
      const evidenceState: LatestRunState = {};
      const outcome = await reconcileReceipt(options, deps, countReceiptCheck, seenAutoContinues, evidenceState);
      if (outcome) return outcome;
      if (firing.eventType === 'deadline') return { kind: 'deadline', note: 'server-side deadline condition fired; child still not terminal' };
      // agent_end without a readable receipt (e.g. no runId and no evidence
      // access): the turn ended — surface it honestly rather than waiting on.
      // C3b live-found race: NOT while a goal the one-shot probe missed is
      // active — the guard settles it instead (the exact early-false-completed
      // the carried-over acceptance item exists to kill).
      if (!options.runId) {
        if (options.objective === undefined && options.goalId === undefined) {
          const guard = await runlessGoalGuard(options.sessionId, deps, seenAutoContinues);
          if (guard === 'keep-waiting') continue;
          if (guard) return withAutoGoalNote(guard);
          // Run-less wait defect (25 Nov 2026): agent_end is NOT success. The
          // session has a latest run that is not terminal yet (the server emits
          // the closing event before it persists the turn and finishes the
          // receipt), so the wait keeps going and re-reads the evidence at a
          // short bound until the receipt classifies it or the deadline passes.
          if (evidenceState.hasRuns && !isTerminalRunStatus(evidenceState.latestStatus)) {
            if (runlessPending) runlessPending.shortenPollMs = RUNLESS_RECHECK_MS;
            continue;
          }
        }
        return { kind: 'completed', note: 'agent_end observed; no runId provided for receipt read-back' };
      }
    }
  }
  return null;
}

/**
 * What one run-less evidence read learned about the session's latest run.
 */
interface LatestRunState {
  /** True when the session's evidence held at least one run. */
  hasRuns?: boolean;
  /** The latest run's status, when the evidence carried one. */
  latestStatus?: string;
}

/** The receipt's terminal statuses (the same set `isTerminalReceipt` decides). */
function isTerminalRunStatus(status: string | undefined): boolean {
  return status !== undefined && status !== ''
    && isTerminalReceipt({ runId: 'evidence', sessionId: 'evidence', status });
}

/** Read the session's latest run once; a failed read teaches nothing and never throws. */
async function readLatestRun(
  sessionId: string,
  deps: WaitDeps,
  state?: LatestRunState,
): Promise<{ runId?: string; status?: string; errorCode?: string } | undefined> {
  try {
    const evidence = await deps.getSessionEvidence(sessionId);
    const last = evidence.runs[0];
    if (state) {
      state.hasRuns = last !== undefined;
      state.latestStatus = last?.status;
    }
    return last;
  } catch {
    return undefined;
  }
}

async function reconcileReceipt(
  options: WaitOptions,
  deps: WaitDeps,
  countReceiptCheck: () => void = () => undefined,
  seenAutoContinues?: Set<string | number>,
  evidenceState?: LatestRunState,
): Promise<WaitOutcome | null> {
  countReceiptCheck();
  try {
    if (options.runId) {
      const receipt = await deps.getReceipt(options.runId);
      const classified = fromClassification(classifyReceipt(receipt), receipt);
      // Correction 04 (run-5 lesson): for an OBJECTIVE-ARMED wait, the brief
      // run's completion is not the goal outcome (goals.md: prefer goal_end).
      // While the projection is still unsettled, keep waiting for the
      // classified goal result; when it is settled, return it classified.
      if (classified?.kind === 'completed' && (options.objective !== undefined || options.goalId !== undefined)) {
        return await settledGoalOutcome(options.sessionId, deps, seenAutoContinues) ?? null;
      }
      return classified;
    }
    const last = await readLatestRun(options.sessionId, deps, evidenceState);
    if (!last || !last.status) return null;
    if (isTerminalRunStatus(last.status)) {
      const classified = fromClassification(
        classifyReceipt({ runId: last.runId ?? 'unknown', sessionId: options.sessionId, status: last.status, errorCode: last.errorCode }),
        last.runId ? ({ runId: last.runId, sessionId: options.sessionId, status: last.status, errorCode: last.errorCode } as Receipt) : undefined,
      );
      // Correction 05 item 2: the run-less path applies the same goal
      // settlement as the run-id path — an objective-armed wait does not
      // complete on a terminal last run while the goal is unsettled.
      if (classified?.kind === 'completed' && (options.objective !== undefined || options.goalId !== undefined)) {
        return await settledGoalOutcome(options.sessionId, deps, seenAutoContinues) ?? null;
      }
      // C3b live-found race: the one-shot goal probe can run BEFORE the goal
      // engine registers (fresh spawn), so a run-less wait without --objective
      // may be on the plain path while a goal is actually active. A terminal
      // last run then must NOT end the wait — re-check the goal here (bounded:
      // once per long-poll slice) and let the goal settle it instead.
      if (classified && options.objective === undefined && options.goalId === undefined && !options.runId) {
        const guard = await runlessGoalGuard(options.sessionId, deps, seenAutoContinues);
        if (guard === 'keep-waiting') return null;
        if (guard) return withAutoGoalNote(guard);
      }
      return classified;
    }
    return null;
  } catch {
    return null; // reconciliation is best-effort; the long poll remains the wake source
  }
}

/**
 * C3b live-found race guard for the RUN-LESS path: reads the projection once
 * per reconcile. 'keep-waiting' when a goal is active (a terminal receipt must
 * not end the wait); a settled goal outcome when the projection has settled;
 * null when there is genuinely no goal (plain children keep their path).
 */
async function runlessGoalGuard(sessionId: string, deps: WaitDeps, seenAutoContinues?: Set<string | number>): Promise<WaitOutcome | 'keep-waiting' | null> {
  try {
    const goal = await deps.getGoal(sessionId);
    if (goal.status === 'running' || goal.status === 'wrapping_up') {
      // Wave K: a continue visible only on the projection still counts.
      markAutoContinue(seenAutoContinues, goal.interruption);
      return 'keep-waiting';
    }
    if (['achieved', 'failed', 'cleared', 'paused'].includes(goal.status ?? '')) {
      return goalEndOutcome(sessionId, '', deps, seenAutoContinues);
    }
  } catch {
    // unreadable projection: plain path
  }
  return null;
}

/** Read the live projection and classify it; null when the goal is still unsettled. */
async function settledGoalOutcome(sessionId: string, deps: WaitDeps, seenAutoContinues?: Set<string | number>): Promise<WaitOutcome | null> {
  try {
    const goal = await deps.getGoal(sessionId);
    switch (goal.status) {
      case 'achieved':
        return { kind: 'goal_achieved', note: 'classified from the goal projection' };
      case 'failed':
        return { kind: 'goal_failed', note: `classified from the goal projection (failed: ${goal.pausedReason ?? goal.lastReason ?? 'reason unknown'})` };
      case 'cleared':
        return { kind: 'goal_cleared', note: 'classified from the goal projection (cleared — not achieved)' };
      case 'paused':
        // Wave K: the visible stop read on the projection settles interrupted.
        if (goal.pausedReason === 'interrupted') return interruptedStopOutcome(goal);
        return { kind: 'paused', note: `classified from the goal projection (paused: ${goal.pausedReason ?? 'reason unknown'})` };
      default:
        // Wave K: a continue visible only on the projection still counts.
        markAutoContinue(seenAutoContinues, goal.interruption);
        return null; // running / wrapping_up / unknown: keep waiting
    }
  } catch {
    return null; // projection unreadable: keep waiting (deadline backstop bounds this)
  }
}

function fromClassification(classification: ReceiptClassification, receipt?: Receipt): WaitOutcome | null {
  switch (classification.kind) {
    case 'running':
      return null;
    case 'completed':
      return { kind: 'completed', receipt };
    case 'cancelled':
      return { kind: 'cancelled', receipt };
    case 'interrupted':
      return { kind: 'interrupted', receipt, interruptedByRestart: classification.interruptedByRestart };
    case 'never_started':
    case 'budget_exceeded':
    case 'transport_lost':
    case 'prompt_not_executed':
    case 'turn_stalled':
    case 'failed':
      return { kind: classification.kind, receipt };
    default:
      return null;
  }
}

export { isTerminalReceipt };

// ─── Multi-child wait (correction 01 item 3) ─────────────────────────────────

export interface WaitChild {
  sessionId: string;
  runId?: string;
  /** W2h: the stable goal id for this child, when the caller knows it. */
  goalId?: string;
}

export interface WaitOnChildrenResult {
  mode: 'all' | 'any';
  children: Array<{ sessionId: string; runId?: string; outcome?: WaitOutcome }>;
  exitCode: number;
}

/**
 * Wait on several children in ONE call: `all` settles every child, `any`
 * returns with the first to settle. One long-poll request covers all watches
 * (the server's /watches/wait takes an id list and one shared cursor), so a
 * parent fans out without a shell loop. Fast-fail preflight per child.
 */
export async function waitOnChildren(options: {
  mode: 'all' | 'any';
  children: WaitChild[];
  conditions?: WatchConditionSpec[];
  objective?: string;
  deadlineMs: number;
  sliceMs?: number;
  label?: string;
  deps: WaitDeps;
}): Promise<WaitOnChildrenResult> {
  const { deps } = options;
  const sliceMs = Math.min(options.sliceMs ?? 45_000, MAX_SLICE_MS);
  const results = new Map<number, WaitOutcome>();

  // C1 carried-over item: per-child goal detection when no objective/conditions
  // were given — a goal child in the set settles via its projection, a plain
  // child keeps the agent_end path.
  const detectedByChild = new Map<number, GoalMatch>();
  if (!options.conditions && !options.objective) {
    for (const [index, child] of options.children.entries()) {
      const detected = await detectActiveGoal(child.sessionId, deps);
      if (detected) detectedByChild.set(index, detected);
    }
  }
  const objectiveFor = (index: number): string | undefined => detectedByChild.get(index)?.objective ?? options.objective;
  const goalIdFor = (index: number): string | undefined => detectedByChild.get(index)?.goalId ?? options.children[index]?.goalId;

  // Fast-fail preflight per child (C3b correction 01 item 2: the preflight
  // must see each child's DETECTED objective, or an objective-armed settlement
  // read cannot keep a goal child alive through a completed brief-run receipt).
  for (const [index, child] of options.children.entries()) {
    const fast = await preflightWait({ ...child, objective: objectiveFor(index), goalId: goalIdFor(index) }, deps);
    if (fast) results.set(index, fast);
  }
  const exitCodeForChild = (outcome: WaitOutcome | undefined): number =>
    OUTCOME_EXIT_CODES[outcome?.kind ?? 'deadline'] ?? 1;
  const resultFor = (index: number): WaitOnChildrenResult['children'][number] => {
    const child = options.children[index] as { sessionId: string; runId?: string };
    return { ...child, ...(results.has(index) ? { outcome: results.get(index) } : {}) };
  };
  // Wave K: per-child auto-continue counting, reported on each goal child's
  // outcome (a child with no objective has no goal conditions to see one with).
  const seenByChild = new Map<number, Set<string | number>>();
  const seenFor = (index: number): Set<string | number> => {
    let set = seenByChild.get(index);
    if (!set) {
      set = new Set();
      seenByChild.set(index, set);
    }
    return set;
  };
  const withAutoContinues = (index: number, entry: WaitOnChildrenResult['children'][number], objective: string | undefined, seen: Set<string | number>): WaitOnChildrenResult['children'][number] => {
    if (entry.outcome && objective !== undefined) {
      return { ...entry, outcome: { autoContinues: seen.size, ...entry.outcome } };
    }
    return entry;
  };

  if (options.mode === 'any' && results.size > 0) {
    const first = options.children.findIndex((_, index) => results.has(index));
    return { mode: 'any', children: [withAutoContinues(first, resultFor(first), objectiveFor(first), seenFor(first))], exitCode: exitCodeForChild(results.get(first)) };
  }
    if (options.mode === 'all' && results.size === options.children.length) {
      const children = options.children.map((_, index) => withAutoContinues(index, resultFor(index), objectiveFor(index), seenFor(index)));
      return { mode: 'all', children, exitCode: allExitCode(children) };
    }

  const unsettled = new Map<number, { watchId: string }>();
  for (const [index, child] of options.children.entries()) {
    if (results.has(index)) continue;
    const registered = await registerOrReuse(child.sessionId, childConditions(options, child, detectedByChild.get(index)), options.label, deps);
    if (registered.conflict) {
      results.set(index, { kind: 'watch_conflict', note: registered.conflict });
      continue;
    }
    unsettled.set(index, { watchId: registered.watchId as string });
  }

  const start = deps.now();
  let cursor: string | undefined = undefined;
  let recoveryAttempts = 0;
  // Same run-less re-check as the single-child path, tracked per child: while
  // any unsettled child's latest run is still non-terminal, every shared long
  // poll is bounded to the short interval (its slice timeout then reconciles
  // each unsettled child's evidence).
  const runlessPendingChildren = new Set<number>();

  while (unsettled.size > 0) {
    const remaining = options.deadlineMs - (deps.now() - start);
    if (remaining <= 0) {
      for (const index of unsettled.keys()) results.set(index, { kind: 'deadline', note: 'shared deadline elapsed' });
      break;
    }
    const ids = [...unsettled.values()].map((entry) => entry.watchId);
    let result: { kind: 'fired'; body: unknown } | { kind: 'timeout' };
    try {
      const slice = Math.min(sliceMs, remaining);
      const bound = runlessPendingChildren.size > 0 ? RUNLESS_RECHECK_MS : slice;
      result = await deps.longPoll({ ids, cursor, timeoutMs: Math.max(1, Math.min(slice, bound)) });
    } catch {
      recoveryAttempts += 1;
      if (recoveryAttempts > RECOVERY_ATTEMPTS) {
        for (const index of unsettled.keys()) results.set(index, { kind: 'deadline', note: `transport lost past ${RECOVERY_ATTEMPTS} recovery attempts` });
        break;
      }
      await deps.sleep(RECOVERY_BACKOFF_MS);
      for (const [index, entry] of [...unsettled.entries()]) {
        const child = options.children[index];
        if (!child) continue;
        const existing = await deps.getWatch(child.sessionId).catch(() => null);
        if (!existing || existing.status === 'detached') {
          const registered = await registerOrReuse(child.sessionId, childConditions(options, child, detectedByChild.get(index)), options.label, deps, true);
          if (registered.conflict) {
            results.set(index, { kind: 'watch_conflict', note: registered.conflict });
            unsettled.delete(index);
            continue;
          }
          unsettled.set(index, { watchId: registered.watchId as string });
          cursor = undefined; // new ledger: start at 0 so reconciled firings are seen
        }
      }
      continue;
    }
    recoveryAttempts = 0;

    if (result.kind === 'fired') {
      const parsed = parseWatchesWait(result.body);
      cursor = parsed.nextCursor;
      const byWatchId = new Map([...unsettled.entries()].map(([index, entry]) => [entry.watchId, index]));
      for (const watch of parsed.watches) {
        const index = byWatchId.get(watch.watchId);
        const child = index === undefined ? undefined : options.children[index];
        if (index === undefined || !child) continue;
        const conditionsById = new Map(childConditions(options, child, detectedByChild.get(index)).flatMap((condition) => (condition.id ? [[condition.id, condition] as const] : [])));
        for (const firing of watch.firings) {
          const outcome = await firingOutcome(firing, child, deps, conditionsById, objectiveFor(index), seenFor(index), () => runlessPendingChildren.add(index));
          if (outcome) {
            results.set(index, outcome);
            unsettled.delete(index);
            runlessPendingChildren.delete(index);
            break;
          }
        }
      }
    } else {
      // Slice timeout: one bounded receipt reconciliation per unsettled child.
      for (const [index] of [...unsettled.entries()]) {
        const child = options.children[index];
        if (!child) continue;
        const outcome = await reconcileChildReceipt(child, deps, objectiveFor(index), seenFor(index));
        if (outcome) {
          results.set(index, outcome);
          unsettled.delete(index);
          runlessPendingChildren.delete(index);
        }
      }
    }

    if (options.mode === 'any' && results.size > 0) {
      const first = options.children.findIndex((_, index) => results.has(index));
      return { mode: 'any', children: [withAutoContinues(first, resultFor(first), objectiveFor(first), seenFor(first))], exitCode: exitCodeForChild(results.get(first)) };
    }
  }

  const children = options.children.map((_, index) => {
    const entry = withAutoContinues(index, resultFor(index), objectiveFor(index), seenFor(index));
    if (entry.outcome && detectedByChild.has(index)) {
      return { ...entry, outcome: withAutoGoalNote(entry.outcome) };
    }
    return entry;
  });
  return { mode: options.mode, children, exitCode: allExitCode(children) };
}

function childConditions(
  options: { conditions?: WatchConditionSpec[]; objective?: string; deadlineMs: number },
  child: WaitChild,
  detected?: GoalMatch,
): WatchConditionSpec[] {
  if (detected) return defaultConditions(detected.objective, options.deadlineMs, detected.goalId);
  // I1 (H2 item 6): a caller objective matches both its raw and stored forms.
  // W2h: a per-child goalId keys on the id instead.
  return options.conditions ?? callerObjectiveConditions(options.objective, options.deadlineMs, child.goalId);
}

function allExitCode(children: Array<{ outcome?: WaitOutcome }>): number {
  for (const child of children) {
    const code = OUTCOME_EXIT_CODES[child.outcome?.kind ?? 'deadline'] ?? 1;
    if (code !== 0) return code; // first nonzero in child order (deterministic)
  }
  return 0;
}

async function firingOutcome(
  firing: { conditionId: string; eventType: string; evidence?: string },
  child: WaitChild,
  deps: WaitDeps,
  conditionsById: Map<string, WatchConditionSpec> = new Map(),
  objective?: string,
  seenAutoContinues?: Set<string | number>,
  noteRunlessPending?: () => void,
): Promise<WaitOutcome | null> {
  const condition = conditionsById.get(firing.conditionId);
  if (condition?.type === 'text') {
    return { kind: 'question', evidence: firing.evidence, note: 'question sentinel matched' };
  }
  if (firing.eventType === 'goal_state' || condition?.eventType === 'goal_state') {
    const outcome = await goalStateFiringOutcome(child.sessionId, firing, condition, deps, seenAutoContinues);
    if (outcome) return outcome;
    return null; // auto-continue: progress — the child stays unsettled
  }
  if (firing.eventType === 'goal_end' || condition?.eventType === 'goal_end') {
    return goalEndOutcome(child.sessionId, firing.evidence ?? '', deps, seenAutoContinues);
  }
  if (firing.eventType === 'agent_end' || firing.eventType === 'deadline') {
    const evidenceState: LatestRunState = {};
    const outcome = await reconcileChildReceipt(child, deps, objective, seenAutoContinues, evidenceState);
    if (outcome) return outcome;
    if (firing.eventType === 'deadline') return { kind: 'deadline', note: 'server-side deadline condition fired; child still not terminal' };
    if (!child.runId) {
      if (!objective) {
        const guard = await runlessGoalGuard(child.sessionId, deps, seenAutoContinues);
        if (guard === 'keep-waiting') return null; // keep the child unsettled; the goal settles it
        if (guard) return withAutoGoalNote(guard);
        // Run-less defect: the child's latest run is not terminal yet, so its
        // agent_end settles nothing — keep the child unsettled and let the
        // shortened shared long poll re-read the evidence.
        if (evidenceState.hasRuns && !isTerminalRunStatus(evidenceState.latestStatus)) {
          noteRunlessPending?.();
          return null;
        }
      }
      return { kind: 'completed', note: 'agent_end observed; no runId provided for receipt read-back' };
    }
  }
  return null;
}

async function reconcileChildReceipt(
  child: WaitChild,
  deps: WaitDeps,
  objective?: string,
  seenAutoContinues?: Set<string | number>,
  evidenceState?: LatestRunState,
): Promise<WaitOutcome | null> {
  try {
    if (child.runId) {
      const receipt = await deps.getReceipt(child.runId);
      const classified = fromClassification(classifyReceipt(receipt), receipt);
      if (classified?.kind === 'completed' && objective) {
        return await settledGoalOutcome(child.sessionId, deps, seenAutoContinues) ?? null;
      }
      return classified;
    }
    const last = await readLatestRun(child.sessionId, deps, evidenceState);
    if (!last || !last.status) return null;
    if (isTerminalRunStatus(last.status)) {
      const classified = fromClassification(
        classifyReceipt({ runId: last.runId ?? 'unknown', sessionId: child.sessionId, status: last.status, errorCode: last.errorCode }),
        last.runId ? ({ runId: last.runId, sessionId: child.sessionId, status: last.status, errorCode: last.errorCode } as Receipt) : undefined,
      );
      // Correction 05 item 2: same settlement for the multi-child path.
      if (classified?.kind === 'completed' && objective) {
        return await settledGoalOutcome(child.sessionId, deps, seenAutoContinues) ?? null;
      }
      // C3b live-found race guard (run-less, no explicit objective): a goal the
      // probe missed must settle the child, not a receipt-only terminal.
      if (classified && !objective && !child.runId) {
        const guard = await runlessGoalGuard(child.sessionId, deps, seenAutoContinues);
        if (guard === 'keep-waiting') return null;
        if (guard) return withAutoGoalNote(guard);
      }
      return classified;
    }
    return null;
  } catch {
    return null;
  }
}
