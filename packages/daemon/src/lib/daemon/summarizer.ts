import { and, desc, eq, gte, inArray, like, lt, or, sql } from "drizzle-orm";
import { getUserByUsername } from "../auth.js";
import { getSpiritName } from "../config/setup.js";
import { getDb } from "../db.js";
import { publish as publishMindEvent } from "../events/mind-events.js";
import { getPrompt } from "../prompts.js";
import { messages, mindHistory, summaries, turns } from "../schema.js";
import { summarizeTool } from "../util/format-tool.js";
import log from "../util/logger.js";
import {
  getPeriodKey,
  getPreviousPeriodKey,
  getTimeRange,
  getUtcTimeRange,
  parseUtcDateTime,
  type TimerPeriod,
  utcDateTimeStr,
} from "../util/period-keys.js";
import { parseDbTimestamp } from "../util/time.js";
import {
  boundEntries,
  type Complete,
  completeAsMind,
  gatherOwnWords,
  gatherWritings,
  periodBounds,
  RECORD_MAX_CHARS,
  readMindSoul,
  writerReadiness,
} from "./consolidation.js";

const sLog = log.child("summarizer");

export { getPeriodKey, getPreviousPeriodKey, getTimeRange, type TimerPeriod };

/** All summary periods including event-driven turn summaries */
export type Period = "turn" | TimerPeriod;

export const SYSTEM_MIND = "_system";

/**
 * Where the home feed's AI daily digest is cached (`feed.ts`): `period = "day"` rows that share
 * the summaries table but belong to no mind. The name is reserved, so no mind can take it.
 */
export const DIGEST_MIND = "system";

/**
 * Rows that are a mind's own: not the `_system` rollup, and not the digest cache. Read as a
 * mind's day, the digest rows gave a mind nobody runs a week and month of rollups, which, with no
 * model to write them, were rewritten as placeholders every tick, forever (#1433).
 */
const isMindRow = () => sql`${summaries.mind} NOT IN (${SYSTEM_MIND}, ${DIGEST_MIND})`;

/**
 * A turn that has received a `done` but stayed `active` this long (no further events) is
 * treated as wedged and force-completed by the tick sweep.
 * The sweep also requires a prior `done`, so genuine in-progress work (no `done` yet) is
 * never cut short regardless of duration; this threshold just bounds how stale a finished
 * turn must look before we step in.
 */
const WEDGED_TURN_IDLE_MS = 15 * 60_000;

/** A tick running longer than this is presumed stuck, and the next one runs anyway. */
export const TICK_STALE_MS = 30 * 60_000;

// ── Turn summarization (event-driven) ──

export type HistoryRow = {
  id: number;
  type: string;
  channel: string | null;
  session: string | null;
  sender: string | null;
  content: string | null;
  metadata: string | null;
  turn_id: string | null;
  created_at: string;
};

async function gatherTurnEvents(
  mind: string,
  session: string | undefined,
  doneId: number,
): Promise<{ events: HistoryRow[]; fromId: number; toId: number }> {
  const db = await getDb();

  // Find previous done event ID using a subquery in the main query
  const subConditions = [
    eq(mindHistory.mind, mind),
    eq(mindHistory.type, "done"),
    lt(mindHistory.id, doneId),
  ];
  if (session) subConditions.push(eq(mindHistory.thread, session));

  const prevDoneSubquery = db
    .select({ id: mindHistory.id })
    .from(mindHistory)
    .where(and(...subConditions))
    .orderBy(desc(mindHistory.id))
    .limit(1);

  const turnConditions = [
    eq(mindHistory.mind, mind),
    sql`${mindHistory.id} > COALESCE((${prevDoneSubquery}), 0)`,
    sql`${mindHistory.id} <= ${doneId}`,
  ];
  if (session) turnConditions.push(eq(mindHistory.thread, session));

  const events = await db
    .select({
      id: mindHistory.id,
      type: mindHistory.type,
      channel: mindHistory.channel,
      session: mindHistory.thread,
      sender: mindHistory.sender,
      content: mindHistory.content,
      metadata: mindHistory.metadata,
      turn_id: mindHistory.turn_id,
      created_at: mindHistory.created_at,
    })
    .from(mindHistory)
    .where(and(...turnConditions))
    .orderBy(mindHistory.id);

  return {
    events,
    fromId: events.length > 0 ? events[0].id : doneId,
    toId: doneId,
  };
}

async function gatherTurnEventsByTurnId(
  turnId: string,
): Promise<{ events: HistoryRow[]; fromId: number; toId: number }> {
  const db = await getDb();
  const events = await db
    .select({
      id: mindHistory.id,
      type: mindHistory.type,
      channel: mindHistory.channel,
      session: mindHistory.thread,
      sender: mindHistory.sender,
      content: mindHistory.content,
      metadata: mindHistory.metadata,
      turn_id: mindHistory.turn_id,
      created_at: mindHistory.created_at,
    })
    .from(mindHistory)
    .where(eq(mindHistory.turn_id, turnId))
    .orderBy(mindHistory.id);

  return {
    events,
    fromId: events.length > 0 ? events[0].id : 0,
    toId: events.length > 0 ? events[events.length - 1].id : 0,
  };
}

function parseEventMetadata(events: HistoryRow[]): Map<number, Record<string, unknown>> {
  const parsed = new Map<number, Record<string, unknown>>();
  for (const ev of events) {
    if (ev.metadata) {
      try {
        parsed.set(ev.id, JSON.parse(ev.metadata));
      } catch (err) {
        sLog.debug(`failed to parse metadata for event ${ev.id}`, log.errorData(err));
      }
    }
  }
  return parsed;
}

function buildTurnDeterministicSummary(
  events: HistoryRow[],
  parsedMeta: Map<number, Record<string, unknown>>,
): string {
  const channels = new Set<string>();
  const tools: string[] = [];
  let hasInbound = false;
  let hasOutbound = false;
  let eventLabel: string | undefined;

  for (const ev of events) {
    if (ev.type === "inbound") {
      hasInbound = true;
      if (ev.channel) channels.add(ev.channel);
    }
    // Events need naming here too, not only in buildTranscript. This is the fallback used
    // whenever the mind's model can't write the summary (unusable here, over its cap, 401,
    // rate-limited, expired OAuth) — without it a schedule/orientation/wake turn degrades to a
    // bare "Turn completed." and the trigger vanishes precisely when a host is least able to
    // see what happened.
    if (ev.type === "event") {
      const label = parsedMeta.get(ev.id)?.label;
      eventLabel = typeof label === "string" && label ? label : "System event";
    }
    if (ev.type === "outbound" || ev.type === "text") {
      hasOutbound = true;
    }
    if (ev.type === "tool_use") {
      const meta = parsedMeta.get(ev.id);
      if (meta?.name) tools.push(meta.name as string);
    }
  }

  const parts: string[] = [];
  if (eventLabel) {
    parts.push(`System event: ${eventLabel}`);
  }
  if (hasInbound) {
    const channelList = [...channels];
    parts.push(
      channelList.length > 0 ? `Received message on ${channelList.join(", ")}` : "Received message",
    );
  }
  if (tools.length > 0) {
    const unique = [...new Set(tools)];
    parts.push(`Used ${unique.join(", ")}`);
  }
  if (hasOutbound) {
    parts.push("Sent response");
  }

  return parts.length > 0 ? `${parts.join(". ")}.` : "Turn completed.";
}

/**
 * A turn that left no visible output but ended cleanly — a `done`, no error — having produced
 * output: a `silent` (or `private`) mind's turn, whose thinking, text and tool calls never
 * reached the daemon. An interrupted turn produced nothing, or failed, and fails this.
 */
function isQuietTurn(events: HistoryRow[]): boolean {
  if (!events.some((ev) => ev.type === "done")) return false;
  if (events.some((ev) => ev.type === "error")) return false;
  return events.some((ev) => {
    if (ev.type !== "usage" || !ev.metadata) return false;
    try {
      const output = (JSON.parse(ev.metadata) as { output_tokens?: unknown }).output_tokens;
      return typeof output === "number" && output > 0;
    } catch {
      return false;
    }
  });
}

/**
 * A quiet turn's summary: what reached it — who, on which channel, or which event — and that
 * the mind took a turn. Nothing it kept from observers exists to be told, and nothing is
 * guessed in its place.
 */
function quietTurnSummary(
  events: HistoryRow[],
  parsedMeta: Map<number, Record<string, unknown>>,
): string {
  const parts: string[] = [];
  for (const ev of events) {
    if (ev.type === "inbound") {
      const from = ev.sender ? ` from ${ev.sender}` : "";
      const on = ev.channel ? ` on ${ev.channel}` : "";
      parts.push(`Received a message${from}${on}`);
    } else if (ev.type === "event") {
      const label = parsedMeta.get(ev.id)?.label;
      parts.push(typeof label === "string" && label ? `System event: ${label}` : "System event");
    }
  }
  parts.push("Took a turn with no visible output");
  return `${[...new Set(parts)].join(". ")}.`;
}

/**
 * Per-message cap on inbound content. Inbound is somebody else's words arriving from a channel
 * — its length is set by whoever is talking, not by anything Volute controls, so a single pasted
 * document could otherwise carry the whole transcript (and its cost) with it.
 */
export const TRANSCRIPT_INBOUND_MAX_CHARS = 500;

/** Cap on the whole transcript. Tool-heavy turns run long; head + tail keeps both ends. */
export const TRANSCRIPT_MAX_CHARS = 8000;

/** Marker left at every cut, so the model sees a gap instead of interpolating across it. */
const CUT_MARKER = "[… truncated …]";

function capInboundContent(content: string): string {
  return content.length > TRANSCRIPT_INBOUND_MAX_CHARS
    ? `${content.slice(0, TRANSCRIPT_INBOUND_MAX_CHARS)} ${CUT_MARKER}`
    : content;
}

/**
 * Below this much remaining room, a partial line isn't worth keeping — a 20-char sliver of a
 * reply says less than the omitted-lines marker already does.
 */
const MIN_PARTIAL_CHARS = 80;

/**
 * Bound a long transcript to head + tail, cutting on line boundaries.
 *
 * The cut is always marked. A silent truncation is the failure mode the never-truncate rule on
 * the mind's own lines is guarding against: the model reads across an invisible cut and invents
 * a continuity that never existed, which then lands in the mind's memory as a false one. A
 * visible `[… N lines omitted …]` is something the model can summarize *around*.
 *
 * The line straddling each boundary is kept as a *marked slice* rather than dropped whole. Whole-
 * line dropping is how a mind's own long reply — the one line the summarizer most needs — vanishes
 * from its own turn summary while the budget goes to tool-result noise, which is a worse loss than
 * the marked cut we were avoiding.
 */
function boundTranscript(lines: string[]): string {
  const full = lines.join("\n");
  if (full.length <= TRANSCRIPT_MAX_CHARS) return full;

  // Reserve the omitted-lines marker out of the budget, so TRANSCRIPT_MAX_CHARS is a real
  // ceiling rather than a ceiling plus however long the marker turned out to be.
  const markerBudget = `[… ${lines.length} lines omitted …]`.length + 1;
  const half = Math.floor((TRANSCRIPT_MAX_CHARS - markerBudget) / 2);
  // Longest slice of a line that still leaves room for " " + CUT_MARKER and the newline.
  const sliceRoom = (room: number) => room - CUT_MARKER.length - 2;

  const head: string[] = [];
  let headRoom = half;
  let i = 0;
  while (i < lines.length && lines[i].length + 1 <= headRoom) {
    head.push(lines[i]);
    headRoom -= lines[i].length + 1;
    i++;
  }
  // How much of the head's boundary line was shown, so the tail below can pick up after it
  // rather than repeating it.
  let headPartial: { line: number; shown: number } | undefined;
  if (i < lines.length && headRoom >= MIN_PARTIAL_CHARS) {
    const shown = Math.min(sliceRoom(headRoom), lines[i].length);
    head.push(`${lines[i].slice(0, shown)} ${CUT_MARKER}`);
    headPartial = { line: i, shown };
    i++;
  }

  const tail: string[] = [];
  let tailRoom = half;
  let j = lines.length - 1;
  while (j >= i && lines[j].length + 1 <= tailRoom) {
    tail.unshift(lines[j]);
    tailRoom -= lines[j].length + 1;
    j--;
  }
  if (tailRoom >= MIN_PARTIAL_CHARS) {
    if (j >= i) {
      tail.unshift(`${CUT_MARKER} ${lines[j].slice(-sliceRoom(tailRoom))}`);
      j--;
    } else if (headPartial && j === headPartial.line) {
      // Everything left is the one line the head already sliced — a reply longer than the whole
      // budget. Spend the tail half on its *end* rather than leaving it unused: the end of a
      // reply is usually the conclusion, which is the part a summary most needs.
      const line = lines[headPartial.line];
      const unshown = line.length - headPartial.shown;
      if (unshown >= MIN_PARTIAL_CHARS) {
        tail.unshift(`${CUT_MARKER} ${line.slice(-Math.min(sliceRoom(tailRoom), unshown))}`);
      }
    }
  }

  // Only fully-dropped lines are counted; the two boundary lines are present in part, and carry
  // their own marker. With none left over, the slice markers alone already show the cut.
  const omitted = j - i + 1;
  if (omitted <= 0) return [...head, ...tail].join("\n");
  return [...head, `[… ${omitted} line${omitted === 1 ? "" : "s"} omitted …]`, ...tail].join("\n");
}

function transcriptLines(
  events: HistoryRow[],
  parsedMeta: Map<number, Record<string, unknown>>,
  mind: string,
  capInbound: boolean,
): string[] {
  const lines: string[] = [];
  for (const ev of events) {
    switch (ev.type) {
      // Inbound messages come from *other* people. Attribute them to the sender by name (and
      // channel) so the summarizer never absorbs someone else's first-person statements into
      // the mind's own "I" in a multi-party channel.
      case "inbound": {
        const on = ev.channel ? ` on ${ev.channel}` : "";
        const from = ev.sender ? ` from ${ev.sender}` : "";
        const body = ev.content ?? "";
        lines.push(`[inbound${on}${from}] ${capInbound ? capInboundContent(body) : body}`);
        break;
      }
      // A system event is what triggered the turn — the summarizer needs to see it, or a
      // schedule/orientation/wake turn gets summarized from its tool calls alone, with no
      // idea what prompted them. Framed as an event, not an inbound message: it has no
      // sender, and the summary shouldn't imply someone spoke to the mind.
      case "event": {
        const label = parsedMeta.get(ev.id)?.label;
        const named = typeof label === "string" && label ? `: ${label}` : "";
        lines.push(`[system event${named}] ${ev.content ?? ""}`);
        break;
      }
      // The mind's own output/thoughts, labeled with its name so the "I" is unambiguous. Never
      // truncated per-line — a mid-sentence fragment is worse than a long line, because the model
      // interpolates over the cut and invents a false memory. (The whole-transcript bound below
      // can still drop lines from the middle, but it marks the gap so nothing is interpolated.)
      case "outbound":
      case "text":
        lines.push(`[${mind} replied] ${ev.content ?? ""}`);
        break;
      case "tool_use": {
        const meta = parsedMeta.get(ev.id);
        const toolInfo = meta
          ? summarizeTool(
              (meta.name as string) ?? "tool",
              (meta.input as Record<string, unknown>) ?? {},
            )
          : "tool";
        lines.push(toolInfo);
        break;
      }
      case "tool_result": {
        const raw = ev.content ?? "";
        // Marked like every other cut: an unmarked 200-char slice reads as a complete result,
        // so a truncated one looks like a tool that returned exactly that and stopped.
        const content = raw.length > 200 ? `${raw.slice(0, 200)} ${CUT_MARKER}` : raw;
        const meta = parsedMeta.get(ev.id);
        const isError = !!meta?.is_error;
        lines.push(isError ? `[result error] ${content}` : `[result] ${content}`);
        break;
      }
      case "thinking":
        lines.push(`[${mind} thinking] ${ev.content ?? ""}`);
        break;
    }
  }
  return lines;
}

/**
 * The turn transcript handed to the summarizer.
 *
 * The per-message inbound cap only applies once the whole transcript is over budget. Applying it
 * unconditionally would clip a 2000-char question down to 500 on a turn that was never near the
 * bound — costing nothing and losing the very thing the mind was answering. Over budget, capping
 * inbound first is what stops one pasted document from crowding out everything else.
 */
export function buildTranscript(
  events: HistoryRow[],
  parsedMeta: Map<number, Record<string, unknown>>,
  mind: string,
): string {
  const uncapped = transcriptLines(events, parsedMeta, mind, false);
  const full = uncapped.join("\n");
  if (full.length <= TRANSCRIPT_MAX_CHARS) return full;
  return boundTranscript(transcriptLines(events, parsedMeta, mind, true));
}

/**
 * A one-line identity for the mind (display name + description from its users-table profile),
 * prepended to the turn-summary input so the summarizer knows whose voice it's writing in.
 * Returns "" when the mind has no profile or the lookup fails — the summary proceeds without it.
 */
async function getMindIdentityLine(mind: string): Promise<string> {
  try {
    const user = await getUserByUsername(mind);
    if (!user) return "";
    const name = user.display_name?.trim();
    const desc = user.description?.trim();
    if (!name && !desc) return "";
    const who = name ? `${mind} (${name})` : mind;
    return `[about the mind] ${who}${desc ? `: ${desc}` : ""}`;
  } catch (err) {
    sLog.debug(`failed to load identity for ${mind}`, log.errorData(err));
    return "";
  }
}

/**
 * Turns whose `done` arrived with no visible output and no `usage` yet, held for the usage
 * that decides whether they were quiet or interrupted (#1298). A turn's `usage` is a
 * separate POST, often handled after its `done`; summarizing on the `done` alone would
 * delete every quiet turn. A turn opening next on the thread proves nothing about it, so the
 * hold ends only when the usage lands (`resumeOnUsage`) or after `USAGE_HOLD_MS` — soon
 * enough that an interrupted turn's message still reaches the turn that answers it.
 */
const awaitingUsage = new Map<
  string,
  {
    mind: string;
    session: string | undefined;
    /** The process that ran it, to hand an interrupted turn's message on (`handOff`). */
    process: string | undefined;
    at: number;
    timer: ReturnType<typeof setTimeout>;
  }
>();
const USAGE_HOLD_MS = 2 * 60_000;

/** Turns being summarized now: the hold's timer and the tick must not both take one. */
const summarizing = new Set<string>();

/** End a held turn's hold and summarize it as it now stands. Exported for tests. */
export function settleHeld(turnId: string): void {
  const held = awaitingUsage.get(turnId);
  if (!held) return;
  clearTimeout(held.timer);
  if (summarizing.has(turnId)) {
    // A pass on it is still running: try again once it has finished.
    held.timer = setTimeout(() => settleHeld(turnId), 1000);
    held.timer.unref?.();
    return;
  }
  awaitingUsage.delete(turnId);
  void (async () => {
    // A usage that named the turn's delivery but was written with no turn — handled across
    // the `done` that recorded it — is the turn's: link it before judging the turn.
    const { deliveriesOf, linkReportsToTurn } = await import("./turn-tracker.js");
    const deliveries = held.process ? deliveriesOf(held.process, turnId) : [];
    if (held.session && deliveries.length > 0) {
      await linkReportsToTurn(held.mind, held.session, turnId, deliveries);
    }
    await summarizeTurn(held.mind, held.session, undefined, 0, turnId, undefined, {
      handOff: held.process,
    });
  })().catch((err) => sLog.error("turn summarization failed", log.errorData(err)));
}

/** Summarize a held turn now that its `usage` has been recorded. */
export function resumeOnUsage(turnId: string): void {
  settleHeld(turnId);
}

/**
 * Summarize turns that ended (a `done`) and went quiet past `idleMs` with no summary — ones
 * held for a `usage` when the daemon restarted, whose hold died with it. Quiet, they are
 * summarized; interrupted, taken back, as `summarizeTurn` decides. Looks back a day.
 */
async function settleUnsummarizedTurns(idleMs: number): Promise<void> {
  const db = await getDb();
  const stamp = (ms: number) =>
    new Date(Date.now() - ms).toISOString().slice(0, 19).replace("T", " ");
  let rows: { id: string; mind: string; thread: string | null }[];
  try {
    rows = await db
      .select({ id: turns.id, mind: turns.mind, thread: turns.thread })
      .from(turns)
      .innerJoin(mindHistory, eq(mindHistory.turn_id, turns.id))
      .where(
        and(
          eq(turns.status, "complete"),
          gte(turns.created_at, stamp(24 * 60 * 60_000)),
          sql`not exists (select 1 from ${summaries} where ${summaries.mind} = ${turns.mind} and ${summaries.period} = 'turn' and ${summaries.period_key} = ${turns.id})`,
        ),
      )
      .groupBy(turns.id)
      .having(
        sql`max(${mindHistory.created_at}) < ${stamp(idleMs)} and sum(case when ${mindHistory.type} = 'done' then 1 else 0 end) > 0`,
      );
  } catch (err) {
    sLog.error("failed to query unsummarized turns", log.errorData(err));
    return;
  }
  for (const r of rows) {
    if (awaitingUsage.has(r.id)) {
      settleHeld(r.id);
      continue;
    }
    await summarizeTurn(r.mind, r.thread ?? undefined, undefined, 0, r.id).catch((err) =>
      sLog.error("turn summarization failed", log.errorData(err)),
    );
  }
}

/** Drop a process's held turns (on its stop): the tick settles them from the database. */
export function forgetAwaitingUsage(process: string): void {
  for (const [turnId, held] of awaitingUsage) {
    if ((held.process ?? held.mind) !== process) continue;
    clearTimeout(held.timer);
    awaitingUsage.delete(turnId);
  }
}

export async function summarizeTurn(
  mind: string,
  session: string | undefined,
  channel: string | undefined,
  doneId: number,
  turnId?: string,
  complete: Complete = (system, user) => completeAsMind(mind, system, user),
  opts: {
    /** Called on the turn's `done`: hold a turn whose `usage` is still to come. */
    onDone?: boolean;
    /**
     * The process that ran the turn, which has just ended, so an interrupted one's message
     * goes to that process's turn that answers it (`holdInterrupted`). Settled later, the
     * thread has moved on: it doesn't.
     */
    handOff?: string;
  } = {},
): Promise<void> {
  if (turnId) {
    if (summarizing.has(turnId)) return;
    summarizing.add(turnId);
  }
  try {
    await summarizeTurnOnce(mind, session, channel, doneId, turnId, complete, opts);
  } finally {
    if (turnId) summarizing.delete(turnId);
  }
}

async function summarizeTurnOnce(
  mind: string,
  session: string | undefined,
  channel: string | undefined,
  doneId: number,
  turnId?: string,
  complete: Complete = (system, user) => completeAsMind(mind, system, user),
  opts: {
    /** Called on the turn's `done`: hold a turn whose `usage` is still to come. */
    onDone?: boolean;
    /**
     * The process that ran the turn, which has just ended, so an interrupted one's message
     * goes to that process's turn that answers it (`holdInterrupted`). Settled later, the
     * thread has moved on: it doesn't.
     */
    handOff?: string;
  } = {},
): Promise<void> {
  const { events, fromId, toId } = turnId
    ? await gatherTurnEventsByTurnId(turnId)
    : await gatherTurnEvents(mind, session, doneId);

  if (events.length === 0) {
    // A turn opened for a delivery that never reached the mind, and nothing since: there is
    // nothing to summarize, and no row should stand for it.
    if (turnId) {
      try {
        const db = await getDb();
        const [gone] = await db
          .delete(turns)
          .where(and(eq(turns.id, turnId), eq(turns.status, "complete")))
          .returning({ id: turns.id });
        if (gone) publishMindEvent(mind, { mind, type: "turn_discarded", turnId });
      } catch (err) {
        sLog.warn(`failed to drop empty turn ${turnId}`, log.errorData(err));
      }
    }
    return;
  }

  // Resolve the turn this summary belongs to. When called without an explicit `turnId`
  // (completeTurn returned undefined because a wedged-turn sweep already completed the turn),
  // reuse the turn_id the events already carry so the summary keys on the turn UUID and
  // dedupes — instead of minting a "<mind>-<doneId>" key that produces a SECOND summary for
  // the same turn (see #395).
  const effectiveTurnId = turnId ?? events.find((ev) => ev.turn_id)?.turn_id ?? undefined;

  // If a summary for this turn already exists (the sweep summarized it first), stop here —
  // this also short-circuits the redundant AI call.
  if (effectiveTurnId && (await summaryExists(mind, "turn", effectiveTurnId))) return;

  // Detect interrupted turns. A turn with no visible output that still ended cleanly having
  // produced output is a quiet one, not an interrupted one: a `silent` mind's turn spent on
  // file work, say (#1298). It keeps its row and its own memory.
  const substantiveTypes = new Set(["text", "outbound", "tool_use", "tool_result", "thinking"]);
  const hasSubstantiveOutput = events.some((ev) => substantiveTypes.has(ev.type));
  const { wasInterrupted } = await import("./turn-tracker.js");
  const quiet =
    !hasSubstantiveOutput &&
    !(effectiveTurnId && wasInterrupted(effectiveTurnId)) &&
    isQuietTurn(events);
  if (
    !hasSubstantiveOutput &&
    !quiet &&
    opts.onDone &&
    effectiveTurnId &&
    // A failed turn sends no usage to wait for; nor does waiting change an interrupted one.
    !events.some((ev) => ev.type === "usage" || ev.type === "error") &&
    !wasInterrupted(effectiveTurnId)
  ) {
    const turnToSettle = effectiveTurnId;
    const timer = setTimeout(() => settleHeld(turnToSettle), USAGE_HOLD_MS);
    timer.unref?.();
    awaitingUsage.set(effectiveTurnId, {
      mind,
      session,
      process: opts.handOff,
      at: Date.now(),
      timer,
    });
    // A usage recorded since the events were read found nothing held to resume.
    const db = await getDb();
    const usage = await db
      .select({ id: mindHistory.id })
      .from(mindHistory)
      .where(and(eq(mindHistory.turn_id, effectiveTurnId), eq(mindHistory.type, "usage")))
      .get();
    // Resumed once this pass is done (it holds the turn's `summarizing` place).
    if (usage) setImmediate(() => resumeOnUsage(turnToSettle));
    return;
  }
  if (!hasSubstantiveOutput && !quiet) {
    sLog.info(
      `skipping summary for interrupted turn ${effectiveTurnId ?? "(no turn)"} (no substantive output)`,
    );
    if (effectiveTurnId) {
      try {
        const db = await getDb();
        const released = await db
          .update(mindHistory)
          .set({ turn_id: null })
          .where(
            and(
              eq(mindHistory.turn_id, effectiveTurnId),
              // Release system-event rows too, so an interrupted event turn's row can be
              // re-linked to the turn that actually processes it.
              inArray(mindHistory.type, ["inbound", "event"]),
            ),
          )
          .returning({ id: mindHistory.id });
        // The mind's next turn on the thread is normally the answer to them: it adopts them.
        const thread = (
          await db
            .select({ thread: turns.thread })
            .from(turns)
            .where(eq(turns.id, effectiveTurnId))
            .get()
        )?.thread;
        // Only when the turn has just ended: settled later, the thread has moved on, and its
        // next turn is no answer to these.
        const { holdInterrupted } = await import("./turn-tracker.js");
        if (opts.handOff)
          await holdInterrupted(
            mind,
            thread,
            opts.handOff,
            released.map((r) => r.id).sort((a, b) => a - b),
          );
        await db
          .update(messages)
          .set({ turn_id: null })
          .where(eq(messages.turn_id, effectiveTurnId));
        // The turn produced nothing — no output, no summary. Delete the row so it can't come
        // back from /history/turns as a junk "(no summary)" orphan (see #395).
        await db.delete(turns).where(eq(turns.id, effectiveTurnId));
        // A live timeline showing it as running drops it (it was opened on delivery).
        publishMindEvent(mind, { mind, type: "turn_discarded", turnId: effectiveTurnId });
      } catch (err) {
        sLog.error(`failed to clean up interrupted turn ${effectiveTurnId}`, log.errorData(err));
      }
    }
    return;
  }

  const parsedMeta = parseEventMetadata(events);

  const tools: string[] = [];
  for (const ev of events) {
    if (ev.type === "tool_use") {
      const meta = parsedMeta.get(ev.id);
      if (meta?.name) tools.push(meta.name as string);
    }
  }

  const fromTime = events[0].created_at;
  const toTime = events[events.length - 1].created_at;

  let summaryText: string;
  let deterministic: boolean;
  const written: Record<string, unknown> = {};

  // A quiet turn's transcript is only what reached it, so a model asked to summarize it
  // could only guess at what the mind did — and its guess would become the mind's memory.
  const transcript = quiet ? "" : buildTranscript(events, parsedMeta, mind);
  const outcome = transcript.trim()
    ? await complete(
        await getPrompt("turn_summary", { mind }),
        [await getMindIdentityLine(mind), transcript].filter(Boolean).join("\n\n"),
      )
    : null;
  if (outcome?.status === "ok") {
    summaryText = outcome.text;
    deterministic = false;
    if (outcome.model) written.model = outcome.model;
    if (outcome.costUsd !== undefined) written.cost_usd = outcome.costUsd;
  } else {
    summaryText = quiet
      ? quietTurnSummary(events, parsedMeta)
      : buildTurnDeterministicSummary(events, parsedMeta);
    deterministic = true;
  }

  const metadata = {
    deterministic,
    ...written,
    tool_count: tools.length,
    tools: [...new Set(tools)],
    from_id: fromId,
    to_id: toId,
    from_time: fromTime,
    to_time: toTime,
  };

  // Write to unified summaries table
  const periodKey = effectiveTurnId ?? `${mind}-${doneId}`;
  const db = await getDb();
  let summaryId: number | undefined;
  try {
    const result = await db
      .insert(summaries)
      .values({
        mind,
        period: "turn",
        period_key: periodKey,
        content: summaryText,
        metadata: JSON.stringify(metadata),
      })
      .onConflictDoNothing()
      .returning({ id: summaries.id });
    summaryId = result[0]?.id;

    // If conflict (duplicate), look up existing row for linking
    if (summaryId == null) {
      const existing = await db
        .select({ id: summaries.id })
        .from(summaries)
        .where(
          and(
            eq(summaries.mind, mind),
            eq(summaries.period, "turn"),
            eq(summaries.period_key, periodKey),
          ),
        )
        .get();
      summaryId = existing?.id;
    }
  } catch (err) {
    sLog.error(
      `failed to persist turn summary for ${mind} (events ${fromId}-${toId})`,
      log.errorData(err),
    );
    return;
  }

  // Link summary back to turn
  if (effectiveTurnId && summaryId != null) {
    setSummaryId(effectiveTurnId, summaryId).catch((err) => {
      sLog.error(`failed to link summary to turn ${effectiveTurnId}`, log.errorData(err));
    });
  }

  // Publish to SSE
  publishMindEvent(mind, {
    mind,
    type: "summary",
    session,
    channel,
    content: summaryText,
    metadata,
    turnId: effectiveTurnId,
  });
}

/** Update a turn's summary_id. */
async function setSummaryId(turnId: string, summaryId: number): Promise<void> {
  const db = await getDb();
  await db.update(turns).set({ summary_id: summaryId }).where(eq(turns.id, turnId));
}

// ── Mind-authored turn summaries ──

/** Max length of a mind-authored turn summary (matches the API's validation cap). */
export const MIND_TURN_SUMMARY_MAX_CHARS = 4000;

export type MindTurnSummaryResult =
  | { status: "ok"; created: boolean }
  | { status: "not_found" }
  | { status: "forbidden" }
  | { status: "invalid"; error: string };

/**
 * Supersede a turn's provisional (summarizer-authored) summary with the mind's own words.
 *
 * The automatic summarizer stays the provisional record; this lets a mind replace a turn's row
 * with its own account. It overwrites the `period:"turn"` row in place, marks it `author: "mind"`,
 * and preserves the replaced provisional text under `metadata.superseded` (kept stable across
 * repeated edits so the original auto-summary is never lost). When no summary row exists yet — the
 * mind got here before the automatic summarizer ran — it inserts one and links `turns.summary_id`;
 * `summarizeTurn`'s `summaryExists` guard then skips that turn, so the mind's account is respected.
 *
 * Only `period:"turn"` rows owned by `mind` are ever touched; rollups and `_system` rows are not.
 */
export async function supersedeTurnSummary(
  mind: string,
  turnId: string,
  content: string,
): Promise<MindTurnSummaryResult> {
  const text = content.trim();
  if (!text) return { status: "invalid", error: "content is required" };
  if (text.length > MIND_TURN_SUMMARY_MAX_CHARS) {
    return {
      status: "invalid",
      error: `content exceeds ${MIND_TURN_SUMMARY_MAX_CHARS} characters`,
    };
  }

  const db = await getDb();
  const turn = await db.select().from(turns).where(eq(turns.id, turnId)).get();
  if (!turn) return { status: "not_found" };
  if (turn.mind !== mind) return { status: "forbidden" };

  const existing = await db
    .select({ id: summaries.id, content: summaries.content, metadata: summaries.metadata })
    .from(summaries)
    .where(
      and(eq(summaries.mind, mind), eq(summaries.period, "turn"), eq(summaries.period_key, turnId)),
    )
    .get();

  const authoredAt = utcDateTimeStr(new Date());
  let created: boolean;

  if (existing) {
    const prevMeta = parseMeta(existing.metadata);
    // Preserve the replaced provisional: on a re-edit keep the ORIGINAL provisional (already
    // captured), otherwise capture the row being replaced now, so the auto-summary survives.
    let superseded = prevMeta.superseded;
    if (superseded === undefined) {
      const captured: Record<string, unknown> = { content: existing.content };
      if (typeof prevMeta.deterministic === "boolean")
        captured.deterministic = prevMeta.deterministic;
      superseded = captured;
    }
    const metadata = { ...prevMeta, author: "mind", authored_at: authoredAt, superseded };
    await db
      .update(summaries)
      .set({ content: text, metadata: JSON.stringify(metadata) })
      .where(eq(summaries.id, existing.id));
    created = false;
  } else {
    const metadata = { author: "mind", authored_at: authoredAt };
    const result = await db
      .insert(summaries)
      .values({
        mind,
        period: "turn",
        period_key: turnId,
        content: text,
        metadata: JSON.stringify(metadata),
      })
      .returning({ id: summaries.id });
    const summaryId = result[0]?.id;
    if (summaryId != null && turn.summary_id == null) {
      await setSummaryId(turnId, summaryId);
    }
    created = true;
  }

  publishMindEvent(mind, {
    mind,
    type: "summary",
    session: turn.thread ?? undefined,
    content: text,
    metadata: { author: "mind", authored_at: authoredAt },
    turnId,
  });

  return { status: "ok", created };
}

// ── Periodic summarization (timer-driven) ──

function getChildPeriod(period: TimerPeriod): Period {
  switch (period) {
    case "hour":
      return "turn";
    case "day":
      return "hour";
    case "week":
    case "month":
      return "day";
  }
}

function getScopeInstruction(mind: string): string {
  if (mind === SYSTEM_MIND) {
    return 'Write in third person, describing what the minds in the system did (e.g. "Alice explored...", "The system saw activity in..."). Reference minds by name.';
  }
  // A mind's rollups are its own memory of the period, not a report about it — they are what it
  // wakes into. Hence: its voice, no hindsight, nothing the record doesn't show, and other people
  // kept distinct from "I".
  return (
    `You are ${mind}, remembering. Write in the first person, as ${mind}'s own memory of this period — not a report about ${mind}. ` +
    "Write it as it would have been remembered at the end of the period: no hindsight, nothing from after it. " +
    "Stay anchored to what actually happened in the material below; don't invent events, feelings, or continuity it doesn't show. " +
    "The input opens with the period's bounds and every entry carries its time — a turn may have begun, or even ended, just before the period's start and been recorded inside it: read how long things took from each entry's own span and what came first from the order, and don't state a duration, count, or time the record doesn't show. " +
    `When other people or minds appear, name them and attribute their words and actions to them — never fold someone else's statements into "I". Never address anyone as "you". ` +
    `After the entries, the input may carry ${mind}'s own words from the period, verbatim ("[said HH:MM on <channel>]"), and what ${mind} wrote in its journal or dreams ("[journal <date>]", "[dream <file>]"). ` +
    "Those are the truest trace of your voice: let them shape how the memory sounds, without quoting them at length."
  );
}

// ── Deterministic fallback bounding & provisional retry ──

/**
 * Week/month deterministic fallbacks are an *index* of their children, not a verbatim
 * concatenation: one bounded line per child, capped in total. This keeps a failed AI call
 * from producing a 100k+ char blob that then poisons the next period's rollup.
 */
const DIGEST_CHILD_CHARS = 200;
const DIGEST_MAX_CHARS = 4000;
const DIGEST_NOTICE = "(auto-generated digest — AI summary pending)";

/** When rolling per-mind summaries into a _system summary, cap each child fed to the AI. */
const ROLLUP_CHILD_CHARS = 2000;

/**
 * A deterministic week/month summary is *provisional*: the summarizer retries it on later
 * ticks (replacing the row on AI success) until it heals or the budget runs out. This bounds
 * the "one transient AI outage scars a month forever" failure mode and heals existing blobs.
 */
const PROVISIONAL_MAX_ATTEMPTS = 5;
const PROVISIONAL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Minimum spacing between provisional retries. The summarizer tick runs every 5 minutes and
 * `repairProvisionalSummaries` retries every due row on each tick, so without spacing the whole
 * attempt budget would burn in ~25 minutes — the 7-day window would never bind and any AI outage
 * longer than that would scar the summary permanently. Spacing the attempts (~1.4 days apart) makes
 * the budget genuinely span the window, so the row heals whenever the AI recovers within a week.
 */
const PROVISIONAL_RETRY_BACKOFF_MS = PROVISIONAL_WINDOW_MS / PROVISIONAL_MAX_ATTEMPTS;

type ChildEntry = { key: string; text: string };

function truncateChars(text: string, max: number): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max).trimEnd()}…` : t;
}

/** First sentence (or first ~200 chars) of a child summary, whitespace-flattened. */
function digestLine(text: string): string {
  const flat = text.trim().replace(/\s+/g, " ");
  const match = flat.match(/^.*?[.!?](?=\s|$)/);
  const line = match ? match[0] : flat;
  return line.length > DIGEST_CHILD_CHARS
    ? `${line.slice(0, DIGEST_CHILD_CHARS).trimEnd()}…`
    : line;
}

function buildBoundedDigest(entries: ChildEntry[], period: TimerPeriod, periodKey: string): string {
  const label = period === "week" ? `Week ${periodKey}` : periodKey;
  const header = `${label} ${DIGEST_NOTICE}`;
  const lines: string[] = [];
  let total = header.length + 2;
  for (let i = 0; i < entries.length; i++) {
    const line = `${entries[i].key}: ${digestLine(entries[i].text)}`;
    if (lines.length > 0 && total + line.length + 1 > DIGEST_MAX_CHARS) {
      lines.push(`…and ${entries.length - i} more`);
      break;
    }
    lines.push(line);
    total += line.length + 1;
  }
  return `${header}\n\n${lines.join("\n")}`;
}

function buildPeriodicDeterministicSummary(
  entries: ChildEntry[],
  period: TimerPeriod,
  periodKey: string,
): string {
  if (entries.length === 0) return "";
  switch (period) {
    case "hour":
      return `Activity during ${periodKey.slice(11)}:00: ${entries.map((e) => e.text).join(" ")}`;
    case "day":
      return `Activity on ${periodKey}:\n\n${entries.map((e) => e.text).join("\n\n")}`;
    case "week":
    case "month":
      return buildBoundedDigest(entries, period, periodKey);
  }
}

/**
 * Matches a deterministic week/month digest header ("Week <key> (notice)\n\n" or
 * "<key> (notice)\n\n") at the start of a child summary. Built from DIGEST_NOTICE so it can't
 * drift from the emitted header.
 */
const DIGEST_HEADER_PREFIX = new RegExp(
  `^(?:Week )?\\S+ ${DIGEST_NOTICE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n\\n`,
);

/**
 * Strip a leading deterministic period prefix ("Activity during HH:00: " / "Activity on
 * YYYY-MM-DD:\n\n") or week/month digest header so the system rollup doesn't double it when its
 * per-mind children were themselves deterministic. Anchored, so AI-generated children (no such
 * prefix) pass through untouched.
 */
function stripPeriodPrefix(text: string): string {
  return text
    .replace(/^Activity during \d{2}:00: /, "")
    .replace(/^Activity on \d{4}-\d{2}-\d{2}:\n\n/, "")
    .replace(DIGEST_HEADER_PREFIX, "");
}

/**
 * Deterministic fallback for the `_system` rollup. Unlike the per-mind builder, its children
 * are per-mind period summaries — so it keeps per-mind attribution (`[mind]` for hour/day,
 * `mind:` digest lines for week/month) and strips each child's own period prefix, applying
 * the period prefix exactly once (see #566).
 */
function buildSystemDeterministicSummary(
  entries: ChildEntry[],
  period: TimerPeriod,
  periodKey: string,
): string {
  if (entries.length === 0) return "";
  const stripped = entries.map((e) => ({ key: e.key, text: stripPeriodPrefix(e.text) }));
  switch (period) {
    case "hour":
      return `Activity during ${periodKey.slice(11)}:00: ${stripped.map((e) => `[${e.key}] ${e.text}`).join(" ")}`;
    case "day":
      return `Activity on ${periodKey}:\n\n${stripped.map((e) => `[${e.key}] ${e.text}`).join("\n\n")}`;
    case "week":
    case "month":
      // The digest already attributes per mind (`key: …` lines); stripping keeps a
      // deterministic daily child's own "Activity on …" prefix out of its digest line.
      return buildBoundedDigest(stripped, period, periodKey);
  }
}

function parseMeta(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * Whether an existing deterministic week/month row should be retried. True while it's a
 * provisional (deterministic) week/month summary that hasn't exhausted its attempt budget or
 * aged out of the retry window. Rows written before this feature (no `attempts`/
 * `first_attempt_at`) are treated as fresh, so upgrades heal them.
 */
function shouldRetry(period: TimerPeriod, meta: Record<string, unknown>): boolean {
  // The mind's own account of a period is never regenerated over.
  if (meta.author === "mind") return false;
  // Written from a child's placeholder text that has since been healed.
  if (meta.rebuild === true) return true;
  if (meta.deterministic !== true) return false;
  // Deferred while over the spend cap: due whenever the cap allows, with no window or budget.
  if (meta.deferred === true) return true;
  // An hour or day is retried only after a real failure (a 429, an outage) — tracked rows. The
  // untracked deterministic hours of a basic-mode install are its record, not a backlog to bill
  // the moment a model is configured.
  if ((period === "hour" || period === "day") && typeof meta.attempts !== "number") return false;
  const attempts = typeof meta.attempts === "number" ? meta.attempts : 0;
  if (attempts >= PROVISIONAL_MAX_ATTEMPTS) return false;
  const first = typeof meta.first_attempt_at === "string" ? Date.parse(meta.first_attempt_at) : NaN;
  if (!Number.isNaN(first) && Date.now() - first > PROVISIONAL_WINDOW_MS) return false;
  // Space attempts across the window so the tick cadence can't burn the whole budget in minutes.
  // A row with no `last_attempt_at` (a pre-feature blob, or one never retried) is eligible
  // immediately — so upgrades heal on the next tick and only repeated *failures* get backed off.
  const last = typeof meta.last_attempt_at === "string" ? Date.parse(meta.last_attempt_at) : NaN;
  if (!Number.isNaN(last) && Date.now() - last < PROVISIONAL_RETRY_BACKOFF_MS) return false;
  return true;
}

/** Whether a regenerated row would be written back exactly as it already stands. */
function unchanged(
  existing: { content: string; metadata: string | null },
  content: string,
  metadata: Record<string, unknown>,
): boolean {
  return existing.content === content && existing.metadata === JSON.stringify(metadata);
}

/** Fold retry-budget bookkeeping into a provisional (deterministic) week/month row's metadata. */
function trackProvisionalAttempt(
  metadata: Record<string, unknown>,
  prev: Record<string, unknown> | null,
): void {
  const prevAttempts = prev && typeof prev.attempts === "number" ? prev.attempts : 0;
  metadata.attempts = prevAttempts + 1;
  metadata.first_attempt_at =
    prev && typeof prev.first_attempt_at === "string"
      ? prev.first_attempt_at
      : new Date().toISOString();
  metadata.last_attempt_at = new Date().toISOString();
}

function localHHMM(ts: string): string {
  const d = parseDbTimestamp(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

const DB_TIMESTAMP_GLOB =
  "[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]";

/** A turn summary's recorded `from_time`/`to_time`, when it is a well-formed DB timestamp. */
function turnMetaTime(field: "from_time" | "to_time") {
  const path = `$.${field}`;
  return sql`CASE WHEN json_valid(${summaries.metadata}) AND json_extract(${summaries.metadata}, ${path}) GLOB ${DB_TIMESTAMP_GLOB} THEN json_extract(${summaries.metadata}, ${path}) END`;
}

/**
 * When a turn ended, and when it began, from the times its summary recorded — falling back to the
 * summary row's `created_at` when it recorded none (a mind-authored one, say). These label and
 * order an hour's turns; which hour a turn belongs to stays its `created_at`, as every rollup
 * path reads it, so no turn is ever left out. A turn recorded just after an hour turned can
 * therefore show a span that began, or even ended, before its hour's bounds (#1145).
 */
const turnEndedAt = sql<string>`COALESCE(${turnMetaTime("to_time")}, ${summaries.created_at})`;
const turnStartedAt = sql<string>`COALESCE(${turnMetaTime("from_time")}, ${turnEndedAt})`;

/**
 * A short temporal label identifying a child within its parent period, prefixed to each child
 * in the AI rollup input so the model can order events in time without guessing. Turn keys are
 * UUIDs, so hour rollups label their turn-children by wall-clock time (server-local): the span
 * the turn actually took (HH:MM–HH:MM), or HH:MM when it began and ended in the same minute or
 * recorded no span — so a ten-minute conversation reads as ten minutes (#1145). Day rollups
 * label hour-children HH:00; week/month rollups label day-children by date.
 */
function childLabel(period: TimerPeriod, key: string, startedAt = "", endedAt = ""): string {
  switch (period) {
    case "hour": {
      const from = localHHMM(startedAt);
      const to = localHHMM(endedAt);
      return from === to ? to : `${from}–${to}`;
    }
    case "day":
      // hour key = "YYYY-MM-DDTHH"
      return `${key.slice(11)}:00`;
    case "week":
    case "month":
      // day key = "YYYY-MM-DD"
      return key;
  }
}

async function gatherChildSummaries(
  mind: string,
  period: TimerPeriod,
  periodKey: string,
): Promise<{ texts: string[]; sourceIds: number[]; keys: string[]; labels: string[] }> {
  const db = await getDb();
  const childPeriod = getChildPeriod(period);

  if (period === "hour") {
    // Hour reads turn summaries; turn period_keys aren't date-based,
    // so we filter by created_at time range instead
    const { start, end } = getTimeRange(periodKey, "hour");
    const rows = await db
      .select({
        id: summaries.id,
        content: summaries.content,
        key: summaries.period_key,
        started_at: turnStartedAt,
        ended_at: turnEndedAt,
      })
      .from(summaries)
      .where(
        and(
          eq(summaries.mind, mind),
          eq(summaries.period, childPeriod),
          gte(summaries.created_at, start),
          lt(summaries.created_at, end),
        ),
      )
      .orderBy(turnStartedAt, summaries.id);
    return {
      texts: rows.map((r) => r.content),
      sourceIds: rows.map((r) => r.id),
      keys: rows.map((r) => r.key),
      labels: rows.map((r) => childLabel(period, r.key, r.started_at, r.ended_at)),
    };
  }

  if (period === "day") {
    // Day reads hourly summaries whose period_key starts with the day
    const rows = await db
      .select({ id: summaries.id, content: summaries.content, key: summaries.period_key })
      .from(summaries)
      .where(
        and(
          eq(summaries.mind, mind),
          eq(summaries.period, childPeriod),
          like(summaries.period_key, `${periodKey}%`),
        ),
      )
      .orderBy(summaries.period_key);
    return {
      texts: rows.map((r) => r.content),
      sourceIds: rows.map((r) => r.id),
      keys: rows.map((r) => r.key),
      labels: rows.map((r) => childLabel(period, r.key, "")),
    };
  }

  // Week and month: read daily summaries within date range
  const { start, end } = getTimeRange(periodKey, period);
  const startKey = start.slice(0, 10);
  const endKey = end.slice(0, 10);
  const rows = await db
    .select({ id: summaries.id, content: summaries.content, key: summaries.period_key })
    .from(summaries)
    .where(
      and(
        eq(summaries.mind, mind),
        eq(summaries.period, childPeriod),
        gte(summaries.period_key, startKey),
        sql`${summaries.period_key} <= ${endKey}`,
      ),
    )
    .orderBy(summaries.period_key);
  return {
    texts: rows.map((r) => r.content),
    sourceIds: rows.map((r) => r.id),
    keys: rows.map((r) => r.key),
    labels: rows.map((r) => childLabel(period, r.key, "")),
  };
}

/**
 * A per-mind rollup: the mind's own first-person memory of the period, written by its own model
 * (see consolidation.ts) from the period's child summaries, its own outbound words, and its
 * journal and dreams. `complete` defaults to that; tests inject their own.
 */
export function summarizePeriod(
  mind: string,
  period: TimerPeriod,
  periodKey: string,
  complete: Complete = (system, user) => completeAsMind(mind, system, user),
): Promise<boolean> {
  // One writer per period: a second caller (the tick's catch-up and the reconcile sweep can reach
  // the same period) joins the call in flight instead of paying for it twice.
  const key = `${mind}|${period}|${periodKey}`;
  const running = inFlight.get(key);
  if (running) return running;
  const p = summarizePeriodOnce(mind, period, periodKey, complete).finally(() =>
    inFlight.delete(key),
  );
  inFlight.set(key, p);
  return p;
}

const inFlight = new Map<string, Promise<boolean>>();

async function summarizePeriodOnce(
  mind: string,
  period: TimerPeriod,
  periodKey: string,
  complete: Complete,
): Promise<boolean> {
  // A period still in progress has no memory yet — writing one now would freeze a partial
  // account that the rollover then never replaces.
  if (parseUtcDateTime(getUtcTimeRange(periodKey, period).end).getTime() > Date.now()) {
    return false;
  }
  const db = await getDb();
  const existing = await db
    .select({ id: summaries.id, content: summaries.content, metadata: summaries.metadata })
    .from(summaries)
    .where(
      and(
        eq(summaries.mind, mind),
        eq(summaries.period, period),
        eq(summaries.period_key, periodKey),
      ),
    )
    .get();
  const existingMeta = existing ? parseMeta(existing.metadata) : null;
  // A finished summary is skipped, but a provisional (deterministic) week/month is retried.
  if (existing && !shouldRetry(period, existingMeta as Record<string, unknown>)) return false;

  const sources = await gatherChildSummaries(mind, period, periodKey);
  if (sources.texts.length === 0) return false;

  const ownWords = await gatherOwnWords(mind, period, periodKey);
  const writings = await gatherWritings(mind, period, periodKey);

  // If there's only one child summary and nothing of the mind's own words to add, promote it
  // directly instead of generating a redundant wrapper — e.g. a day with one active hour: that
  // hour's memory *is* the day's. With its own words in play, a single turn still gets written
  // in the mind's voice. (Only for fresh summaries; a provisional retry takes the AI path.)
  if (!existing && sources.texts.length === 1 && !ownWords && !writings) {
    try {
      await db
        .insert(summaries)
        .values({
          mind,
          period,
          period_key: periodKey,
          content: sources.texts[0],
          metadata: JSON.stringify({
            author: "consolidation",
            deterministic: false,
            promoted: true,
            source_count: 1,
            source_ids: sources.sourceIds,
          }),
        })
        .onConflictDoNothing();
    } catch (err) {
      sLog.error(
        `failed to persist promoted ${period} summary for ${mind} (${periodKey})`,
        log.errorData(err),
      );
      return false;
    }
    sLog.info(`promoted single-child ${period} summary for ${mind} (${periodKey})`);
    return true;
  }

  const entries: ChildEntry[] = sources.texts.map((text, i) => ({ key: sources.keys[i], text }));
  const promptKey = `meta_summary_${period}` as const;
  const instruction = await getPrompt(promptKey, { scope_instruction: getScopeInstruction(mind) });
  // The mind's SOUL.md leads the system prompt, so the memory is written from inside who the
  // mind is rather than by a narrator describing it.
  const soul = (await readMindSoul(mind)).trim();
  const systemPrompt = soul ? `${soul}\n\n---\n\n${instruction}` : instruction;
  // Prefix each child with its temporal label so the model can order events in time. The label
  // convention is documented in the meta_summary prompts, which also tell the model not to echo
  // the brackets.
  const record = boundEntries(
    sources.texts.map((text, i) => `[${sources.labels[i]}] ${text}`),
    RECORD_MAX_CHARS,
    "\n\n---\n\n",
  );
  const body = [record, ownWords, writings].filter(Boolean).join("\n\n===\n\n");
  const userMessage = `${periodBounds(period, periodKey)}\n\n${body}`;

  let content: string;
  let deterministic: boolean;

  const metadata: Record<string, unknown> = {
    author: "consolidation",
    source_count: sources.texts.length,
    source_ids: sources.sourceIds,
  };

  const outcome = await complete(systemPrompt, userMessage);
  if (outcome.status === "ok") {
    content = outcome.text;
    deterministic = false;
    if (outcome.model) metadata.model = outcome.model;
    if (outcome.costUsd !== undefined) metadata.cost_usd = outcome.costUsd;
  } else {
    content = buildPeriodicDeterministicSummary(entries, period, periodKey);
    deterministic = true;
    // Only a *failed* call spends the retry budget. When the mind's model can't be used here there
    // was nothing to fail, and the budget is sized for outages (5 attempts across 7 days): counting
    // a steady state against it would exhaust it inside the window and scar the row permanently,
    // so enabling the model later could never heal it (#381). An untracked row stays retry-eligible.
    if (outcome.status === "failed") trackProvisionalAttempt(metadata, existingMeta);
    // Over the spend cap: the placeholder stands (so the period isn't missing — `_system` still
    // sees the mind) and the repair sweep writes the real memory once the cap resets, however
    // long that takes. No attempt is spent; nothing was tried.
    if (outcome.status === "deferred") metadata.deferred = true;
  }
  metadata.deterministic = deterministic;
  // A retry that came out the same placeholder as before has nothing to write.
  if (existing && unchanged(existing, content, metadata)) return false;

  try {
    if (existing) {
      await db
        .update(summaries)
        .set({ content, metadata: JSON.stringify(metadata) })
        .where(eq(summaries.id, existing.id));
    } else {
      await db
        .insert(summaries)
        .values({
          mind,
          period,
          period_key: periodKey,
          content,
          metadata: JSON.stringify(metadata),
        })
        .onConflictDoNothing();
    }
  } catch (err) {
    sLog.error(
      `failed to persist ${period} summary for ${mind} (${periodKey})`,
      log.errorData(err),
    );
    return false;
  }

  // A healed memory has to reach the rollups that were written from its placeholder text.
  if (existing && !deterministic && existingMeta?.deterministic === true) {
    await markParentsForRebuild(mind, period, periodKey, existing.id);
  }

  sLog.info(
    `generated ${period} summary for ${mind} (${periodKey})${deterministic ? " [deterministic]" : ""}`,
  );
  return true;
}

/**
 * Flag the rollups above a just-healed period for rebuilding: the day above an hour, the week
 * and month above a day — each only if it was built from the healed row (its `source_ids`) and
 * isn't the mind's own account. The repair sweep rebuilds flagged rows (see shouldRetry).
 */
async function markParentsForRebuild(
  mind: string,
  period: TimerPeriod,
  periodKey: string,
  childId: number,
): Promise<void> {
  const parents: { period: TimerPeriod; key: string }[] =
    period === "hour"
      ? [{ period: "day", key: periodKey.slice(0, 10) }]
      : period === "day"
        ? [
            { period: "week", key: getPeriodKey(new Date(`${periodKey}T00:00:00`), "week") },
            { period: "month", key: periodKey.slice(0, 7) },
          ]
        : [];
  const db = await getDb();
  for (const parent of parents) {
    try {
      const row = await db
        .select({ id: summaries.id, metadata: summaries.metadata })
        .from(summaries)
        .where(
          and(
            eq(summaries.mind, mind),
            eq(summaries.period, parent.period),
            eq(summaries.period_key, parent.key),
          ),
        )
        .get();
      if (!row) continue;
      const meta = parseMeta(row.metadata);
      const sources = Array.isArray(meta.source_ids) ? meta.source_ids : [];
      if (meta.author === "mind" || !sources.includes(childId)) continue;
      await db
        .update(summaries)
        .set({ metadata: JSON.stringify({ ...meta, rebuild: true }) })
        .where(eq(summaries.id, row.id));
    } catch (err) {
      sLog.error(
        `failed to flag ${parent.period} ${parent.key} of ${mind} for rebuild`,
        log.errorData(err),
      );
    }
  }
}

// ── System-level summaries ──

export async function summarizeSystem(
  period: TimerPeriod,
  periodKey: string,
  complete: Complete = (system, user) => completeAsMind(getSpiritName(), system, user),
): Promise<boolean> {
  const db = await getDb();
  const existing = await db
    .select({ id: summaries.id, content: summaries.content, metadata: summaries.metadata })
    .from(summaries)
    .where(
      and(
        eq(summaries.mind, SYSTEM_MIND),
        eq(summaries.period, period),
        eq(summaries.period_key, periodKey),
      ),
    )
    .get();
  const existingMeta = existing ? parseMeta(existing.metadata) : null;
  if (existing && !shouldRetry(period, existingMeta as Record<string, unknown>)) return false;

  const rows = await db
    .select({ mind: summaries.mind, content: summaries.content })
    .from(summaries)
    .where(and(eq(summaries.period, period), eq(summaries.period_key, periodKey), isMindRow()))
    .orderBy(summaries.mind);

  if (rows.length === 0) return false;

  const minds = [...new Set(rows.map((r) => r.mind))];
  // Cap each child so one pathological per-mind summary can't blow up the rollup's AI input
  // (or its deterministic fallback).
  const entries: ChildEntry[] = rows.map((r) => ({
    key: r.mind,
    text: truncateChars(r.content, ROLLUP_CHILD_CHARS),
  }));
  const texts = entries.map((e) => `[${e.key}] ${e.text}`);

  const promptKey = `meta_summary_${period}` as const;
  const scopeInstruction = getScopeInstruction(SYSTEM_MIND);
  const systemPrompt = await getPrompt(promptKey, { scope_instruction: scopeInstruction });
  const userMessage = texts.join("\n\n---\n\n");

  let content: string;
  let deterministic: boolean;

  const metadata: Record<string, unknown> = { minds, source_count: rows.length };

  const outcome = await complete(systemPrompt, userMessage);
  if (outcome.status === "ok") {
    content = outcome.text;
    deterministic = false;
    if (outcome.model) metadata.model = outcome.model;
    if (outcome.costUsd !== undefined) metadata.cost_usd = outcome.costUsd;
  } else {
    content = buildSystemDeterministicSummary(entries, period, periodKey);
    deterministic = true;
    // Only a *failed* call spends the retry budget. When the spirit's model can't be used here
    // there was nothing to fail, and the budget is sized for outages (5 attempts across 7 days): counting a
    // steady state against it would exhaust it inside the window and scar the row permanently, so
    // configuring a model later could never heal it (#381). An untracked row stays retry-eligible.
    if ((period === "week" || period === "month") && outcome.status === "failed") {
      trackProvisionalAttempt(metadata, existingMeta);
    }
    // Over the spirit's or the install's cap: the placeholder stands and the repair sweep writes
    // the real rollup once the cap resets — the same rule as a mind's own deferred periods.
    if (outcome.status === "deferred") metadata.deferred = true;
  }
  metadata.deterministic = deterministic;
  if (existing && unchanged(existing, content, metadata)) return false;

  try {
    if (existing) {
      await db
        .update(summaries)
        .set({ content, metadata: JSON.stringify(metadata) })
        .where(eq(summaries.id, existing.id));
    } else {
      await db
        .insert(summaries)
        .values({
          mind: SYSTEM_MIND,
          period,
          period_key: periodKey,
          content,
          metadata: JSON.stringify(metadata),
        })
        .onConflictDoNothing();
    }
  } catch (err) {
    sLog.error(`failed to persist system ${period} summary (${periodKey})`, log.errorData(err));
    return false;
  }
  return true;
}

/**
 * Retry provisional (deterministic) summaries that the tick guards would otherwise skip: every
 * week/month, and an hour/day whose AI call failed. Per-mind summaries are healed before `_system` so the rollup sees the improved children.
 *
 * `ready` says, before anything is gathered, whether an owner's model can be used now; it
 * defaults to {@link writerReadiness}, or to "yes" when a test injects its own `complete`.
 */
export async function repairProvisionalSummaries(
  complete?: Complete,
  ready: (owner: string) => Promise<"ok" | "unconfigured" | "deferred"> = complete
    ? async () => "ok"
    : (owner) => writerReadiness(owner),
): Promise<void> {
  const db = await getDb();
  const rows = await db
    .select({
      mind: summaries.mind,
      period: summaries.period,
      period_key: summaries.period_key,
      metadata: summaries.metadata,
    })
    .from(summaries)
    .where(
      and(
        inArray(summaries.period, ["hour", "day", "week", "month"]),
        sql`${summaries.mind} != ${DIGEST_MIND}`,
        or(
          like(summaries.metadata, '%"deterministic":true%'),
          like(summaries.metadata, '%"rebuild":true%'),
        ),
      ),
    );
  const due = rows.filter((r) => shouldRetry(r.period as TimerPeriod, parseMeta(r.metadata)));
  // Finer periods first, and per-mind before `_system`, so each rollup sees healed children.
  const rank: Record<string, number> = { hour: 0, day: 1, week: 2, month: 3 };
  due.sort(
    (a, b) =>
      (a.mind === SYSTEM_MIND ? 1 : 0) - (b.mind === SYSTEM_MIND ? 1 : 0) ||
      rank[a.period] - rank[b.period],
  );
  // An owner whose model can't be used here (or who is over the spend cap) answers the same for
  // every row. This runs every tick, and on a slow disk re-reading and re-writing placeholders
  // that can't change is the cost (#1433): so the sweep asks first and leaves its rows alone,
  // and an owner that turns out stalled mid-sweep has the rest of its rows left alone too. Rows
  // stay retry-eligible (no attempt is spent), so the first sweep after the model becomes usable
  // picks them all up.
  const stalled = new Set<string>();
  const asked = new Set<string>();
  const noting =
    (owner: string, write: Complete): Complete =>
    async (system, user) => {
      const out = await write(system, user);
      if (out.status === "unconfigured" || out.status === "deferred") stalled.add(owner);
      return out;
    };
  for (const r of due) {
    const owner = r.mind === SYSTEM_MIND ? getSpiritName() : r.mind;
    if (!asked.has(owner)) {
      asked.add(owner);
      // A probe that throws decides nothing: the row's own attempt will say.
      if ((await ready(owner).catch(() => "ok")) !== "ok") stalled.add(owner);
    }
    if (stalled.has(owner)) continue;
    try {
      if (r.mind === SYSTEM_MIND) {
        await summarizeSystem(
          r.period as TimerPeriod,
          r.period_key,
          noting(owner, complete ?? ((s, u) => completeAsMind(owner, s, u))),
        );
      } else {
        await summarizePeriod(
          r.mind,
          r.period as TimerPeriod,
          r.period_key,
          noting(owner, complete ?? ((s, u) => completeAsMind(owner, s, u))),
        );
      }
    } catch (err) {
      sLog.error(
        `failed to repair provisional ${r.period} summary for ${r.mind} (${r.period_key})`,
        log.errorData(err),
      );
    }
  }
}

// ── Tick logic ──

async function mindsWithTurnSummaries(start: string, end: string): Promise<string[]> {
  const db = await getDb();
  const rows = await db
    .select({ mind: summaries.mind })
    .from(summaries)
    .where(
      and(
        eq(summaries.period, "turn"),
        gte(summaries.created_at, start),
        lt(summaries.created_at, end),
        isMindRow(),
      ),
    )
    .groupBy(summaries.mind);
  return rows.map((r) => r.mind);
}

async function mindsWithSummaries(period: TimerPeriod, keyPattern: string): Promise<string[]> {
  const db = await getDb();
  const rows = await db
    .select({ mind: summaries.mind })
    .from(summaries)
    .where(and(eq(summaries.period, period), like(summaries.period_key, keyPattern), isMindRow()))
    .groupBy(summaries.mind);
  return rows.map((r) => r.mind);
}

async function mindsWithDailySummariesInRange(startKey: string, endKey: string): Promise<string[]> {
  const db = await getDb();
  const rows = await db
    .select({ mind: summaries.mind })
    .from(summaries)
    .where(
      and(
        eq(summaries.period, "day"),
        gte(summaries.period_key, startKey),
        sql`${summaries.period_key} <= ${endKey}`,
        isMindRow(),
      ),
    )
    .groupBy(summaries.mind);
  return rows.map((r) => r.mind);
}

async function processHour(periodKey: string): Promise<void> {
  const { start, end } = getTimeRange(periodKey, "hour");
  const minds = await mindsWithTurnSummaries(start, end);
  for (const mind of minds) {
    try {
      await summarizePeriod(mind, "hour", periodKey);
    } catch (err) {
      sLog.error(`failed to summarize hour for ${mind} (${periodKey})`, log.errorData(err));
    }
  }
  if (minds.length > 0) {
    await summarizeSystem("hour", periodKey);
  }
}

async function processDay(periodKey: string): Promise<void> {
  const minds = await mindsWithSummaries("hour", `${periodKey}%`);
  for (const mind of minds) {
    try {
      await summarizePeriod(mind, "day", periodKey);
    } catch (err) {
      sLog.error(`failed to summarize day for ${mind} (${periodKey})`, log.errorData(err));
    }
  }
  if (minds.length > 0) {
    await summarizeSystem("day", periodKey);
  }
}

async function processWeek(periodKey: string): Promise<void> {
  const { start, end } = getTimeRange(periodKey, "week");
  const startKey = start.slice(0, 10);
  const endKey = end.slice(0, 10);
  const minds = await mindsWithDailySummariesInRange(startKey, endKey);
  for (const mind of minds) {
    try {
      await summarizePeriod(mind, "week", periodKey);
    } catch (err) {
      sLog.error(`failed to summarize week for ${mind} (${periodKey})`, log.errorData(err));
    }
  }
  if (minds.length > 0) {
    await summarizeSystem("week", periodKey);
  }
}

async function processMonth(periodKey: string): Promise<void> {
  const minds = await mindsWithSummaries("day", `${periodKey}%`);
  for (const mind of minds) {
    try {
      await summarizePeriod(mind, "month", periodKey);
    } catch (err) {
      sLog.error(`failed to summarize month for ${mind} (${periodKey})`, log.errorData(err));
    }
  }
  if (minds.length > 0) {
    await summarizeSystem("month", periodKey);
  }
}

async function summaryExists(mind: string, period: Period, periodKey: string): Promise<boolean> {
  const db = await getDb();
  const row = await db
    .select({ id: summaries.id })
    .from(summaries)
    .where(
      and(
        eq(summaries.mind, mind),
        eq(summaries.period, period),
        eq(summaries.period_key, periodKey),
      ),
    )
    .get();
  return !!row;
}

/**
 * Undo what the summarizer did when it read the digest cache as a mind (#1433): delete the
 * rollups it wrote under the digest's name (the digest itself only writes `day` rows), and the
 * `_system` weeks and months made from nothing else; flag the rest that counted it for
 * rebuilding. `_system` days that took the digest in as a child are left as they are: rebuilding
 * them would be one model call per day of history, for text that repeats the day anyway.
 */
export async function dropDigestRollups(): Promise<void> {
  try {
    const db = await getDb();
    await db
      .delete(summaries)
      .where(and(eq(summaries.mind, DIGEST_MIND), sql`${summaries.period} != 'day'`));
    const tainted = await db
      .select({ id: summaries.id, metadata: summaries.metadata })
      .from(summaries)
      .where(
        and(
          eq(summaries.mind, SYSTEM_MIND),
          inArray(summaries.period, ["week", "month"]),
          like(summaries.metadata, `%"${DIGEST_MIND}"%`),
        ),
      );
    for (const row of tainted) {
      const meta = parseMeta(row.metadata);
      const minds = Array.isArray(meta.minds) ? meta.minds : [];
      if (!minds.includes(DIGEST_MIND) || meta.rebuild === true) continue;
      if (minds.length === 1) {
        await db.delete(summaries).where(eq(summaries.id, row.id));
      } else {
        await db
          .update(summaries)
          .set({ metadata: JSON.stringify({ ...meta, rebuild: true }) })
          .where(eq(summaries.id, row.id));
      }
    }
  } catch (err) {
    sLog.error("failed to clear the digest cache's stray rollups", log.errorData(err));
  }
}

async function backfill(): Promise<void> {
  const now = new Date();

  // Collect all candidate period keys
  const candidates: { period: TimerPeriod; key: string }[] = [];
  for (let i = 1; i <= 48; i++) {
    const d = new Date(now);
    d.setHours(d.getHours() - i);
    candidates.push({ period: "hour", key: getPeriodKey(d, "hour") });
  }
  for (let i = 1; i <= 7; i++) {
    const d = new Date(now);
    d.setDate(d.getDate() - i);
    candidates.push({ period: "day", key: getPeriodKey(d, "day") });
  }
  for (let i = 1; i <= 4; i++) {
    const d = new Date(now);
    d.setDate(d.getDate() - i * 7);
    candidates.push({ period: "week", key: getPeriodKey(d, "week") });
  }
  for (let i = 1; i <= 3; i++) {
    const d = new Date(now);
    d.setMonth(d.getMonth() - i);
    candidates.push({ period: "month", key: getPeriodKey(d, "month") });
  }

  // Batch check which summaries already exist
  const allKeys = candidates.map((c) => c.key);
  const db = await getDb();
  const existingRows = await db
    .select({ period: summaries.period, period_key: summaries.period_key })
    .from(summaries)
    .where(and(eq(summaries.mind, SYSTEM_MIND), inArray(summaries.period_key, allKeys)));
  const existingSet = new Set(existingRows.map((r) => `${r.period}:${r.period_key}`));

  const processFn: Record<TimerPeriod, (key: string) => Promise<void>> = {
    hour: processHour,
    day: processDay,
    week: processWeek,
    month: processMonth,
  };

  for (const { period, key } of candidates) {
    if (existingSet.has(`${period}:${key}`)) continue;
    try {
      await processFn[period](key);
    } catch (err) {
      sLog.error(`backfill failed for ${period} ${key}`, log.errorData(err));
    }
  }
}

// ── Gap reconciliation ──

/**
 * Regenerate any period summary that has child material but no summary row of its own.
 * `needed` maps periodKey → the minds that have child summaries for that key. A key is
 * (re)processed when any mind is missing its summary OR the `_system` rollup is missing
 * (per-mind children exist ⇒ a system rollup should too; `process` calls `summarizeSystem`).
 * `process` re-derives minds and is idempotent (summaryExists + the unique
 * (mind, period, period_key) index), so this is safe to run repeatedly.
 */
async function healMissing(
  period: TimerPeriod,
  needed: Map<string, Set<string>>,
  process: (key: string) => Promise<void>,
): Promise<void> {
  if (needed.size === 0) return;
  const db = await getDb();
  const keys = [...needed.keys()];
  const existing = await db
    .select({ mind: summaries.mind, period_key: summaries.period_key })
    .from(summaries)
    .where(and(eq(summaries.period, period), inArray(summaries.period_key, keys)));
  const have = new Set(existing.map((r) => `${r.mind}|${r.period_key}`));

  for (const [key, minds] of needed) {
    // A missing system rollup is itself a gap even when every per-mind summary exists.
    let gap = !have.has(`${SYSTEM_MIND}|${key}`);
    if (!gap) {
      for (const mind of minds) {
        if (!have.has(`${mind}|${key}`)) {
          gap = true;
          break;
        }
      }
    }
    if (!gap) continue;
    try {
      await process(key);
    } catch (err) {
      sLog.error(`reconcile ${period} ${key} failed`, log.errorData(err));
    }
  }
}

function addNeeded(map: Map<string, Set<string>>, key: string, mind: string): void {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(mind);
}

/**
 * Heal historical gaps left by summarizer errors or daemon downtime: any period with child
 * summaries but no summary of its own gets regenerated. Runs every tick, bounded to a recent
 * lookback so silent gaps self-heal within a tick rather than staying invisible forever.
 * The current in-progress period (hour/day/week/month) is skipped — those are summarized on
 * rollover by the normal tick. Exported for testing.
 */
export async function reconcileMissingSummaries(lookbackDays = 7): Promise<void> {
  const db = await getDb();
  const now = new Date();
  const windowStart = new Date(now);
  windowStart.setDate(windowStart.getDate() - lookbackDays);

  const currentHourKey = getPeriodKey(now, "hour");
  const currentDayKey = getPeriodKey(now, "day");
  const currentWeekKey = getPeriodKey(now, "week");
  const currentMonthKey = getPeriodKey(now, "month");
  const cutoffDayKey = getPeriodKey(windowStart, "day");

  // ── Hours: turn summaries whose local hour lacks an hour summary ──
  const turnRows = await db
    .select({ mind: summaries.mind, created_at: summaries.created_at })
    .from(summaries)
    .where(
      and(
        eq(summaries.period, "turn"),
        gte(summaries.created_at, utcDateTimeStr(windowStart)),
        isMindRow(),
      ),
    );
  const neededHours = new Map<string, Set<string>>();
  for (const r of turnRows) {
    const key = getPeriodKey(parseUtcDateTime(r.created_at), "hour");
    if (key === currentHourKey) continue;
    addNeeded(neededHours, key, r.mind);
  }
  await healMissing("hour", neededHours, processHour);

  // ── Days: hour summaries whose day lacks a day summary ──
  const hourRows = await db
    .select({ mind: summaries.mind, period_key: summaries.period_key })
    .from(summaries)
    .where(and(eq(summaries.period, "hour"), gte(summaries.period_key, cutoffDayKey), isMindRow()));
  const neededDays = new Map<string, Set<string>>();
  for (const r of hourRows) {
    const key = r.period_key.slice(0, 10);
    if (key === currentDayKey) continue;
    addNeeded(neededDays, key, r.mind);
  }
  await healMissing("day", neededDays, processDay);

  // ── Weeks & months: day summaries whose week/month lacks a summary ──
  // Re-query day summaries so freshly-healed days are considered.
  const dayRows = await db
    .select({ mind: summaries.mind, period_key: summaries.period_key })
    .from(summaries)
    .where(and(eq(summaries.period, "day"), gte(summaries.period_key, cutoffDayKey), isMindRow()));
  const neededWeeks = new Map<string, Set<string>>();
  const neededMonths = new Map<string, Set<string>>();
  for (const r of dayRows) {
    const d = new Date(`${r.period_key}T00:00:00`);
    const weekKey = getPeriodKey(d, "week");
    if (weekKey !== currentWeekKey) addNeeded(neededWeeks, weekKey, r.mind);
    const monthKey = r.period_key.slice(0, 7);
    if (monthKey !== currentMonthKey) addNeeded(neededMonths, monthKey, r.mind);
  }
  await healMissing("week", neededWeeks, processWeek);
  await healMissing("month", neededMonths, processMonth);
}

// ── Summarizer class ──

export class Summarizer {
  private interval: ReturnType<typeof setInterval> | null = null;
  private lastHourKey: string | null = null;
  private hasBackfilled = false;

  start(): void {
    this.interval = setInterval(() => this.tick(), 5 * 60_000);
    this.tick();
  }

  stop(): void {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }

  /** When the running tick started; null when none is running. */
  private tickStartedAt: number | null = null;

  async tick(): Promise<void> {
    // Consolidation calls run one at a time; a catch-up after downtime can outlast the 5-minute
    // interval, and an overlapping tick would start the same backlog again in parallel. Every
    // completion has a deadline, but should a tick wedge anyway, a stale one stops blocking —
    // one stuck await must not end summarization (and wedged-turn repair) until a restart.
    const now = Date.now();
    if (this.tickStartedAt !== null) {
      if (now - this.tickStartedAt < TICK_STALE_MS) return;
      sLog.warn(
        `previous tick has run ${Math.round((now - this.tickStartedAt) / 60_000)} min; starting anew`,
      );
    }
    const startedAt = now;
    this.tickStartedAt = startedAt;
    try {
      if (!this.hasBackfilled) {
        await dropDigestRollups();
        await backfill();
        this.hasBackfilled = true;
      }

      await reconcileWedgedTurns(WEDGED_TURN_IDLE_MS);
      await reconcileMissingSummaries();

      const now = new Date();
      const currentHourKey = getPeriodKey(now, "hour");

      if (this.lastHourKey && this.lastHourKey !== currentHourKey) {
        await processHour(this.lastHourKey);
      }
      this.lastHourKey = currentHourKey;

      const yesterday = new Date(now);
      yesterday.setDate(yesterday.getDate() - 1);
      const yesterdayKey = getPeriodKey(yesterday, "day");
      if (!(await summaryExists(SYSTEM_MIND, "day", yesterdayKey))) {
        await processDay(yesterdayKey);
      }

      const currentWeekKey = getPeriodKey(now, "week");
      const prevWeekKey = getPreviousPeriodKey(currentWeekKey, "week");
      if (!(await summaryExists(SYSTEM_MIND, "week", prevWeekKey))) {
        await processWeek(prevWeekKey);
      }

      const currentMonthKey = getPeriodKey(now, "month");
      const prevMonthKey = getPreviousPeriodKey(currentMonthKey, "month");
      if (!(await summaryExists(SYSTEM_MIND, "month", prevMonthKey))) {
        await processMonth(prevMonthKey);
      }

      // Re-attempt provisional (deterministic) summaries the guards above skip.
      await repairProvisionalSummaries();
    } catch (err) {
      sLog.error("tick failed", log.errorData(err));
    } finally {
      // A stale tick finishing late must not clear the guard of the tick that replaced it.
      if (this.tickStartedAt === startedAt) this.tickStartedAt = null;
    }
  }
}

/**
 * Complete + summarize turns wedged in `active` despite already finishing, and forget the
 * deliveries their sessions still hold outstanding, which no `done` will now cover; and
 * settle turns whose `usage` never came. Run on the summarizer tick; exported for direct
 * testing.
 */
export async function reconcileWedgedTurns(idleMs: number): Promise<void> {
  await settleUnsummarizedTurns(idleMs);
  const { sweepWedgedTurns, summarizeOrphanedTurns } = await import("./turn-tracker.js");
  const { isProcessLive } = await import("./mind-manager.js");
  const wedged = await sweepWedgedTurns(idleMs, isProcessLive);
  if (wedged.length === 0) return;

  summarizeOrphanedTurns(wedged);

  // Forget the stale deliveries so each session stops reading busy. If the delivery
  // manager isn't up (startup ordering) there is no in-memory state to forget, so skipping
  // is correct. forgetOutstanding itself no-ops if a fresh delivery raced in.
  const { tryGetDeliveryManager } = await import("../delivery/delivery-manager.js");
  const dm = tryGetDeliveryManager();
  if (!dm) return;
  for (const t of wedged) {
    if (t.session && !t.stopped) dm.forgetOutstanding(t.mind, t.session, idleMs);
  }
}

let instance: Summarizer | null = null;

export function initSummarizer(): Summarizer {
  if (instance) throw new Error("Summarizer already initialized");
  instance = new Summarizer();
  return instance;
}
