import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { CronExpressionParser } from "cron-parser";
import { and, eq, inArray } from "drizzle-orm";
import {
  deliverEvent,
  flushQueuedEvents,
  MIND_LEVEL_THREAD,
  pendingEventCount,
  pendingEventsLine,
  recordNotice,
} from "../chat/system-events.js";
import { getDb } from "../db.js";
import { tryGetDeliveryManager } from "../delivery/delivery-manager.js";
import {
  type DeliveryPayload,
  getRoutingConfig,
  matchMetaFor,
  parseDeliveryPayload,
  resolveRoute,
} from "../delivery/delivery-router.js";
import {
  type ActivityEvent,
  publish as publishActivity,
  subscribe,
} from "../events/activity-events.js";
import { findMind, mindDir, voluteSystemDir } from "../mind/registry.js";
import { readVoluteConfig, resolveWakeTriggers, type SleepConfig } from "../mind/volute-config.js";
import { getPrompt } from "../prompts.js";
import { deliveryQueue } from "../schema.js";
import { collectTurnContext } from "../turn-context.js";
import type { ExecError } from "../util/exec.js";
import log from "../util/logger.js";
import { parseDbTimestamp } from "../util/time.js";
import { ManagerNotReadyError } from "./manager-not-ready.js";
import { getMindManager, tryGetMindManager } from "./mind-manager.js";
import { runMindScript } from "./mind-script.js";
import { sleepMind, wakeMind } from "./mind-service.js";
import { isShuttingDown } from "./shutdown-state.js";

const slog = log.child("sleep");

/** Give up waking a mind after this many consecutive failures and mark it errored (#419). */
const MAX_WAKE_ATTEMPTS = 5;
/** Backoff before the next retry, indexed by (failures - 1) and capped at the last entry. */
const WAKE_BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];

export type SleepState = {
  sleeping: boolean;
  /**
   * The mind is up and has been given its wake event, but its backlog hasn't drained yet
   * (#920). It is **awake** — `sleeping` is already false and every availability check
   * reads it as present — while inbound still queues so the night's backlog arrives
   * before anything that lands during the drain. Cleared once the flush completes.
   */
  waking: boolean;
  sleepingSince: string | null;
  scheduledWakeAt: string | null;
  wokenByTrigger: boolean;
  voluntaryWakeAt: string | null;
  queuedMessageCount: number;
  triggerWakeHistory: { channel: string; at: string }[];
  /** Consecutive failed wake attempts; reset on a successful wake (#419). */
  wakeFailures: number;
  /** Earliest time the next wake retry may run, while backing off after failures. */
  nextWakeAttemptAt: string | null;
  /**
   * Timestamp of the last full wake (manual `clock wake` or scheduled wake).
   * Level-triggered sleep onset (#453) uses it to exempt a mind woken inside the
   * current sleep window from being immediately re-slept. Persisted for awake
   * minds so the exemption survives a daemon restart.
   */
  lastWakeAt: string | null;
};

type SleepStatePersisted = Record<string, SleepState>;

function defaultState(): SleepState {
  return {
    sleeping: false,
    waking: false,
    sleepingSince: null,
    scheduledWakeAt: null,
    wokenByTrigger: false,
    voluntaryWakeAt: null,
    queuedMessageCount: 0,
    triggerWakeHistory: [],
    wakeFailures: 0,
    nextWakeAttemptAt: null,
    lastWakeAt: null,
  };
}

function formatCurrentDate(): string {
  return new Date().toLocaleDateString("en-US", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  });
}

/** "at 7:00 AM on Tuesday, July 7" for a parseable wake time; a gentle phrase when none is set. */
function formatWakeTime(wakeAt: string | null | undefined): string {
  if (wakeAt) {
    const date = new Date(wakeAt);
    if (!Number.isNaN(date.getTime())) {
      const time = date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
      const day = date.toLocaleDateString("en-US", {
        weekday: "long",
        month: "long",
        day: "numeric",
      });
      return `at ${time} on ${day}`;
    }
    return `at ${wakeAt}`;
  }
  return "when something needs you — a message, a mention, or someone waking you";
}

function formatDuration(from: Date, to: Date): string {
  const ms = to.getTime() - from.getTime();
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor((ms % 3_600_000) / 60_000);
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

/**
 * The isolation front-ends a mind's hook runs behind. A failure they print themselves
 * (the mind's OS user is missing, the sandbox refused to start) is the host's, even
 * though it surfaces as the hook's exit status.
 */
const ISOLATION_FRONTEND_ERROR = /^(sudo|runuser|sandbox-exec|bwrap): /;

/**
 * What the mind is told when its wake-context hook fails — worded like the hook
 * loader's `hook_failed` notices, so both read the same under "[Your hooks]".
 * "Yours to look into" is said only when the hook itself ran and caused the failure.
 */
export function wakeHookFailureMessage(err: ExecError, stderr: string | undefined): string {
  const firstLine = stderr?.split("\n")[0] ?? "";
  let summary: string;
  let hostSide = false;
  if (err.timedOut) summary = err.message;
  else if (/maxBuffer/.test(err.message) || err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
    summary = "printed more output than a wake can take";
  else if (ISOLATION_FRONTEND_ERROR.test(firstLine)) {
    summary = "couldn't be run as you";
    hostSide = true;
  } else if (typeof err.code === "number") summary = `exited with code ${err.code}`;
  else if (err.signal) summary = `was killed by ${err.signal}`;
  else {
    summary = "couldn't be started";
    hostSide = true;
  }
  const whose = hostSide
    ? " That looks like a problem on your host's side, not in your hook."
    : " It's part of your own machinery — yours to look into.";
  const MAX = 1000;
  const output = stderr
    ? `\nIt said:\n${stderr.length > MAX ? `…${stderr.slice(-MAX)}` : stderr}`
    : "";
  return (
    `Your wake hook .local/hooks/wake-context.sh ${summary}, so the context it adds ` +
    `was missing from this wake.${whose}${output}`
  );
}

const globRegexCache = new Map<string, RegExp>();
export function matchesGlob(pattern: string, value: string): boolean {
  let re = globRegexCache.get(pattern);
  if (!re) {
    re = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
    globRegexCache.set(pattern, re);
  }
  return re.test(value);
}

export class SleepManager {
  private states = new Map<string, SleepState>();
  private interval: ReturnType<typeof setInterval> | null = null;
  private unsubActivity: (() => void) | null = null;
  private transitioning = new Set<string>();
  private sleepConfigs = new Map<string, SleepConfig | null>();

  /** Protected so tests can point persistence at a scratch file. */
  protected get statePath(): string {
    return resolve(voluteSystemDir(), "sleep-state.json");
  }

  start(): void {
    this.loadState();
    this.interval = setInterval(() => this.tick(), 60_000);
    // Listen for mind_idle events for return-to-sleep after trigger wake
    this.unsubActivity = subscribe((event) => this.onActivityEvent(event));
  }

  stop(): void {
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
    if (this.unsubActivity) this.unsubActivity();
    this.unsubActivity = null;
  }

  // --- State persistence ---

  private loadState(): void {
    try {
      if (existsSync(this.statePath)) {
        const data: SleepStatePersisted = JSON.parse(readFileSync(this.statePath, "utf-8"));
        for (const [name, state] of Object.entries(data)) {
          state.triggerWakeHistory ??= [];
          state.wakeFailures ??= 0;
          state.nextWakeAttemptAt ??= null;
          state.lastWakeAt ??= null;
          state.waking ??= false;
          // A daemon restart mid-wake: the process and its unfinished wake turn died with
          // the daemon, and the backlog is still sleep-queued with nothing left to flush
          // it. Put the mind back to sleep and pull its wake time to now, so the first
          // tick redoes the wake whole — summary then flush — rather than stranding a
          // night's messages until the next scheduled wake (which, after a manual
          // `clock wake`, could be a day out).
          if (state.waking) {
            state.waking = false;
            state.sleeping = true;
            state.scheduledWakeAt = new Date().toISOString();
            slog.info(`${name} was mid-wake when the daemon stopped — re-waking it`);
          }
          this.states.set(name, state);
        }
      }
    } catch (err) {
      slog.warn("failed to load sleep state", log.errorData(err));
    }
  }

  saveState(): void {
    const data: SleepStatePersisted = {};
    for (const [name, state] of this.states) {
      // Persist sleeping states, minds mid-wake (so a daemon restart can finish the
      // interrupted wake), plus awake minds that carry a lastWakeAt so the manual-wake
      // exemption for level-triggered sleep onset survives a restart.
      if (state.sleeping || state.waking || state.lastWakeAt) data[name] = state;
    }
    try {
      writeFileSync(this.statePath, `${JSON.stringify(data, null, 2)}\n`);
    } catch (err) {
      slog.error("failed to save sleep state", log.errorData(err));
    }
  }

  // --- Public API ---

  isSleeping(name: string): boolean {
    const state = this.states.get(name);
    if (!state?.sleeping) return false;
    if (state.wokenByTrigger) return false;
    return true;
  }

  /**
   * The mind is up, has its wake event, and is draining its backlog (#920). Awake for
   * every purpose except inbound ordering — see {@link isQueueingInbound}.
   */
  isWaking(name: string): boolean {
    return this.states.get(name)?.waking === true;
  }

  /**
   * Whether inbound (messages, immediate events) should be left queued rather than
   * delivered live: the mind is asleep, or awake but still draining the backlog its
   * sleep accumulated. Callers gating *availability* want {@link isSleeping}; only
   * callers deciding *delivery order* want this.
   *
   * A waking mind queues but is not asleep: `whileSleeping: skip` must not drop a
   * message here, and a wake trigger has nothing left to wake. Both are decided on
   * {@link isSleeping} at the call site.
   */
  isQueueingInbound(name: string): boolean {
    return this.isSleeping(name) || this.isWaking(name);
  }

  getState(name: string): SleepState {
    return this.states.get(name) ?? defaultState();
  }

  /**
   * Convert a trigger-wake into a full wake. The mind is already running;
   * this just clears the sleep state so onActivityEvent won't return it to sleep.
   */
  convertTriggerToFullWake(name: string): void {
    const state = this.states.get(name);
    if (!state?.sleeping || !state.wokenByTrigger) return;
    this.markAwake(name);
    slog.info(`${name} trigger-wake converted to full wake`);
  }

  /**
   * A trigger-woken mind's process crashed while still in the brief trigger-wake
   * window. The mind-manager crash handler calls this to return it to sleep —
   * archive the (now-dead) session and restore sleeping state — rather than
   * leaving it in sleeping+wokenByTrigger limbo. Mirrors the idle-driven
   * return-to-sleep in onActivityEvent, minus stopping an already-dead process.
   */
  async returnToSleepAfterCrash(name: string): Promise<void> {
    const state = this.states.get(name);
    if (!state?.sleeping || !state.wokenByTrigger) return;
    if (this.transitioning.has(name)) return;
    this.transitioning.add(name);
    state.wokenByTrigger = false;
    try {
      // The mid-wake work is discarded with the crashed process — leave a notice so
      // the next real wake explains the gap instead of silent amnesia (#367). Recorded
      // first so a failure archiving/re-sleeping below can't also swallow the notice,
      // but inside the try so an unexpected throw can't leak the transitioning lock.
      await recordNotice({
        mind: name,
        thread: MIND_LEVEL_THREAD,
        kind: "crash",
        reason: "trigger_wake_crash",
        detail: await getPrompt("trigger_wake_crash_notice"),
      });
      // Process already crashed; sleepMind's stopMind is a no-op here, but it
      // also marks idle and publishes the sleeping event for consistency.
      try {
        await sleepMind(name);
      } catch (err) {
        slog.warn(`sleepMind during crash-return failed for ${name}`, log.errorData(err));
      }
      await this.archiveSessions(name);
      state.sleeping = true;
      // Keep the original bedtime (sleepingSince) — sleep never actually ended
      // during a trigger-wake. Only recompute the cron wake when no voluntary
      // wake-at is pinned for the night (it stays authoritative).
      if (!state.voluntaryWakeAt) {
        state.scheduledWakeAt = this.getNextWakeTime(this.getSleepConfig(name));
      }
      this.saveState();
      slog.info(`${name} returned to sleep after crashing during trigger wake`);
    } catch (err) {
      slog.error(`failed to return ${name} to sleep after crash`, log.errorData(err));
    } finally {
      this.transitioning.delete(name);
    }
  }

  getSleepConfig(name: string): SleepConfig | null {
    if (this.sleepConfigs.has(name)) {
      return this.sleepConfigs.get(name) ?? null;
    }
    const config = this.loadSleepConfig(name);
    return config;
  }

  loadSleepConfig(name: string): SleepConfig | null {
    const dir = mindDir(name);
    const config = readVoluteConfig(dir);
    const sleepConfig = config?.sleep ?? null;
    this.sleepConfigs.set(name, sleepConfig);
    return sleepConfig;
  }

  invalidateSleepConfig(name: string): void {
    this.sleepConfigs.delete(name);
  }

  /**
   * Put a mind to sleep. Sends pre-sleep message, waits for completion,
   * archives session, then stops the mind process.
   */
  async initiateSleep(name: string, opts?: { voluntaryWakeAt?: string }): Promise<void> {
    if (this.isSleeping(name)) return;
    if (this.transitioning.has(name)) return;
    this.transitioning.add(name);

    try {
      const manager = getMindManager();
      if (!manager.isRunning(name)) {
        // Mind not running — just mark as sleeping.
        if (!manager.isUpOrRecovering(name)) {
          this.markSleeping(name, opts);
          return;
        }
        // Waiting out a crash backoff: there is no process to wind down, but its restart
        // may already be in flight (#1114). Marked asleep *before* the stop, so a start
        // that lands first queues inbound and skips its backlog flush rather than handing
        // the mind messages the stop then kills it in the middle of.
        const prev = this.states.get(name);
        this.markSleeping(name, opts);
        try {
          await sleepMind(name);
        } catch (err) {
          // Still up means the stop failed and the mind is awake: it must not read as
          // asleep (queuing its inbound) when it isn't.
          if (manager.isRunning(name)) {
            if (prev) this.states.set(name, prev);
            else this.states.delete(name);
            this.saveState();
          }
          throw err;
        }
        return;
      }

      const entry = await findMind(name);
      if (!entry) return;

      // Send pre-sleep message. wakeTime fills "You'll wake ${wakeTime}." — either a
      // concrete "at <time>" or a phrase describing what will rouse the mind.
      const sleepConfig = this.getSleepConfig(name);
      const wakeAt = opts?.voluntaryWakeAt ?? this.getNextWakeTime(sleepConfig);
      const wakeTime = formatWakeTime(wakeAt);
      const preSleepMsg = await getPrompt("pre_sleep", { wakeTime });

      // Deliver the pre-sleep event (the mind is still awake here). If it never reached
      // the mind there is no wind-down turn to wait for — skip the idle wait rather than
      // burning the full timeout. (Undelivered sleep events are never replayed: they are
      // only meaningful at bedtime, so the wake flush expires them.)
      const { delivered } = await deliverEvent(name, { type: "sleep", body: preSleepMsg });

      // An undelivered sleep event is never replayed (expired at the wake flush), so
      // the wind-down turn is genuinely lost — tell the mind on its next wake (#366).
      if (!delivered) {
        await recordNotice({
          mind: name,
          thread: MIND_LEVEL_THREAD,
          kind: "delivery_failed",
          reason: "pre_sleep_failed",
          detail: await getPrompt("pre_sleep_failure_notice"),
        });
      }

      // Wait for mind to finish processing (timeout 120s)
      if (delivered) await this.waitForIdle(name, 120_000);

      // Wait a beat for hooks (auto-commit) to settle
      await new Promise((r) => setTimeout(r, 3000));

      // Stop the mind process (not connectors) before archiving
      await sleepMind(name);

      // Kill any orphan process still on the port (e.g. from a restart the mind asked for)
      await this.killOrphanOnPort(entry.port);

      // Archive sessions after process is stopped
      await this.archiveSessions(name);

      this.markSleeping(name, opts);
      slog.info(`${name} is now sleeping`);
    } finally {
      this.transitioning.delete(name);
    }
  }

  /**
   * Wake a sleeping mind. Starts the process, delivers wake summary.
   */
  async initiateWake(name: string, opts?: { trigger?: { channel: string } }): Promise<void> {
    const state = this.states.get(name);
    if (!state?.sleeping) return;
    if (this.transitioning.has(name)) return;
    this.transitioning.add(name);

    try {
      if (!(await this.ensureProcessRunning(name))) return;

      // Wait for health check
      const entry = await findMind(name);
      if (!entry) return;

      // Wake succeeded — clear any prior failure backoff so future failures start fresh.
      this.resetWakeBackoff(name);

      if (opts?.trigger) {
        // Trigger-wakes are brief interruptions — the trigger message itself
        // provides context, so skip the wake summary. The mind returns to sleep
        // after going idle via onActivityEvent.
        state.wokenByTrigger = true;
        state.triggerWakeHistory.push({
          channel: opts.trigger.channel,
          at: new Date().toISOString(),
        });
        this.saveState();
      } else {
        const sleepingSince = state.sleepingSince ? new Date(state.sleepingSince) : new Date();
        const now = new Date();
        const duration = formatDuration(sleepingSince, now);
        const currentDate = formatCurrentDate();
        const sleepTime = sleepingSince.toLocaleTimeString("en-US", {
          hour: "numeric",
          minute: "2-digit",
        });

        // Build wake context sections
        const triggerWakeSummary = this.buildTriggerWakeSummary(state);
        const wakeContext = await this.runWakeContextScript(
          name,
          state.sleepingSince ?? sleepingSince.toISOString(),
          duration,
        );
        const queuedSummary = await this.buildQueuedSummary(name);
        const eventsSummary = pendingEventsLine(await pendingEventCount(name));
        // Ambient material from extensions — what's around after being away. Collected
        // daemon-side rather than via a hook: the wake path runs one fixed script
        // (wake-context.sh), which minds and skills already append to, so there is no
        // per-file drop-in slot the way pre-prompt has. Never throws, usually null.
        const extensionContext = await collectTurnContext(name, "wake");
        const sleepActivity = [
          triggerWakeSummary,
          wakeContext,
          queuedSummary,
          eventsSummary,
          extensionContext,
        ]
          .filter(Boolean)
          .join("\n\n");

        const summaryText = await getPrompt("wake_summary", {
          currentDate,
          sleepTime,
          duration,
          sleepActivity,
        });

        // The mind is up and about to be handed its wake event: it is awake from here,
        // whatever its first turn does (#920). Marked before the deliverEvent so no
        // window exists in which the mind has the event while the world is told it is
        // asleep — a wake turn that stalls (retried 401s, a slow model) used to leave
        // that lie standing for the full timeout below.
        this.markWaking(name);

        await deliverEvent(name, { type: "wake", body: summaryText, force: true });

        // Let the wake-summary turn finish before flushing the backlog (#382), so the
        // summary and the per-channel batches arrive as separate, ordered turns rather
        // than interleaving. Bounded so a stuck turn can't wedge the flush — the bound
        // ends the *wait*, nothing more: the mind has been awake since markWaking.
        // A process already gone when the wait begins (a stop that landed mid-POST) has
        // published its `mind_stopped` before anything was listening for it.
        const ended =
          tryGetMindManager()?.isRunning(name) === false
            ? "stopped"
            : await this.waitForIdle(name, this.wakeSummaryTimeoutMs);
        if (ended === "stopped" || isShuttingDown()) {
          // Stopped or crashed mid-wake (#1097): there is no process to flush the backlog
          // into, so it stays sleep-queued for the mind's next start, and the finally
          // below ends the wake — a stopped mind must not read as `waking` (refusing
          // sleep, queuing inbound) until the bound runs out. A daemon shutdown is the
          // exception: it leaves `waking` persisted, so the next boot redoes the wake.
          slog.info(`${name} stopped mid-wake; its backlog waits for its next start`);
          return;
        }
      }

      // Flush queued messages (grouped into one pre-batched turn per channel)
      const flushed = await this.flushQueuedMessages(name);
      if (flushed > 0) {
        slog.info(`flushed ${flushed} queued message(s) for ${name}`);
      }

      // Flush queued system events (delivered oldest-first after the wake event).
      const flushedEvents = await flushQueuedEvents(name);
      if (flushedEvents > 0) {
        slog.info(`flushed ${flushedEvents} queued event(s) for ${name}`);
      }

      // The backlog is drained and in order — stop queuing inbound.
      if (!opts?.trigger) {
        this.markAwake(name);
        // Sweep up what landed while the flush above was running; normally a no-op.
        //
        // This closes the window for events but only narrows it for messages, because the
        // two write in opposite orders: `deliverEvent` inserts its row and *then* reads
        // the sleep state, so any event that saw `waking` already exists for this SELECT
        // to find. `deliverMessage` reads the state first and inserts after, so a message
        // whose check ran before `markAwake` can still land after this SELECT and wait
        // for the next wake. Closing that needs a lock across the check and the insert;
        // the window is sub-millisecond and predates this change.
        const late = await this.flushQueuedMessages(name);
        const lateEvents = await flushQueuedEvents(name);
        if (late > 0 || lateEvents > 0) {
          slog.info(
            `flushed ${late} message(s) and ${lateEvents} event(s) that arrived mid-wake for ${name}`,
          );
        }
      }

      slog.info(`${name} is now awake${opts?.trigger ? " (trigger wake)" : ""}`);
    } finally {
      // A throw between markWaking and markAwake must not strand the mind mid-wake with
      // its inbound queuing forever. Not on shutdown: the persisted `waking` is what
      // loadState re-wakes from.
      if (!opts?.trigger && !isShuttingDown() && this.states.get(name)?.waking) {
        this.markAwake(name);
      }
      this.transitioning.delete(name);
    }
  }

  /**
   * Bound on the wait for the wake-summary turn. It gates the backlog flush only —
   * never the mind's advertised state (#920). Overridable so tests needn't wait it out.
   */
  protected wakeSummaryTimeoutMs = 120_000;

  /**
   * Bring the mind's process up for a wake, unless it is already running (e.g. the
   * process was never stopped). Returns false when the wake failed and was recorded.
   * A seam: tests drive the real wake sequence without spawning a process.
   */
  protected async ensureProcessRunning(name: string): Promise<boolean> {
    if (getMindManager().isRunning(name)) return true;
    try {
      await wakeMind(name);
      return true;
    } catch (err) {
      await this.handleWakeFailure(name, err);
      return false;
    }
  }

  /**
   * Check if a message payload should trigger a wake.
   */
  checkWakeTrigger(
    name: string,
    payload: { channel: string; sender?: string | null; isDM?: boolean; content?: unknown },
  ): boolean {
    const config = this.getSleepConfig(name);
    const triggers = config?.wakeTriggers;

    // Default: mentions and DMs wake the mind
    const { mentions: mentionsEnabled, dms: dmsEnabled } = resolveWakeTriggers(triggers);

    // Check DM trigger
    if (dmsEnabled && payload.isDM) return true;

    // Check mention trigger (look for @name in content)
    if (mentionsEnabled && payload.content) {
      const text =
        typeof payload.content === "string"
          ? payload.content
          : Array.isArray(payload.content)
            ? (payload.content as { type: string; text?: string }[])
                .filter((b) => b.type === "text" && b.text)
                .map((b) => b.text)
                .join(" ")
            : "";
      if (text.includes(`@${name}`)) return true;
    }

    // Check channel globs
    if (triggers?.channels) {
      for (const pattern of triggers.channels) {
        if (matchesGlob(pattern, payload.channel)) return true;
      }
    }

    // Check sender globs
    if (triggers?.senders && payload.sender) {
      for (const pattern of triggers.senders) {
        if (matchesGlob(pattern, payload.sender)) return true;
      }
    }

    return false;
  }

  /**
   * Queue a message for a sleeping mind in the delivery_queue table.
   */
  async queueSleepMessage(
    name: string,
    payload: { channel: string; sender?: string | null; content: unknown },
  ): Promise<void> {
    const db = await getDb();
    await db.insert(deliveryQueue).values({
      mind: name,
      thread: "sleep",
      channel: payload.channel,
      sender: payload.sender ?? null,
      status: "sleep-queued",
      payload: JSON.stringify(payload),
    });

    const state = this.states.get(name);
    if (state) {
      state.queuedMessageCount++;
      this.saveState();
    }
  }

  /**
   * Move a woken mind's sleep-queued rows onto the ordinary delivery queue, stamped as
   * held, so the redrive sweep releases and frames them when the spend period turns over.
   *
   * The stamp carries each row's own `created_at`, so a message that waited through the
   * night and then through a cap still tells the mind when it was actually sent. The
   * thread is resolved the same way {@link deliverQueuedBatch} resolves it, so the
   * released message lands in the session it would have landed in had it not waited.
   * Returns how many rows were promoted.
   */
  private async holdQueuedMessages(
    name: string,
    rows: (typeof deliveryQueue.$inferSelect)[],
    hold: { scope: "mind" | "system"; until?: number },
  ): Promise<number> {
    const db = await getDb();
    let promoted = 0;
    for (const row of rows) {
      let payload: DeliveryPayload;
      try {
        payload = parseDeliveryPayload(row.payload);
      } catch {
        continue; // the flush path's own drop handling deals with these on the next wake
      }
      const config = getRoutingConfig(name);
      const route = resolveRoute(config, await matchMetaFor(name, config, payload));
      const thread = payload.session ?? route.session;
      payload.held = {
        at: parseDbTimestamp(row.created_at)?.getTime() ?? Date.now(),
        scope: hold.scope,
        until: hold.until,
      };
      try {
        await db
          .update(deliveryQueue)
          .set({ status: "held", thread, payload: JSON.stringify(payload) })
          .where(eq(deliveryQueue.id, row.id));
        promoted++;
      } catch (err) {
        // Left sleep-queued: it retries on the next wake rather than being lost.
        slog.warn(`failed to hold queued message ${row.id} for ${name}`, log.errorData(err));
      }
    }
    return promoted;
  }

  /**
   * Flush all queued sleep messages for a mind on wake. Rows are grouped by channel
   * and each channel group is delivered as ONE pre-batched turn (#382) — a night's
   * backlog becomes one stack per channel, not N cold-start doorbells. Delivery is
   * all-or-nothing per channel: a failed group's rows stay queued for the next wake,
   * while other channels still flush.
   */
  async flushQueuedMessages(name: string): Promise<number> {
    try {
      const db = await getDb();
      // Ordered explicitly: arrival order within a channel is the promise this flush
      // makes to the mind, and a bare select makes no such guarantee.
      const rows = await db
        .select()
        .from(deliveryQueue)
        .where(and(eq(deliveryQueue.mind, name), eq(deliveryQueue.status, "sleep-queued")))
        .orderBy(deliveryQueue.id)
        .all();

      if (rows.length === 0) return 0;

      // A mind over its spend cap is not delivered to — and this path POSTs straight to
      // the mind, so without this check a night's backlog would land un-held and
      // un-prefaced, falsifying the notice that told the mind its messages were being
      // kept. Hand the rows to the delivery queue's own hold instead of leaving them
      // sleep-queued: nothing re-runs this flush until the *next* wake, which could be a
      // day after the cap resets. One hold store, one release path.
      // Momentary holds (#823's concurrency gate) are not a reason to park a night's
      // backlog for the next wake — `deliverBatch` waits out a running turn itself.
      const hold = tryGetDeliveryManager()?.holdReason(name, "main");
      if (hold && !hold.momentary) {
        const held = await this.holdQueuedMessages(name, rows, hold);
        slog.info(
          `${name} woke over its spend cap (${hold.reason}); handed ${held} queued ` +
            "message(s) to the delivery hold, to arrive when the period resets",
        );
        const heldState = this.states.get(name);
        if (heldState) {
          heldState.queuedMessageCount = Math.max(0, heldState.queuedMessageCount - held);
          this.saveState();
        }
        return 0;
      }

      // Parse payloads, dropping any that can never be delivered so they don't wedge
      // the flush (or replay forever on every wake). Group survivors by channel,
      // preserving arrival order within each channel.
      const groups = new Map<string, { id: number; payload: DeliveryPayload }[]>();
      for (const row of rows) {
        let payload: DeliveryPayload;
        try {
          payload = parseDeliveryPayload(row.payload);
        } catch (err) {
          slog.warn(
            `dropping unparseable queued message ${row.id} for ${name}`,
            log.errorData(err),
          );
          await db.delete(deliveryQueue).where(eq(deliveryQueue.id, row.id));
          continue;
        }
        const channel = payload.channel ?? "unknown";
        if (!groups.has(channel)) groups.set(channel, []);
        groups.get(channel)?.push({ id: row.id, payload });
      }

      let deliveredCount = 0;
      for (const [channel, items] of groups) {
        const delivered = await this.deliverQueuedBatch(
          name,
          items.map((i) => i.payload),
        );
        if (!delivered) {
          // Whole-group failure: leave this channel's rows queued so they retry on the
          // next wake, but keep flushing the other (independent) channels.
          slog.warn(
            `failed to flush ${items.length} queued message(s) on ${channel} for ${name}; leaving them queued`,
          );
          continue;
        }
        // Delete the group's rows only after a successful batch ack.
        await db.delete(deliveryQueue).where(
          inArray(
            deliveryQueue.id,
            items.map((i) => i.id),
          ),
        );
        deliveredCount += items.length;
      }

      const state = this.states.get(name);
      if (state) {
        state.queuedMessageCount = Math.max(0, state.queuedMessageCount - deliveredCount);
      }

      return deliveredCount;
    } catch (err) {
      slog.warn(`failed to flush queued messages for ${name}`, log.errorData(err));
      return 0;
    }
  }

  /**
   * Deliver one channel's worth of queued messages as a single pre-batched turn on
   * the wake path. Extracted as a seam so the flush loop can be unit-tested without
   * the real delivery stack. Returns whether the batch was handed off to the mind.
   */
  protected async deliverQueuedBatch(name: string, payloads: DeliveryPayload[]): Promise<boolean> {
    // Import lazily to avoid a circular dependency with message-delivery.
    const { deliverBatch } = await import("../delivery/message-delivery.js");
    return deliverBatch(name, payloads);
  }

  // --- Wake failure handling (#419) ---

  /**
   * Record a failed wake attempt. Applies exponential backoff between retries and,
   * after MAX_WAKE_ATTEMPTS consecutive failures, gives up and marks the mind errored
   * rather than retrying every tick forever.
   */
  protected async handleWakeFailure(name: string, err: unknown): Promise<void> {
    const state = this.states.get(name);
    if (!state?.sleeping) return;

    state.wakeFailures = (state.wakeFailures ?? 0) + 1;

    if (state.wakeFailures >= MAX_WAKE_ATTEMPTS) {
      await this.markWakeErrored(name, err);
      return;
    }

    const backoff = WAKE_BACKOFF_MS[Math.min(state.wakeFailures - 1, WAKE_BACKOFF_MS.length - 1)];
    state.nextWakeAttemptAt = new Date(Date.now() + backoff).toISOString();
    this.saveState();
    slog.warn(
      `failed to wake ${name} (attempt ${state.wakeFailures}/${MAX_WAKE_ATTEMPTS}); retrying in ${Math.round(backoff / 60_000)}m`,
      log.errorData(err),
    );
  }

  /** Clear wake-failure backoff after a successful wake. */
  private resetWakeBackoff(name: string): void {
    const state = this.states.get(name);
    if (!state) return;
    if (state.wakeFailures === 0 && state.nextWakeAttemptAt === null) return;
    state.wakeFailures = 0;
    state.nextWakeAttemptAt = null;
    this.saveState();
  }

  /**
   * A mind has failed to wake too many times — it isn't asleep, it's broken.
   * Clear the sleep state (so the tick stops retrying) and surface the failure
   * loudly: error log, activity event for the web UI, and a mind notice so the
   * mind learns what happened on its next successful session. A manual
   * `volute clock wake` / `volute mind start` is the recovery path.
   */
  protected async markWakeErrored(name: string, err: unknown): Promise<void> {
    const detail = err instanceof Error ? err.message : String(err);
    // The mind never woke — clear its sleep state entirely (no lastWakeAt, unlike
    // a successful markAwake) so the tick stops retrying and nothing lingers.
    this.states.delete(name);
    this.saveState();

    slog.error(
      `${name} failed to wake ${MAX_WAKE_ATTEMPTS} times in a row; giving up and marking errored`,
      log.errorData(err),
    );

    try {
      await publishActivity({
        type: "mind_stopped",
        mind: name,
        summary: `${name} failed to wake after ${MAX_WAKE_ATTEMPTS} attempts`,
        metadata: { error: "wake_failed", detail },
      });
    } catch (e) {
      slog.error(`failed to publish wake-failure activity for ${name}`, log.errorData(e));
    }

    await recordNotice({
      mind: name,
      thread: MIND_LEVEL_THREAD,
      kind: "startup",
      reason: "startup_failed",
      detail: `Wake failed ${MAX_WAKE_ATTEMPTS} times in a row and was given up. Last error: ${detail}`,
    });
  }

  // --- Internal methods ---

  private markSleeping(name: string, opts?: { voluntaryWakeAt?: string }): void {
    const sleepConfig = this.getSleepConfig(name);
    const state: SleepState = {
      sleeping: true,
      waking: false,
      sleepingSince: new Date().toISOString(),
      // An explicit voluntary wake-at is authoritative for the night — null out
      // the cron wake so an earlier scheduled wake can't silently override it.
      scheduledWakeAt: opts?.voluntaryWakeAt ? null : this.getNextWakeTime(sleepConfig),
      wokenByTrigger: false,
      voluntaryWakeAt: opts?.voluntaryWakeAt ?? null,
      queuedMessageCount: this.states.get(name)?.queuedMessageCount ?? 0,
      triggerWakeHistory: [],
      wakeFailures: 0,
      nextWakeAttemptAt: null,
      lastWakeAt: this.states.get(name)?.lastWakeAt ?? null,
    };
    this.states.set(name, state);
    this.saveState();
  }

  /**
   * The mind is up and has (or is about to have) its wake event: awake, with its backlog
   * still draining. `sleepingSince` and the wake times are deliberately left in place —
   * they are what {@link loadState} needs to redo an interrupted wake after a restart.
   */
  private markWaking(name: string): void {
    const state = this.states.get(name);
    if (!state) return;
    state.sleeping = false;
    state.waking = true;
    state.wokenByTrigger = false;
    // Stamp the wake now, not at markAwake: the level-triggered sleep-onset exemption
    // (#453) is what keeps the tick from putting a mind waking inside its own sleep
    // window straight back to bed.
    state.lastWakeAt = new Date().toISOString();
    this.saveState();
  }

  private markAwake(name: string): void {
    // Keep a minimal awake entry recording when the mind last fully woke, so
    // level-triggered sleep onset (#453) won't immediately re-sleep a mind woken
    // inside its own sleep window (manual `clock wake` or a scheduled wake).
    this.states.set(name, { ...defaultState(), lastWakeAt: new Date().toISOString() });
    this.saveState();
  }

  private getNextWakeTime(config: SleepConfig | null): string | null {
    if (!config?.schedule?.wake) return null;
    try {
      const interval = CronExpressionParser.parse(config.schedule.wake);
      return interval.next().toDate().toISOString();
    } catch (err) {
      slog.warn(`invalid wake cron "${config.schedule.wake}"`, log.errorData(err));
      return null;
    }
  }

  private async tick(): Promise<void> {
    const now = new Date();

    // Iterate minds that have sleep configs or sleep state, avoiding a full registry query
    const mindNames = new Set([...this.sleepConfigs.keys(), ...this.states.keys()]);

    for (const name of mindNames) {
      await this.evaluateMind(name, now);
    }
  }

  /**
   * Per-mind tick evaluation. The wake checks depend only on the persisted sleep
   * state — never on a currently-enabled sleep config — so a mind that was put to
   * sleep with a wake time still wakes even if the schedule is later disabled or
   * removed (or never existed, e.g. a bare `clock sleep --wake-at`). Only the
   * sleep-onset check requires a running mind with an enabled schedule.
   */
  private async evaluateMind(name: string, now: Date): Promise<void> {
    const state = this.states.get(name);

    if (state?.sleeping) {
      // In wake-failure backoff — wait before retrying rather than hammering
      // wakeMind every tick (#419).
      if (state.nextWakeAttemptAt && now < new Date(state.nextWakeAttemptAt)) return;

      // Voluntary wake time
      if (state.voluntaryWakeAt && now >= new Date(state.voluntaryWakeAt)) {
        this.initiateWake(name).catch((err) =>
          slog.error(`failed voluntary wake for ${name}`, log.errorData(err)),
        );
        return;
      }

      // Scheduled wake time
      if (state.scheduledWakeAt && now >= new Date(state.scheduledWakeAt)) {
        this.initiateWake(name).catch((err) =>
          slog.error(`failed scheduled wake for ${name}`, log.errorData(err)),
        );
        return;
      }

      // Sleeping but not yet time to wake (or intentionally indefinite) — done.
      return;
    }

    // Sleep-onset — requires a running mind and an enabled schedule.
    const mind = await findMind(name);
    if (!mind?.running) return;
    const config = this.getSleepConfig(name);
    if (!config?.enabled || !config.schedule) return;

    if (this.shouldSleepNow(config.schedule, state?.lastWakeAt ?? null, now)) {
      this.initiateSleep(name).catch((err) =>
        slog.error(`failed to initiate sleep for ${name}`, log.errorData(err)),
      );
    }
  }

  /**
   * Level-triggered sleep-onset decision: sleep whenever we're inside the nightly
   * window, not only on the exact sleep minute — so a daemon restart or a stalled
   * tick across the sleep minute still puts the mind to bed on the next tick.
   *
   * Manual-wake exemption: a full wake inside the current window (human
   * `clock wake`, or a scheduled wake) suppresses re-sleep until the next window
   * begins, so `volute clock wake` at 3am sticks instead of being undone a minute
   * later.
   */
  shouldSleepNow(
    schedule: { sleep: string; wake: string },
    lastWakeAt: string | null,
    now: Date,
  ): boolean {
    const { inWindow, windowStart } = this.inSleepWindow(schedule, now);
    if (!inWindow || !windowStart) return false;
    if (lastWakeAt && new Date(lastWakeAt) >= windowStart) return false;
    return true;
  }

  /**
   * Whether `now` falls inside the mind's nightly sleep window: the most recent
   * sleep-cron fire is more recent than the most recent wake-cron fire. Returns
   * the window start (last sleep fire) for the manual-wake exemption check.
   */
  inSleepWindow(
    schedule: { sleep: string; wake: string },
    now: Date,
  ): { inWindow: boolean; windowStart: Date | null } {
    try {
      const prevSleep = CronExpressionParser.parse(schedule.sleep, { currentDate: now })
        .prev()
        .toDate();
      const prevWake = CronExpressionParser.parse(schedule.wake, { currentDate: now })
        .prev()
        .toDate();
      return { inWindow: prevSleep > prevWake, windowStart: prevSleep };
    } catch (err) {
      slog.warn(
        `invalid sleep/wake cron "${schedule.sleep}"/"${schedule.wake}"`,
        log.errorData(err),
      );
      return { inWindow: false, windowStart: null };
    }
  }

  /** Resolve when the mind's current turn ends, its process goes away (#1097), or after
   *  `timeoutMs` — saying which. Protected as a test seam for the wake sequence. */
  protected async waitForIdle(
    name: string,
    timeoutMs: number,
  ): Promise<"idle" | "stopped" | "timeout"> {
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        unsub();
        resolve("timeout");
      }, timeoutMs);

      const unsub = subscribe((event) => {
        if (event.mind !== name) return;
        const ended =
          event.type === "mind_stopped"
            ? "stopped"
            : event.type === "mind_done" || event.type === "mind_idle"
              ? "idle"
              : null;
        if (ended) {
          clearTimeout(timeout);
          unsub();
          resolve(ended);
        }
      });
    });
  }

  private async archiveSessions(name: string): Promise<void> {
    const dir = mindDir(name);
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 16);

    // Claude template: .mind/sessions/
    const sessionsDir = resolve(dir, ".mind", "sessions");
    if (existsSync(sessionsDir)) {
      const archiveDir = resolve(sessionsDir, "archive");
      mkdirSync(archiveDir, { recursive: true });

      for (const file of readdirSync(sessionsDir)) {
        if (file === "archive" || !file.endsWith(".json")) continue;
        const src = resolve(sessionsDir, file);
        const base = file.replace(/\.json$/, "");
        const dest = resolve(archiveDir, `${base}-${timestamp}.json`);
        try {
          renameSync(src, dest);
        } catch (err) {
          slog.warn(`failed to archive session ${file} for ${name}`, log.errorData(err));
        }
      }
    }

    // Pi template: .mind/pi-sessions/
    const piSessionsDir = resolve(dir, ".mind", "pi-sessions");
    if (existsSync(piSessionsDir)) {
      const archiveDir = resolve(piSessionsDir, "archive");
      mkdirSync(archiveDir, { recursive: true });

      for (const entry of readdirSync(piSessionsDir, { withFileTypes: true })) {
        if (entry.name === "archive" || !entry.isDirectory()) continue;
        const src = resolve(piSessionsDir, entry.name);
        const dest = resolve(archiveDir, `${entry.name}-${timestamp}`);
        try {
          renameSync(src, dest);
        } catch (err) {
          slog.warn(`failed to archive pi-session ${entry.name} for ${name}`, log.errorData(err));
        }
      }
    }

    // Codex and Antigravity templates: pointer files in .mind/codex-sessions/ and .mind/agy-sessions/.
    // Archive them like the claude branch so minds get a fresh session on wake and
    // the previous pointer/tail is preserved for session seeding.
    for (const dirName of ["codex-sessions", "agy-sessions"]) {
      const pointerDir = resolve(dir, ".mind", dirName);
      if (!existsSync(pointerDir)) continue;
      const archiveDir = resolve(pointerDir, "archive");
      mkdirSync(archiveDir, { recursive: true });

      for (const file of readdirSync(pointerDir)) {
        if (file === "archive" || !file.endsWith(".json")) continue;
        const src = resolve(pointerDir, file);
        const base = file.replace(/\.json$/, "");
        const dest = resolve(archiveDir, `${base}-${timestamp}.json`);
        try {
          renameSync(src, dest);
        } catch (err) {
          slog.warn(`failed to archive ${dirName} ${file} for ${name}`, log.errorData(err));
        }
      }
    }
  }

  private async runWakeContextScript(
    name: string,
    sleepingSince: string,
    duration: string,
  ): Promise<string> {
    const scriptPath = resolve(mindDir(name), "home", ".local", "hooks", "wake-context.sh");
    if (!existsSync(scriptPath)) return "";

    const input = JSON.stringify({
      sleepingSince,
      duration,
      wakeTime: new Date().toISOString(),
    });

    try {
      // The hook is mind-authored, so it goes through runMindScript rather than a
      // bare spawn (#871): the allowlisted mind env unconditionally, and the mind's
      // sandbox or OS user under the `sandbox`/`user` isolation modes. Under
      // isolation `none` there is no process isolation to apply and the hook runs
      // as the daemon's user — see runMindScript's docblock for why that is the
      // mode's meaning rather than a hole here.
      //
      // runMindScript writes stdin through the exec wrapper, whose stdin error
      // guard keeps a hook that never reads its input (the shipped default is
      // comments only) from EPIPE-ing the daemon to death (#864).
      const result = await runMindScript("bash", [scriptPath], {
        mindName: name,
        cwd: mindDir(name),
        stdin: input,
        timeout: 5000,
      });
      return result.trim();
    } catch (err) {
      const stderr = (err as { stderr?: string })?.stderr?.trim();
      slog.warn(`wake-context script failed for ${name}`, {
        ...log.errorData(err),
        ...(stderr ? { stderr } : {}),
      });
      // The daemon log is out of the mind's reach, so without this the orientation
      // the hook exists to give would just vanish (#1162). Same `hook_failed` notice
      // the mind-side hook loader sends, mind-level so any thread's next turn has it.
      // Never let reporting fail the wake itself.
      try {
        await recordNotice({
          mind: name,
          thread: MIND_LEVEL_THREAD,
          kind: "hook_failed",
          reason: "hook_failed",
          detail: wakeHookFailureMessage(err as ExecError, stderr),
        });
      } catch (noticeErr) {
        slog.warn(`failed to record wake-context failure for ${name}`, log.errorData(noticeErr));
      }
      return "";
    }
  }

  private buildTriggerWakeSummary(state: SleepState): string {
    const history = state.triggerWakeHistory;
    if (!history || history.length === 0) return "";

    const channels = [...new Set(history.map((h) => h.channel))];
    const times = history.length === 1 ? "once" : `${history.length} times`;
    return `You were briefly woken ${times} during sleep to handle messages on ${channels.join(", ")} (sessions were archived after each).`;
  }

  private async buildQueuedSummary(name: string): Promise<string> {
    try {
      const db = await getDb();
      const rows = await db
        .select({ channel: deliveryQueue.channel, sender: deliveryQueue.sender })
        .from(deliveryQueue)
        .where(and(eq(deliveryQueue.mind, name), eq(deliveryQueue.status, "sleep-queued")))
        .all();

      if (rows.length === 0) return "No messages arrived while you slept.";

      // Count per channel and collect unique senders
      const channelCounts = new Map<string, number>();
      const senders = new Set<string>();
      for (const row of rows) {
        const ch = row.channel ?? "unknown";
        channelCounts.set(ch, (channelCounts.get(ch) ?? 0) + 1);
        if (row.sender) senders.add(row.sender);
      }

      const parts = [...channelCounts.entries()].map(([ch, count]) => `${count} on ${ch}`);
      const senderNote = senders.size > 0 ? ` from ${[...senders].join(", ")}` : "";
      return `${rows.length} message${rows.length === 1 ? "" : "s"} arrived while you slept${senderNote} (${parts.join(", ")}). They'll be delivered to your normal channels now.`;
    } catch (err) {
      slog.error(`failed to build queued summary for ${name}`, log.errorData(err));
      return "Unable to check for queued messages — there may be messages waiting.";
    }
  }

  /**
   * Kill any process still listening on a port after stopMind.
   * Handles the case where something (e.g. a `volute mind restart` the mind ran) restarted
   * the server.
   */
  private async killOrphanOnPort(port: number): Promise<void> {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (!res.ok) return;
    } catch {
      return; // Port not in use — good
    }

    // Something is still listening — try lsof, fall back to /proc
    slog.warn(`orphan process found on port ${port} after sleep, killing`);
    const execFileAsync = promisify(execFile);
    try {
      const { stdout } = await execFileAsync("lsof", ["-ti", `:${port}`, "-sTCP:LISTEN"]);
      for (const line of stdout.trim().split("\n").filter(Boolean)) {
        const pid = parseInt(line, 10);
        if (pid > 0) {
          try {
            process.kill(pid, "SIGTERM");
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ESRCH") {
              slog.warn(`failed to kill orphan pid ${pid}`, log.errorData(err));
            }
          }
        }
      }
    } catch {
      // lsof not available (e.g. Docker slim) — try /proc/net/tcp6
      try {
        const portHex = port.toString(16).toUpperCase().padStart(4, "0");
        const tcp6 = readFileSync("/proc/net/tcp6", "utf-8");
        for (const line of tcp6.split("\n")) {
          if (!line.includes(`:${portHex} `)) continue;
          const fields = line.trim().split(/\s+/);
          if (fields[3] !== "0A") continue; // 0A = LISTEN
          const inode = parseInt(fields[9], 10);
          if (!inode) continue;
          // Find PID owning this inode
          for (const pidDir of readdirSync("/proc").filter((f) => /^\d+$/.test(f))) {
            try {
              const fds = readdirSync(`/proc/${pidDir}/fd`);
              for (const fd of fds) {
                try {
                  const link = readlinkSync(`/proc/${pidDir}/fd/${fd}`);
                  if (link.includes(`socket:[${inode}]`)) {
                    process.kill(parseInt(pidDir, 10), "SIGTERM");
                  }
                } catch {}
              }
            } catch {}
          }
        }
      } catch (err) {
        slog.warn(`failed to kill orphan on port ${port} via /proc`, log.errorData(err));
      }
    }

    // Wait for process to exit
    await new Promise((r) => setTimeout(r, 1000));
  }

  private onActivityEvent(event: ActivityEvent & { id: number; created_at: string }): void {
    const state = this.states.get(event.mind);
    if (!state?.sleeping || !state.wokenByTrigger) return;
    if (this.transitioning.has(event.mind)) return;

    if (event.type === "mind_idle") {
      // Mind went idle after trigger wake — return to sleep
      slog.info(`${event.mind} going back to sleep after trigger wake`);
      state.wokenByTrigger = false;
      this.transitioning.add(event.mind);

      // Stop first, then archive (no pre-sleep ritual — session is fresh)
      sleepMind(event.mind)
        .then(() => this.archiveSessions(event.mind))
        .then(() => {
          state.sleeping = true;
          // Keep the original bedtime (sleepingSince) — sleep never actually
          // ended during a trigger-wake. Only recompute the cron wake when no
          // voluntary wake-at is pinned for the night (it stays authoritative).
          if (!state.voluntaryWakeAt) {
            const sleepConfig = this.getSleepConfig(event.mind);
            state.scheduledWakeAt = this.getNextWakeTime(sleepConfig);
          }
          this.saveState();
          slog.info(`${event.mind} returned to sleep`);
        })
        .catch((err) => {
          slog.error(`failed to return ${event.mind} to sleep`, log.errorData(err));
        })
        .finally(() => {
          this.transitioning.delete(event.mind);
        });
    }
  }
}

let instance: SleepManager | null = null;

export function initSleepManager(): SleepManager {
  if (instance) throw new Error("SleepManager already initialized");
  instance = new SleepManager();
  return instance;
}

export function getSleepManager(): SleepManager {
  if (!instance) throw new ManagerNotReadyError("SleepManager", "initSleepManager");
  return instance;
}

/** Get SleepManager if initialized, or null. Safe to call before init. */
export function getSleepManagerIfReady(): SleepManager | null {
  return instance;
}
