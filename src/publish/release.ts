/**
 * Publishing what a person already approved, when its time comes.
 *
 * THE ONE THING IN THIS STUDIO THAT ACTS WITHOUT BEING ASKED, which is why it
 * is the most conservative file in it. Everything else waits for somebody to
 * press something; this publishes to production on a clock. So it does the
 * least it possibly can:
 *
 * IT NEVER DECIDES WHAT GOES OUT. A run is released only if a person ticked it,
 * gave it a date and saved - recorded as `releaseApprovedAt`, a decision rather
 * than a plan. Nothing here picks candidates, fills gaps or catches up on a
 * show that looks quiet. An empty schedule means an empty day.
 *
 * IT NEVER OVERRIDES THE GATE. The report is recomputed at release time, not
 * trusted from when it was approved: a script edited after approval is gated
 * again on the way out, and a run that no longer passes is skipped and said so.
 *
 * IT PUBLISHES ONE THING PER DUE DATE, in date order. A studio that has been
 * off for a week comes back to seven things due, and publishing them in one
 * minute is precisely the burst the whole scheduling design exists to avoid -
 * so a backlog goes out at the rate the trigger fires, oldest first, and the
 * rest stay due.
 */
import { loadPersona } from '../canon/load';
import { Run } from '../run/store';
import { regate } from '../qa/regate';
import { scriptSchema } from '../script/write';
import { PublishRefused, publishRun } from './publishRun';
import { takeReleaseLock } from './releaseLock';

export interface DueRun {
  runId: string;
  channelId: string;
  channelName: string;
  title: string;
  releaseAt: Date;
  approvedAt: Date;
}

/** Why something with a date on it is not going out. */
export interface HeldBack {
  runId: string;
  reason: string;
}

export interface ReleasePlan {
  due: DueRun[];
  held: HeldBack[];
}

const RETRY_AFTER_MS = 60 * 60 * 1000;

/**
 * Whether a run's last refused publish keeps it off this tick.
 *
 * EVERY ATTEMPT UPLOADS THE WHOLE AUDIO, and Railway bills every byte out. In
 * Nov 2026 two runs refused with 409 OWN_DUPLICATE were retried every 5 minutes
 * for weeks: ~120 GB of egress, a third of the month's bill, for nothing.
 *
 * A 4xx is the platform saying no, and the same file will get the same answer,
 * so the run waits for a person: approving its date again (a newer
 * releaseApprovedAt) is the retry. Anything else (5xx, network, a lost cover)
 * may pass later, so it is tried again after an hour, not every tick.
 */
export const refusalHold = (
  m: { lastFailure?: { at: string; message: string; stage: string | null }; releaseApprovedAt?: string },
  now: Date
): string | null => {
  const f = m.lastFailure;
  if (!f || f.stage !== 'publish') return null;
  if (m.releaseApprovedAt && Date.parse(f.at) < Date.parse(m.releaseApprovedAt)) return null;

  // PublishError puts the status in its message: "publish failed (409): ...".
  const status = Number(/\((\d{3})\)/.exec(f.message)?.[1]);
  if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
    return `refused by the platform (${status}); fix the cause, then approve its date again to retry`;
  }
  if (now.getTime() - Date.parse(f.at) < RETRY_AFTER_MS) return 'last attempt failed; retrying an hour after it';
  return null;
};

/**
 * What is due to go out now, and what is being held back and why.
 *
 * COSTS NOTHING AND CHANGES NOTHING, so the command that shows it and the
 * command that acts on it can be the same code with one flag between them.
 */
export const dueForRelease = (now = new Date()): ReleasePlan => {
  const due: DueRun[] = [];
  const held: HeldBack[] = [];

  for (const id of Run.list()) {
    const run = Run.open(id);
    const m = run.manifest;

    // No date, or no decision: not this file's business at all. Silent rather
    // than "held", because most runs are in this state and listing them would
    // bury the ones that are actually stuck.
    if (!m.releaseAt || !m.releaseApprovedAt) continue;
    if (run.isComplete('publish')) continue;
    if (Date.parse(m.releaseAt) > now.getTime()) continue;

    const refused = refusalHold(m, now);
    if (refused) {
      held.push({ runId: id, reason: refused });
      continue;
    }

    if (!run.hasArtifact('script')) {
      held.push({ runId: id, reason: 'has no script' });
      continue;
    }

    // RE-GATED NOW, NOT TRUSTED FROM APPROVAL TIME. A script edited since is a
    // different episode, and its old report describes words nobody will hear.
    const gate = regate(run, run.readArtifact('script', scriptSchema));
    if (!gate) {
      held.push({ runId: id, reason: 'cannot be gated' });
      continue;
    }
    if (!gate.passed) {
      held.push({
        runId: id,
        reason: `no longer passes the gate: ${[
          ...new Set(gate.findings.filter((f) => f.blocking).map((f) => f.check)),
        ].join(', ')}`,
      });
      continue;
    }

    let channelName = m.personaId;
    try {
      channelName = loadPersona(m.personaId).name;
    } catch {
      /* the id is a serviceable name */
    }

    due.push({
      runId: id,
      channelId: m.personaId,
      channelName,
      title: run.readArtifact('script', scriptSchema).title,
      releaseAt: new Date(m.releaseAt),
      approvedAt: new Date(m.releaseApprovedAt),
    });
  }

  // Oldest first, so a backlog comes out in the order it was meant to.
  due.sort((a, b) => a.releaseAt.getTime() - b.releaseAt.getTime());
  return { due, held };
};

export interface Released {
  runId: string;
  audioId: string;
  url: string;
}

export interface ReleaseResult {
  released: Released[];
  failed: Array<{ runId: string; reason: string }>;
  held: HeldBack[];
  /** Still due after this pass, because only one goes per call. */
  remaining: number;
}

/**
 * Release what is due. ONE PER CALL.
 *
 * A studio that has been off for a week has seven things due, and publishing
 * them in one minute is exactly the burst the scheduling exists to prevent. So
 * a backlog drains at whatever rate the trigger fires - which is a rate
 * somebody chose - and `remaining` says how much is left.
 */
export const releaseDue = async (
  now = new Date(),
  opts: { report?: (message: string) => void } = {}
): Promise<ReleaseResult> => {
  const say = opts.report ?? (() => undefined);

  const released: Released[] = [];
  const failed: Array<{ runId: string; reason: string }> = [];

  // ONE RELEASER AT A TIME, ACROSS PROCESSES. The studio's timer and the
  // scheduled task both call this, and the "already published" check cannot
  // separate them on its own: that flag is written after the upload, so two
  // callers reading the plan seconds apart both see the same run as unsent.
  // See releaseLock.ts for the episode this actually happened to.
  const lock = takeReleaseLock(now.getTime());
  if (!lock) {
    say('another releaser is already running; leaving it to that one');
    return { released, failed, held: [], remaining: 0 };
  }

  try {
    // INSIDE THE LOCK, not before it. Reading the plan first would reintroduce
    // the whole race: the losing caller would hold a stale plan naming a run
    // the winner is already uploading.
    const plan = dueForRelease(now);

    // A FAILURE DOES NOT BLOCK THE QUEUE. Until 2026-11-14 a refused run stayed
    // first in line and was retried every tick, so one OWN_DUPLICATE held every
    // channel's releases back for six days. Now a refusal is written on the run
    // (its page says why) and the next due run goes instead. Still at most one
    // RELEASE per call: only successes count towards the burst limit.
    for (const next of plan.due) {
      const run = Run.open(next.runId);
      const gate = regate(run, run.readArtifact('script', scriptSchema))!;

      say(`releasing "${next.title}" (${next.channelName})`);

      try {
        // `confirmed` is the approval a person gave when they saved the order,
        // which is the same act `--yes` is on the command line.
        const result = await publishRun(run, gate, { confirmed: true, report: say });
        released.push({ runId: next.runId, audioId: result.audioId, url: result.url });
        run.clearFailure();
        break;
      } catch (err) {
        const reason = err instanceof PublishRefused ? err.reason : (err as Error).message;
        failed.push({ runId: next.runId, reason });
        run.noteFailure(`scheduled release refused: ${reason}`, 'publish');
        say(`refused: ${reason}`);
      }
    }

    return { released, failed, held: plan.held, remaining: plan.due.length - released.length - failed.length };
  } finally {
    lock.release();
  }
};
