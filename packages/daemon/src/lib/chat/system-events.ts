import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { getSpiritName } from "../config/setup.js";
import { releaseTurnSlot, takeTurnSlot } from "../daemon/turn-slots.js";
import {
  getActiveTurnId,
  isConnectionRefused,
  linkRowsToTurn,
  openDeliveredTurn,
  unlinkRefused,
} from "../daemon/turn-tracker.js";
import { getDb } from "../db.js";
import { getRoutingConfig, resolveEventRoute } from "../delivery/delivery-router.js";
import { sinceNoteFor } from "../delivery/since-last-here.js";
import { publish as publishActivity } from "../events/activity-events.js";
import { publish as publishMindEvent } from "../events/mind-events.js";
import { findMind, getBaseName } from "../mind/registry.js";
import { mindHistory, systemEvents, turns } from "../schema.js";
import log from "../util/logger.js";
import { newEphemeralSession } from "../util/session-name.js";
import { parseDbTimestamp } from "../util/time.js";

const elog = log.child("system-events");

/**
 * Sentinel thread for events not tied to a specific thread (e.g. extension
 * notices). Drained into whichever thread next runs a clean turn.
 */
export const MIND_LEVEL_THREAD = "";

export type EventDelivery = "immediate" | "next-turn";
export type WhileSleeping = "skip" | "queue" | "trigger-wake";

export type SystemEvent = typeof systemEvents.$inferSelect;

export type DeliverEventInput = {
  type: string;
  body: string;
  meta?: Record<string, unknown>;
  /** Routing thread (default "main"). Next-turn notices may use MIND_LEVEL_THREAD. */
  thread?: string;
  /** "immediate" POSTs an envelope to the mind (triggers a turn); "next-turn" waits. */
  delivery?: EventDelivery;
  /** How to handle an immediate event for a sleeping mind. */
  whileSleeping?: WhileSleeping;
  /** Bypass the sleeping check and POST directly (used by the wake path + queue flush). */
  force?: boolean;
};

/** Max undrained next-turn events retained per (mind, thread) — bounds growth. */
const MAX_NEXT_TURN_EVENTS = 100;

/** Pending immediate events older than this are expired at flush, not replayed stale. */
const FLUSH_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Retention for resolved events (delivered_at set): 30 days. This is the mind-wide,
 * unbounded-lifetime backstop — the per-(mind,thread) cap above and flush-time expiry
 * only bound *pending* rows, so a long-lived mind's delivered notices/events would
 * otherwise accumulate forever (#607).
 */
const EVENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Parse an event row's meta JSON, tolerating corrupt rows: a single bad row must
 * degrade to `{}` (with an error log) rather than throwing into a flush loop or an
 * API handler and wedging everything behind it.
 */
export function parseMeta(
  meta: string | null | undefined,
  context?: string,
): Record<string, unknown> {
  if (!meta) return {};
  try {
    return JSON.parse(meta) as Record<string, unknown>;
  } catch (err) {
    elog.error(`corrupt event meta${context ? ` (${context})` : ""}: ${meta}`, log.errorData(err));
    return {};
  }
}

/**
 * A worded label for an event, shown to the mind in the `=== System event: <label> — <time> ===`
 * envelope and to hosts in the events UI and timeline. Never a raw id in isolation.
 */
export function eventLabel(type: string, meta: Record<string, unknown> | null | undefined): string {
  const m = meta ?? {};
  const s = (k: string): string | undefined =>
    typeof m[k] === "string" ? (m[k] as string) : undefined;
  switch (type) {
    case "schedule":
      return s("scheduleId") ? `Schedule: ${s("scheduleId")}` : "Schedule";
    case "sleep":
      return "Time to rest";
    case "wake":
      return "Woke from sleep";
    case "lifecycle":
      switch (s("subtype")) {
        case "merge":
          return "Variant merged in";
        case "split":
          return "Split into a variant";
        case "variant-created":
          return "Variant split off";
        case "sprout":
          return "Sprouted";
        case "upgrade":
          return "Framework upgraded";
        case "restart":
          return "Server restarted";
        case "farewell":
          return "Farewell before merge";
        case "sprout-welcome":
          return "A mind sprouted";
        default:
          return "Lifecycle";
      }
    case "orientation":
      return "Orientation";
    case "budget":
      return "Spend budget";
    case "version":
      return "New version available";
    case "channel":
      return "Channel invite";
    case "file-share":
      return "File offered";
    case "webhook":
      return s("source") ? `Webhook: ${s("source")}` : "Webhook";
    case "extension":
      return s("extension") ? `From ${s("extension")}` : "Extension";
    case "notice":
      switch (s("subtype")) {
        case "crash":
          return "Crash notice";
        case "turn_error":
          return "Turn error";
        case "startup":
          return "Startup notice";
        case "extension":
          return s("reason") ? `Notice: ${s("reason")}` : "Notice";
        case "delivery_failed":
          return "Delivery failed";
        case "context_lost":
          return "Context lost";
        case "join_blocked":
          return "Variant join blocked";
        case "infrastructure":
          return s("reason") ? `Infrastructure: ${s("reason")}` : "Infrastructure failure";
        case "routes":
          return "Routing config";
        case "hook_failed":
          return "Hook failed";
        case "skill_conflict":
          return s("reason") ? `Skill update conflict: ${s("reason")}` : "Skill update conflict";
        case "skill_retired":
          return s("reason")
            ? `Skill no longer shipped: ${s("reason")}`
            : "Skill no longer shipped";
        case "stale_token":
          return "Old token refused";
        default:
          return "Notice";
      }
    default:
      return type.charAt(0).toUpperCase() + type.slice(1);
  }
}

/** The kinds of failure/informational notice that fold into next-turn events. */
export const NOTICE_KINDS = [
  "turn_error",
  "crash",
  "budget",
  "startup",
  "extension",
  "delivery_failed",
  "context_lost",
  "join_blocked",
  "infrastructure",
  "routes",
  "hook_failed",
  "skill_conflict",
  "skill_retired",
  "stale_token",
] as const;

export type NoticeKind = (typeof NOTICE_KINDS)[number];

export type RecordNoticeInput = {
  mind: string;
  thread: string;
  kind: NoticeKind;
  reason: string;
  detail: string;
  raw?: string | null;
  /** Extra meta merged into the notice (e.g. delivery-failure channel/count); subtype/reason win. */
  meta?: Record<string, unknown>;
};

/**
 * Record a failure/informational notice as a `next-turn` event. A thin mapping over
 * {@link deliverEvent}: budget notices become `budget` events; everything else becomes a
 * `notice` event carrying the kind as `meta.subtype` and the reason in `meta.reason`.
 * Returns the event id, or undefined when the row never landed — `deliverEvent` swallows
 * the insert error, so this is the only way a caller can tell.
 */
export async function recordNotice(input: RecordNoticeInput): Promise<number | undefined> {
  const type = input.kind === "budget" ? "budget" : "notice";
  const { id } = await deliverEvent(input.mind, {
    type,
    body: input.detail,
    thread: input.thread,
    delivery: "next-turn",
    meta: {
      ...(input.meta ?? {}),
      subtype: input.kind,
      reason: input.reason,
      ...(input.raw ? { raw: input.raw } : {}),
    },
  });
  return id;
}

/**
 * The channel slug an event's row is recorded under, unique per event. The template builds
 * the same slug from the envelope's type + id and echoes it on the turn's events, but that
 * echo is the mind's own report: an event row reaches a turn only by the daemon's record
 * of it (#1178), never by this channel.
 */
export function eventChannel(type: string, id: number): string {
  return `event:${type}:${id}`;
}

/**
 * Inverse of {@link eventChannel}: `event:<kind>:<id>` -> `<kind>`, or undefined for
 * any other channel shape. Lives beside the builder so the format is owned in one
 * place — the effective-principal resolver reads event kinds off mind_history rows to
 * decide whether a spirit turn was self-initiated, and a parser that drifted from the
 * builder would silently drop schedule turns out of that tier.
 */
export function eventChannelKind(channel: string | null): string | undefined {
  if (!channel?.startsWith("event:")) return undefined;
  return channel.slice("event:".length).split(":")[0] || undefined;
}

/**
 * Record an event's actual delivery in mind_history so `mind history` and the activity
 * feed keep working. Called only after a successful POST — an event the mind never
 * received must not claim it was heard (#420). Recorded under the base name, matching
 * how the delivery pipeline records incoming messages.
 *
 * The row type is `event`, not `inbound`: an event is not a message, and the surfaces that
 * render history (web timeline, `volute mind history`) key off this type to show it as a
 * system marker instead of a chat bubble with a phantom sender. The label rides along in
 * the row metadata so those surfaces don't have to re-derive it from `system_events`.
 * It is linked to the turn the event started, as a delivered message's inbound row is.
 */
async function recordEventRow(
  mind: string,
  event: SystemEvent,
  /** What `postEventEnvelope` reported: the turn the event started, or folded into. */
  posted: { turnId?: string; joined: boolean; afterRiders: boolean },
): Promise<void> {
  const channel = eventChannel(event.type, event.id);
  const label = eventLabel(event.type, parseMeta(event.meta, `event ${event.id}`));
  const metadata = { systemEventId: event.id, label };
  let baseName: string;
  let rowId: number | undefined;
  try {
    const db = await getDb();
    baseName = await getBaseName(mind);
    const [row] = await db
      .insert(mindHistory)
      .values({
        mind: baseName,
        type: "event",
        channel,
        sender: null,
        content: event.body,
        metadata: JSON.stringify(metadata),
      })
      .returning({ id: mindHistory.id });
    // With the turn it started, if any: that turn is already open on a live timeline, and a
    // row arriving without one would show as the start of another.
    publishMindEvent(baseName, {
      mind: baseName,
      type: "event",
      channel,
      content: event.body,
      metadata,
      turnId: posted.turnId,
    });
    rowId = row?.id;
  } catch (err) {
    elog.warn(`failed to persist event row for ${mind}`, log.errorData(err));
    return;
  }
  // An event that folded into a turn its process was running when it was POSTed is linked
  // to that turn, by its own row id — the daemon's evidence, as for a folded message. One
  // that found no turn of its process running stays unlinked: a turn it starts later gets no
  // trigger from it, and is never handed one by a channel the mind reports (#1178, #433). An
  // event that went out behind deferred messages, or into a turn already running, is not the
  // trigger of that turn.
  const turnId = posted.turnId;
  if (turnId) {
    void (async () => {
      await linkRowsToTurn(turnId, [rowId], { trigger: !posted.afterRiders && !posted.joined });
    })();
  }
}

/** Minds already warned about a template that predates system events (once per lifetime). */
const staleTemplateWarned = new Set<string>();

/**
 * POST an event envelope to a running mind's /message endpoint. Resolves the target's
 * OWN registry row — a variant has its own port, and misresolving to the parent would
 * deliver its farewell/split context to the wrong process. Returns whether it acked.
 *
 * This is the path the incident behind #823 ran down: three schedules firing in the same
 * second became three concurrent SDK sessions, because an event POSTs directly and never
 * touches the delivery queue or its accounting. There is no pending row here for a sweep
 * to re-offer, so the concurrency gate *waits* for a turn slot rather than holding — and
 * the wait is bounded, because a schedule that never fires is worse than one that overlaps.
 *
 * Only {@link HELD_EVENT_TYPES} waits: the world reaching in, the same line the spend cap
 * draws, and for a sharper reason here. An event about the mind's *own* situation can be
 * emitted from inside the handler for the mind's own event stream — a budget notice fires
 * on a `usage` event, mid-turn — and if such an event were routed to a different session
 * and made to wait, it would stall the very stream whose `done` releases the slot it is
 * waiting for. Those events (and any `force`d one: a farewell, merge context) go straight
 * out. They still take a slot, so the turn they start is accounted for.
 *
 * Resolves false if the mind did not take it; otherwise with the turn it started, if it took
 * the slot, or else the turn its process was running in the session, which it folded into.
 */
async function postEventEnvelope(
  mind: string,
  event: SystemEvent,
  opts: { force?: boolean } = {},
): Promise<false | { turnId?: string; joined: boolean; afterRiders: boolean }> {
  const entry = await findMind(mind);
  if (!entry) {
    elog.warn(`cannot deliver event ${event.id} to ${mind}: mind not found`);
    return false;
  }
  const meta = parseMeta(event.meta, `event ${event.id}`);
  const slotMind = await getBaseName(mind);
  const wait = !opts.force && HELD_EVENT_TYPES.has(event.type);
  const slot = await takeTurnSlot(slotMind, event.thread, { wait });
  // The turn this event starts, opened the moment it holds the slot — before anything else
  // awaits — so a message delivered on the thread meanwhile folds into it, and its sender
  // counts toward the turn's authority (#433). Before the riders below, which go first and so
  // begin it. Its row is linked once written, on the ack.
  const opening = slot.owned ? openDeliveredTurn(slotMind, event.thread, mind) : undefined;
  if (slot.timedOut) {
    elog.warn(
      `delivering event ${event.id} to ${mind} after waiting ` +
        `${Math.round(slot.waitedMs / 1000)}s for a turn slot — its previous turn is still ` +
        `running, but a schedule held indefinitely is worse than one that overlaps`,
    );
  } else if (slot.waitedMs > 0) {
    elog.debug(
      `event ${event.id} for ${mind} waited ${Math.round(slot.waitedMs / 1000)}s ` +
        "for a turn slot",
    );
  }
  let acked = false;
  let refused = false;
  let foldedInto: string | undefined;
  // A turn this event starts opens with what the mind's other threads did in between (#939).
  // Folding into a running turn (`owned: false`) adds nothing: that turn is current. The
  // deferred riders flushed below fold into this slot and carry no note of their own, so on
  // that path the note arrives with the event, just after them.
  const note = slot.owned
    ? await sinceNoteFor(mind, {
        mind: slotMind,
        thread: event.thread,
        channels: [],
        conversationIds: [],
        waited: { ms: slot.waitedMs, behind: slot.behind },
      })
    : null;
  const opened = await opening;
  if (opened?.created) {
    const { tryGetDeliveryManager } = await import("../delivery/delivery-manager.js");
    tryGetDeliveryManager()?.adoptUnlinked(slotMind, event.thread, mind, opened.turnId);
  }
  // Messages the mind's routes.json deferred on this thread ride along with the turn this
  // event starts — sent first, since they arrived first, with the event folding into the
  // turn they begin. Routing never sees an event, so it has to be done here. If they went
  // out, a turn is running on this slot whatever happens to the event's own POST.
  let carried = false;
  try {
    const { tryGetDeliveryManager } = await import("../delivery/delivery-manager.js");
    carried =
      (await tryGetDeliveryManager()?.flushDeferred(mind, event.thread, opened?.turnId)) ?? false;
  } catch (err) {
    elog.warn(`failed to flush deferred messages for ${mind}`, log.errorData(err));
  }
  // Without the slot, the turn its process is running on the thread, if any, as it stands
  // when the mind is handed the event (see `recordEventRow`).
  if (!slot.owned) foldedInto = getActiveTurnId(slotMind, event.thread, mind);
  try {
    const res = await fetch(`http://127.0.0.1:${entry.port}/message`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "event",
        event: {
          id: event.id,
          type: event.type,
          label: eventLabel(event.type, meta),
          body: note ? `${note}\n\n${event.body}` : event.body,
          at: event.created_at,
        },
        session: event.thread,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      elog.warn(`mind ${mind} rejected event ${event.id}: HTTP ${res.status}`);
      refused = true;
      return false;
    }
    acked = true;
    // A template that understands events acks with { event: true }. A pre-events
    // template 200-acks after mangling the envelope into a garbage message — still
    // counted delivered (hard cut, no compat path), but surfaced loudly once so the
    // host knows the mind needs `volute mind upgrade`.
    try {
      const ack = (await res.json()) as { event?: boolean };
      if (ack.event !== true && !staleTemplateWarned.has(mind)) {
        staleTemplateWarned.add(mind);
        elog.warn(
          `mind ${mind} ack'd an event without event support — its template predates ` +
            `system events; run \`volute mind upgrade ${mind}\``,
        );
      }
    } catch {
      // Unparseable ack body — treat like a stale template ack, but don't fail delivery.
      if (!staleTemplateWarned.has(mind)) {
        staleTemplateWarned.add(mind);
        elog.warn(
          `mind ${mind} ack'd an event without event support — its template predates ` +
            `system events; run \`volute mind upgrade ${mind}\``,
        );
      }
    }
    // The turn it started — or joined, one of its own process's already running — and
    // whether deferred messages went ahead of it into that turn.
    // Only if that turn still runs now the mind has it: one whose `done` landed meanwhile
    // ended without it, and the mind runs the event as a turn of its own.
    if (foldedInto && getActiveTurnId(slotMind, event.thread, mind) === foldedInto) {
      return { turnId: foldedInto, joined: true, afterRiders: carried };
    }
    return { turnId: opened?.turnId, joined: opened?.created === false, afterRiders: carried };
  } catch (err) {
    elog.warn(`failed to POST event ${event.id} to ${mind}`, log.errorData(err));
    // A refused connection reached nothing: taken back like a refusal (#1327).
    refused = isConnectionRefused(err);
    return false;
  } finally {
    // A turn it opened goes, if the mind refused it — not if the POST failed to answer, when
    // the mind may be running it — and first, so the freed slot's next taker can't join it.
    if (refused && !carried && opened?.created) {
      // What folded into it waits for the turn it runs in, as on every refusal.
      const { tryGetDeliveryManager } = await import("../delivery/delivery-manager.js");
      tryGetDeliveryManager()?.unfold(slotMind, event.thread, opened.turnId);
      void unlinkRefused(slotMind, opened.turnId, [], true);
    }
    // An event the mind never took starts no turn, so its slot goes straight back — but
    // only if this call is what took it. `owned: false` means the event folded into a turn
    // already running in that session, and freeing that turn's slot would open the gate
    // while the mind is still working. POSTs fail most under load, which is precisely when
    // the gate must hold.
    if (!acked && !carried && slot.owned) releaseTurnSlot(slotMind, event.thread);
  }
}

/**
 * Merge extra meta into an event WITHOUT stamping it delivered — for marking a row that is
 * still pending, e.g. one a spend cap is holding. Never throws: the mark is bookkeeping,
 * and losing it costs the row its place in `flushHeldEvents`'s sweep, not its delivery
 * (the ordinary wake/start flush still finds it).
 */
async function markMeta(id: number, extraMeta: Record<string, unknown>): Promise<void> {
  try {
    const db = await getDb();
    const row = await db
      .select({ meta: systemEvents.meta })
      .from(systemEvents)
      .where(eq(systemEvents.id, id))
      .get();
    const merged = { ...parseMeta(row?.meta, `event ${id}`), ...extraMeta };
    await db
      .update(systemEvents)
      .set({ meta: JSON.stringify(merged) })
      .where(eq(systemEvents.id, id));
  } catch (err) {
    elog.warn(`failed to mark event ${id} meta`, log.errorData(err));
  }
}

/**
 * Stamp an event's delivered_at (and optionally merge extra meta). Never throws — a
 * failure here after a successful POST means the event will be redelivered on the next
 * wake/start, so it's surfaced at error level rather than silently causing a replay.
 */
async function markDelivered(id: number, extraMeta?: Record<string, unknown>): Promise<void> {
  try {
    const db = await getDb();
    if (extraMeta) {
      const row = await db
        .select({ meta: systemEvents.meta })
        .from(systemEvents)
        .where(eq(systemEvents.id, id))
        .get();
      const merged = { ...parseMeta(row?.meta, `event ${id}`), ...extraMeta };
      await db
        .update(systemEvents)
        .set({ delivered_at: sql`(datetime('now'))`, meta: JSON.stringify(merged) })
        .where(eq(systemEvents.id, id));
    } else {
      await db
        .update(systemEvents)
        .set({ delivered_at: sql`(datetime('now'))` })
        .where(eq(systemEvents.id, id));
    }
  } catch (err) {
    elog.error(
      `failed to stamp event ${id} delivered — it will be redelivered on the next wake/start`,
      log.errorData(err),
    );
  }
}

/**
 * The routing key a system event is matched against by the mind's routes.json event rules.
 * Shaped `<type>:<discriminator>` where a discriminator exists (schedule id, webhook
 * source, notice/lifecycle subtype), else the bare type. Mirrors the discriminators
 * {@link eventLabel} reads, so a rule `{ event: "schedule:dream" }` targets exactly the
 * dream fire while `{ event: "schedule:*" }` catches every schedule.
 */
export function eventMatchKey(type: string, meta: Record<string, unknown>): string {
  const str = (k: string): string | undefined =>
    typeof meta[k] === "string" && meta[k] ? (meta[k] as string) : undefined;
  const disc =
    type === "schedule"
      ? str("scheduleId")
      : type === "webhook"
        ? str("source")
        : type === "extension"
          ? str("extension")
          : type === "notice" || type === "lifecycle"
            ? str("subtype")
            : undefined;
  return disc ? `${type}:${disc}` : type;
}

/**
 * Failure notices a routing rule must never be able to redirect. Pinned to mind-level
 * attention so a mind can't accidentally bury its own crash/turn_error in a thread that
 * never runs a turn. This is a deliberate, reversible default (#736): remove a subtype
 * here to make that class of notice routable like everything else.
 */
const NON_ROUTABLE_NOTICE_SUBTYPES = new Set(["crash", "turn_error"]);

function isNonRoutableNotice(type: string, meta: Record<string, unknown>): boolean {
  return type === "notice" && NON_ROUTABLE_NOTICE_SUBTYPES.has(String(meta.subtype));
}

/**
 * Resolve the thread a system event lands on. This is the single daemon-side resolution
 * point that owns ALL thread semantics for events (#736), the same place the delivery
 * manager owns routing for channel content:
 *
 * - Non-routable failure notices (crash/turn_error) pin to the mind-level drain and cannot
 *   be routed away — a mind must not be able to hide its own failures.
 * - Otherwise the mind's routes.json event rules (`resolveEventRoute`) take precedence; a
 *   matched rule beats the caller's default. The caller's `input.thread` (default "main")
 *   is only the fallback when no rule matches.
 * - The `$new` isolation convention is expanded here once, for every caller — a fresh
 *   session for `immediate` delivery (which POSTs an envelope and runs a turn in it), or
 *   the mind-level sentinel for `next-turn` (a unique session that never runs a turn would
 *   strand forever, #356/#721/#735), which drains into whichever thread next runs.
 */
async function resolveEventThread(
  mind: string,
  input: DeliverEventInput,
  delivery: EventDelivery,
): Promise<string> {
  const meta = input.meta ?? {};
  if (isNonRoutableNotice(input.type, meta)) return MIND_LEVEL_THREAD;
  let chosen = input.thread ?? "main";
  try {
    const baseName = await getBaseName(mind);
    const routed = resolveEventRoute(getRoutingConfig(baseName), eventMatchKey(input.type, meta));
    if (routed != null) chosen = routed;
  } catch (err) {
    // Routing must never take down delivery — fall back to the caller's thread.
    elog.warn(`failed to resolve event route for ${mind}`, log.errorData(err));
  }
  if (chosen === "$new")
    return delivery === "immediate" ? newEphemeralSession() : MIND_LEVEL_THREAD;
  return chosen;
}

/**
 * Deliver a system event to a mind. Inserts the row, then:
 * - `immediate` + awake (or `force`): POSTs the envelope; on success stamps
 *   `delivered_at` and records the event row in mind_history. A failed POST leaves the
 *   row pending — it is redelivered on the next wake or mind start.
 * - `immediate` + sleeping: applies `whileSleeping` (`queue` leaves it pending to flush on
 *   wake; `skip` stamps it delivered with `meta.skipped`; `trigger-wake` queues + wakes).
 * - `next-turn`: leaves it pending to be drained as a context block on the mind's next turn.
 *
 * Never throws — logs and returns the event id plus whether it was POSTed to the mind now.
 */
export async function deliverEvent(
  mind: string,
  input: DeliverEventInput,
): Promise<{ id?: number; delivered: boolean }> {
  const delivery = input.delivery ?? "immediate";
  const thread = await resolveEventThread(mind, input, delivery);
  let eventId: number | undefined;
  try {
    const db = await getDb();
    const rows = await db
      .insert(systemEvents)
      .values({
        mind,
        type: input.type,
        body: input.body,
        meta: input.meta ? JSON.stringify(input.meta) : null,
        delivery,
        thread,
      })
      .returning({ id: systemEvents.id });
    eventId = rows[0]?.id;
    if (eventId == null) {
      elog.error(`event insert for ${mind} (${input.type}) returned no id — event dropped`);
      return { delivered: false };
    }

    // Bound next-turn growth per (mind, thread): stamp overflow rows dropped (they stay
    // visible in the events UI) rather than deleting them.
    if (delivery === "next-turn") {
      await db.run(
        sql`UPDATE system_events SET delivered_at = datetime('now'), meta = json_set(COALESCE(meta, '{}'), '$.dropped', 1) WHERE mind = ${mind} AND thread = ${thread} AND delivery = 'next-turn' AND delivered_at IS NULL AND id NOT IN (SELECT id FROM system_events WHERE mind = ${mind} AND thread = ${thread} AND delivery = 'next-turn' AND delivered_at IS NULL ORDER BY id DESC LIMIT ${MAX_NEXT_TURN_EVENTS})`,
      );
      return { id: eventId, delivered: false };
    }

    // Immediate delivery. Sleep state is tracked under the base name (variants don't
    // sleep independently); the delivery target below keeps the mind's own name/port.
    const baseName = await getBaseName(mind);
    const { getSleepManagerIfReady } = await import("../daemon/sleep-manager.js");
    const sleepManager = getSleepManagerIfReady();
    const sleeping = !input.force && sleepManager?.isSleeping(baseName);
    // A waking mind's backlog is still draining, so its events stay pending and flush in
    // order behind it (#920) — but it is awake: `skip` doesn't apply and there is nothing
    // to trigger-wake, so only `sleeping` decides those below.
    const queued = !input.force && sleepManager?.isQueueingInbound(baseName);

    // Sleeping + skip: the mind never sees it.
    const behavior = input.whileSleeping ?? "queue";
    if (sleeping && behavior === "skip") {
      await markDelivered(eventId, { skipped: true });
      return { id: eventId, delivered: false };
    }

    // A spend cap holds the world reaching in — see HELD_EVENT_TYPES. The row is left
    // pending exactly as a sleeping mind's queued event is, and `flushHeldEvents` replays
    // it when the cap lifts. `force` bypasses this the same way it bypasses sleep.
    if (!input.force) {
      const hold = await spendHoldFor(mind, input.type);
      if (hold) {
        await markMeta(eventId, { spendHeld: 1, holdReason: hold.reason });
        await supersedeHeldRepeats(mind, eventId, input.meta ?? {});
        elog.info(
          `holding ${input.type} event ${eventId} for ${mind} (${hold.reason}); ` +
            "it will be delivered when the spend period resets",
        );
        return { id: eventId, delivered: false };
      }
    }

    if (!queued) {
      const event = await db.select().from(systemEvents).where(eq(systemEvents.id, eventId)).get();
      const posted = event && (await postEventEnvelope(mind, event, { force: input.force }));
      if (event && posted) {
        await markDelivered(eventId);
        // Record the row only on actual delivery — history must not claim the mind
        // heard something it never received (#420).
        await recordEventRow(mind, event, posted);
        return { id: eventId, delivered: true };
      }
      elog.warn(
        `event ${eventId} (${input.type}) for ${mind} was not delivered; ` +
          `left pending for the next wake or mind start`,
      );
      return { id: eventId, delivered: false };
    }

    // Sleeping: "queue" and "trigger-wake" both leave the row pending to flush on wake.
    if (sleeping && behavior === "trigger-wake") {
      sleepManager
        ?.initiateWake(baseName, { trigger: { channel: `event:${input.type}` } })
        .catch((err) =>
          elog.warn(`failed to trigger-wake ${baseName} for event`, log.errorData(err)),
        );
    }
    return { id: eventId, delivered: false };
  } catch (err) {
    // A persistent failure here silently disables the whole notices/events feature
    // (e.g. the migration wasn't applied), so log at error — this is a real defect,
    // not benign noise.
    elog.error(`failed to deliver event to ${mind}`, log.errorData(err));
    return { id: eventId, delivered: false };
  }
}

/** Longest activity summary alertHost will write; the full text goes to the mind. */
const ALERT_SUMMARY_MAX = 200;

/**
 * Tell everyone who can act that a piece of a mind's own infrastructure failed.
 *
 * A mind whose framework breaks underneath it has, until now, had no way to learn
 * why: the failure went to journald, which minds cannot read (bardo, Aug 2026 —
 * mimsy ran a broken daemon client for 15 days). One call fans the same failure out
 * to all three audiences that can do something about it:
 *
 * - the **mind**, as an `immediate` system event carrying `text` verbatim — it is
 *   usually the only party that can fix its own repo/config, and the only one that
 *   sees the underlying error output;
 * - the **spirit**, as a next-turn `infrastructure` notice (skipped when the mind
 *   *is* the spirit — no point notifying itself twice). `text` is written to the
 *   mind in the second person, so the spirit's copy is prefixed with a line saying
 *   whose failure it is and that the mind has already been told — otherwise "Your
 *   framework auto-upgrade failed" arrives in the spirit's context as its own;
 * - the **dashboard**, as a `mind_error` activity row (already rendered as
 *   "<mind> hit an error", with `text` as its tooltip).
 *
 * `kind` is a short snake_case discriminator (e.g. `"upgrade_failed"`); it becomes
 * the mind event's `meta.subtype` and the spirit notice's `meta.reason`, so alerts
 * of one kind group together and can be routed. `text` is the whole mind-facing
 * message, including any stderr — write it addressed to the mind.
 *
 * Never throws: an alert that fails must not take down the operation that was
 * already failing. Each leg is independently guarded, so one broken audience
 * still leaves the other two informed.
 */
export async function alertHost(mind: string, kind: string, text: string): Promise<void> {
  try {
    await deliverEvent(mind, {
      type: "notice",
      body: text,
      meta: { subtype: kind },
      delivery: "immediate",
      whileSleeping: "queue",
    });
  } catch (err) {
    elog.error(`failed to alert ${mind} about ${kind}`, log.errorData(err));
  }

  const spirit = getSpiritName();
  if (spirit !== mind) {
    try {
      await recordNotice({
        mind: spirit,
        thread: MIND_LEVEL_THREAD,
        kind: "infrastructure",
        reason: kind,
        detail: `${mind} hit an infrastructure failure (${kind}). It has been told directly; this is what it was sent:\n\n${text}`,
      });
    } catch (err) {
      elog.error(`failed to notify the spirit about ${kind} for ${mind}`, log.errorData(err));
    }
  }

  try {
    await publishActivity({
      type: "mind_error",
      mind,
      summary: alertSummary(text),
      metadata: { kind },
    });
  } catch (err) {
    elog.error(`failed to publish ${kind} activity for ${mind}`, log.errorData(err));
  }
}

/** First line of an alert, clipped — the activity row is a pointer, not the report. */
function alertSummary(text: string): string {
  const line =
    text
      .split("\n")
      .find((l) => l.trim().length > 0)
      ?.trim() ?? text.trim();
  return line.length > ALERT_SUMMARY_MAX ? `${line.slice(0, ALERT_SUMMARY_MAX - 1)}…` : line;
}

/** Event types that must never be replayed after the fact — only meaningful live. */
const NO_REPLAY_TYPES = new Set(["sleep"]);

/**
 * Event types a spend cap holds: the world reaching in. A scheduled heartbeat is the whole
 * spend of an idle mind, so a cap that let schedules through would visibly fail to bind in
 * the most ordinary configuration.
 *
 * An allowlist, not a denylist, and the direction matters. Everything not named here —
 * `wake`, `sleep`, `lifecycle` (variant created, farewell, merge context), `orientation`,
 * `notice`, `budget` — tells a mind something about its own situation, and holding one of
 * those means a process that came up and was never told why it exists, or a mind informed
 * it is being held at the moment the hold ends. A new event type therefore defaults to
 * reaching the mind: the cap leaks money rather than leaking meaning, which is the right
 * way round for a place minds live.
 *
 * `next-turn` events (every {@link recordNotice}) are unaffected by construction — they
 * return before the delivery branch and are drained as context on whatever turn runs next.
 */
const HELD_EVENT_TYPES = new Set([
  "schedule",
  "webhook",
  "extension",
  "file-share",
  "channel",
  "version",
]);

/**
 * Whether a spend cap is currently holding this mind's inbound traffic, and why.
 *
 * Momentary holds are explicitly not a spend hold. Stamping a merely-busy mind's schedule
 * `spendHeld` would park it for `flushHeldEvents`, which runs only when a spend period
 * resets — on an uncapped install, never. A mind mid-turn is waited for, not shelved.
 */
async function spendHoldFor(
  mind: string,
  type: string,
): Promise<{ reason: string; until?: number } | null> {
  if (!HELD_EVENT_TYPES.has(type)) return null;
  try {
    const { tryGetDeliveryManager } = await import("../delivery/delivery-manager.js");
    const baseName = await getBaseName(mind);
    const hold = tryGetDeliveryManager()?.holdReason(baseName, "main");
    return hold && !hold.momentary ? hold : null;
  } catch (err) {
    // Fail open: an event that cannot be checked is delivered. A cap that silently ate a
    // mind's schedules because a lookup threw would be worse than a cap that overspends.
    elog.warn(`failed to check spend hold for ${mind}`, log.errorData(err));
    return null;
  }
}

/**
 * Supersede any older still-pending held event from the same schedule, so a day-long hold
 * releases one heartbeat rather than twenty-four.
 *
 * Keyed on the schedule id, not the event type: a heartbeat and a daily journal prompt are
 * both `type: "schedule"`, and collapsing by type would eat a different schedule's only
 * firing. A missed heartbeat is meant to be missed; a missed journal prompt is not the
 * same thing. Events with no schedule id (a webhook, a shared file) are each their own
 * occurrence and are never collapsed.
 *
 * Superseded rows are stamped delivered with `meta.superseded`, staying visible in the
 * events UI, exactly as the next-turn overflow trim does.
 */
async function supersedeHeldRepeats(
  mind: string,
  eventId: number,
  meta: Record<string, unknown>,
): Promise<void> {
  const scheduleId = typeof meta.scheduleId === "string" ? meta.scheduleId : null;
  if (!scheduleId) return;
  try {
    const db = await getDb();
    await db.run(
      sql`UPDATE system_events SET delivered_at = datetime('now'), meta = json_set(COALESCE(meta, '{}'), '$.superseded', 1) WHERE mind = ${mind} AND delivery = 'immediate' AND delivered_at IS NULL AND id < ${eventId} AND json_extract(meta, '$.scheduleId') = ${scheduleId}`,
    );
  } catch (err) {
    elog.warn(`failed to collapse held repeats for ${mind}`, log.errorData(err));
  }
}

/**
 * Deliver events held by a spend cap that has since lifted. Driven off the pending rows
 * rather than a mind list, because the install-wide cap holds minds that have no spend
 * bucket of their own — the rows are the only complete answer to who is waiting.
 */
export async function flushHeldEvents(): Promise<void> {
  let minds: { mind: string }[];
  try {
    const db = await getDb();
    minds = await db
      .selectDistinct({ mind: systemEvents.mind })
      .from(systemEvents)
      .where(
        and(
          eq(systemEvents.delivery, "immediate"),
          isNull(systemEvents.delivered_at),
          sql`json_extract(${systemEvents.meta}, '$.spendHeld') = 1`,
        ),
      );
  } catch (err) {
    elog.warn("failed to list minds with spend-held events", log.errorData(err));
    return;
  }
  const { getSleepManagerIfReady } = await import("../daemon/sleep-manager.js");
  const sleepManager = getSleepManagerIfReady();
  for (const { mind } of minds) {
    // Per mind, so one mind's failure is one mind's failure: `getBaseName` is a DB read,
    // and letting it throw out of the loop would leave every mind after it in the list
    // holding its events until some later rollover. `releaseAllHeld` is bounded the same
    // way, for the same reason.
    try {
      // A sleeping mind's process is stopped; its held events flush on wake with the rest
      // of its queue, as `deliverEvent` leaves them. POSTing now would fail on every
      // rollover and say so in the log (#962).
      const baseName = await getBaseName(mind);
      if (sleepManager?.isSleeping(baseName)) continue;
      await flushQueuedEvents(mind);
    } catch (err) {
      elog.warn(`failed to flush held events for ${mind}`, log.errorData(err));
    }
  }
}

/**
 * Deliver pending immediate events (oldest-first) to a now-awake mind. Called by the
 * sleep manager after the wake event, and on mind start (failed earlier POSTs).
 * Stale rows — `sleep` events (only meaningful at bedtime) and anything older than
 * {@link FLUSH_MAX_AGE_MS} — are stamped expired instead of replayed.
 */
export async function flushQueuedEvents(mind: string): Promise<number> {
  try {
    const db = await getDb();
    const rows = await db
      .select()
      .from(systemEvents)
      .where(
        and(
          eq(systemEvents.mind, mind),
          eq(systemEvents.delivery, "immediate"),
          isNull(systemEvents.delivered_at),
        ),
      )
      .orderBy(asc(systemEvents.id))
      .all();
    let delivered = 0;
    for (const event of rows) {
      // This flush runs on wake AND on mind start, so without this a mind that restarts
      // while over its cap would be handed every held heartbeat at once — the same fourth
      // door the sleep-queue flush had. Re-checked per event because the cap can lift
      // partway through a long flush.
      if (await spendHoldFor(mind, event.type)) {
        elog.debug(`leaving ${event.type} event ${event.id} held for ${mind}`);
        continue;
      }
      if (NO_REPLAY_TYPES.has(event.type) || eventAgeMs(event.created_at) > FLUSH_MAX_AGE_MS) {
        elog.info(`expiring stale pending event ${event.id} (${event.type}) for ${mind}`);
        await markDelivered(event.id, { expired: true });
        continue;
      }
      const posted = await postEventEnvelope(mind, event);
      if (posted) {
        await markDelivered(event.id);
        await recordEventRow(mind, event, posted);
        delivered++;
      } else {
        elog.warn(`flush could not deliver event ${event.id} (${event.type}) to ${mind}`);
      }
    }
    return delivered;
  } catch (err) {
    elog.warn(`failed to flush queued events for ${mind}`, log.errorData(err));
    return 0;
  }
}

/** Age of a stored `created_at` (UTC `YYYY-MM-DD HH:MM:SS`) in ms; 0 if unparseable. */
function eventAgeMs(createdAt: string): number {
  const iso = createdAt.endsWith("Z") ? createdAt : `${createdAt.replace(" ", "T")}Z`;
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? 0 : Date.now() - t;
}

/** Count pending immediate events (queued while sleeping) for a mind. */
export async function pendingEventCount(mind: string): Promise<number> {
  try {
    const db = await getDb();
    const row = await db
      .select({ n: sql<number>`count(*)` })
      .from(systemEvents)
      .where(
        and(
          eq(systemEvents.mind, mind),
          eq(systemEvents.delivery, "immediate"),
          isNull(systemEvents.delivered_at),
        ),
      )
      .get();
    return row?.n ?? 0;
  } catch (err) {
    elog.warn(`failed to count pending events for ${mind}`, log.errorData(err));
    return 0;
  }
}

/**
 * Delete resolved (delivered_at IS NOT NULL) events older than {@link EVENT_RETENTION_MS}.
 * Pending rows are never touched here — they're bounded separately by the per-(mind,thread)
 * cap on insert and by flush-time expiry, and must survive until actually drained/delivered.
 * Called from the daemon's hourly maintenance sweep (`daemon/maintenance.ts`).
 *
 * `orientation` rows are exempt. There is exactly one per mind, so they can't accumulate,
 * and that row is the record that this mind has already been born — the witness
 * {@link hasEverReceivedEvent} reads to keep a seed from being re-oriented (#697). Purging
 * it would hand a seed still unsprouted after the retention window its birth message a
 * second time.
 */
export async function cleanExpiredEvents(): Promise<void> {
  const db = await getDb();
  const cutoff = new Date(Date.now() - EVENT_RETENTION_MS)
    .toISOString()
    .replace("T", " ")
    .slice(0, 19);
  await db
    .delete(systemEvents)
    .where(
      and(
        isNotNull(systemEvents.delivered_at),
        lt(systemEvents.created_at, cutoff),
        ne(systemEvents.type, "orientation"),
      ),
    );
}

/** The wake-summary line describing queued events, or "" when none are pending. */
export function pendingEventsLine(count: number): string {
  if (count <= 0) return "";
  return `${count} system event${count === 1 ? "" : "s"} arrived while you slept and will follow shortly.`;
}

// --- Next-turn drain (port of the notices context-block path) ---

/**
 * Undrained next-turn events for a mind+thread, oldest first. Includes mind-level
 * events (thread = "") so they reach whichever thread next runs a turn. `exclude` leaves
 * out events already drained into a turn still running, so a prompt folded into that turn
 * isn't told them again (#1233).
 */
export async function drainEvents(
  mind: string,
  thread: string,
  limit = MAX_NEXT_TURN_EVENTS,
  exclude: number[] = [],
): Promise<SystemEvent[]> {
  const db = await getDb();
  return db
    .select()
    .from(systemEvents)
    .where(
      and(
        eq(systemEvents.mind, mind),
        eq(systemEvents.delivery, "next-turn"),
        isNull(systemEvents.delivered_at),
        or(eq(systemEvents.thread, thread), eq(systemEvents.thread, MIND_LEVEL_THREAD)),
        exclude.length > 0 ? notInArray(systemEvents.id, exclude) : undefined,
      ),
    )
    .orderBy(asc(systemEvents.id))
    .limit(limit);
}

function metaOf(e: SystemEvent): Record<string, unknown> {
  return parseMeta(e.meta, `event ${e.id}`);
}

const FAILURE_SUBTYPES = new Set(["turn_error", "crash", "startup"]);
const NOTICE_HEADER =
  "[Notices] While you were unavailable, one or more turns failed. You're back now:";

/**
 * Render next-turn events as a context block. Failure notices group identical reasons into
 * one line with a count and time span; budget and version events get their own blocks;
 * extension notices render one line each under a per-extension header. Anything else falls
 * back to a generic block under its worded label — nothing drained may silently vanish
 * (clearDeliveredEvents stamps everything the drain returned). Returns null if empty.
 */
export function formatEvents(events: SystemEvent[]): string | null {
  if (events.length === 0) return null;

  const failures: SystemEvent[] = [];
  const budgets: SystemEvent[] = [];
  const versions: SystemEvent[] = [];
  const extensions: SystemEvent[] = [];
  const hooks: SystemEvent[] = [];
  const others: SystemEvent[] = [];
  for (const e of events) {
    if (e.type === "budget") budgets.push(e);
    else if (e.type === "version") versions.push(e);
    else if (e.type === "notice") {
      const subtype = String(metaOf(e).subtype);
      if (FAILURE_SUBTYPES.has(subtype)) failures.push(e);
      else if (subtype === "extension") extensions.push(e);
      else if (subtype === "hook_failed") hooks.push(e);
      else others.push(e);
    } else others.push(e);
  }

  const blocks: string[] = [];

  if (failures.length > 0) {
    const groups = new Map<
      string,
      { count: number; detail: string; first: string; last: string }
    >();
    for (const e of failures) {
      const reason = String(metaOf(e).reason ?? "unknown");
      const time = localHM(e.created_at);
      const g = groups.get(reason);
      if (g) {
        g.count += 1;
        g.detail = e.body;
        g.last = time;
      } else {
        groups.set(reason, { count: 1, detail: e.body, first: time, last: time });
      }
    }
    const lines = [...groups.values()].map((g) => {
      const span = g.first === g.last ? g.first : `${g.first}–${g.last}`;
      const plural = g.count === 1 ? "turn" : "turns";
      return `- ${g.count} ${plural} failed (${span}): ${g.detail}`;
    });
    blocks.push(`${NOTICE_HEADER}\n${lines.join("\n")}`);
  }

  if (budgets.length > 0) {
    const lines = budgets.map((e) => `- ${localHM(e.created_at)} ${e.body}`);
    blocks.push(`[Budget]\n${lines.join("\n")}`);
  }

  if (versions.length > 0) {
    const lines = versions.map((e) => `- ${localHM(e.created_at)} ${e.body}`);
    blocks.push(`[Update]\n${lines.join("\n")}`);
  }

  if (extensions.length > 0) {
    const byExt = new Map<string, SystemEvent[]>();
    for (const e of extensions) {
      const ext = String(metaOf(e).reason ?? "extension");
      const arr = byExt.get(ext);
      if (arr) arr.push(e);
      else byExt.set(ext, [e]);
    }
    for (const [ext, items] of byExt) {
      const header = `[${ext.charAt(0).toUpperCase()}${ext.slice(1)}]`;
      const lines = items.map((e) => `- ${localHM(e.created_at)} ${e.body}`);
      blocks.push(`${header}\n${lines.join("\n")}`);
    }
  }

  // Not under the failure header: a hook failing is not a turn failing, and saying so
  // would be false. It's information about the mind's own machinery, in its own block.
  if (hooks.length > 0) {
    const lines = hooks.map((e) => `- ${localHM(e.created_at)} ${e.body}`);
    blocks.push(`[Your hooks]\n${lines.join("\n")}`);
  }

  if (others.length > 0) {
    const lines = others.map(
      (e) => `- ${localHM(e.created_at)} (${eventLabel(e.type, metaOf(e))}) ${e.body}`,
    );
    blocks.push(`[Events]\n${lines.join("\n")}`);
  }

  return blocks.join("\n\n");
}

/** HH:MM local-time rendering of a stored UTC `created_at` — the notices-surface time format. */
export function localHM(createdAt: string): string {
  const iso = createdAt.endsWith("Z") ? createdAt : `${createdAt.replace(" ", "T")}Z`;
  return new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

/**
 * Mark the next-turn events `ids` delivered for a mind+thread — exactly the ones a turn was
 * shown, never ones it skipped because another turn held them (#1233). Unlike
 * the old notices table (which deleted rows on write), events persist — we stamp
 * `delivered_at` so they stay visible in the events history/UI until swept by
 * {@link cleanExpiredEvents} after {@link EVENT_RETENTION_MS}.
 */
export async function clearDeliveredEvents(
  mind: string,
  thread: string,
  ids: number[],
): Promise<void> {
  if (ids.length === 0) return;
  try {
    const db = await getDb();
    await db
      .update(systemEvents)
      .set({ delivered_at: sql`(datetime('now'))` })
      .where(
        and(
          eq(systemEvents.mind, mind),
          eq(systemEvents.delivery, "next-turn"),
          isNull(systemEvents.delivered_at),
          or(eq(systemEvents.thread, thread), eq(systemEvents.thread, MIND_LEVEL_THREAD)),
          inArray(systemEvents.id, ids),
        ),
      );
  } catch (err) {
    elog.warn(`failed to clear delivered events for ${mind}:${thread}`, log.errorData(err));
  }
}

// --- Status surfaces (ports of latestFailureNotice / latestNotice / hasUndeliveredNotice) ---

export type FailureNotice = { kind: string; reason: string; detail: string; at: string };

let failureReadErrorLogged = false;

/**
 * The most recent undelivered failure notice event for a mind with no completed turn since
 * (across all threads). Used by chat to surface "last turn failed" (#574) — this runs on
 * every minds-list fetch, so the failure filter is pushed into SQL with a LIMIT 1 rather
 * than scanning all pending rows. Null on error.
 */
export async function latestFailureEvent(mind: string): Promise<FailureNotice | null> {
  try {
    const db = await getDb();
    const e = await db
      .select()
      .from(systemEvents)
      .where(
        and(
          eq(systemEvents.mind, mind),
          eq(systemEvents.type, "notice"),
          isNull(systemEvents.delivered_at),
          // Closed set of literal subtypes (not user input).
          sql`json_extract(${systemEvents.meta}, '$.subtype') IN ('turn_error', 'crash', 'startup')`,
        ),
      )
      .orderBy(desc(systemEvents.id))
      .limit(1)
      .get();
    if (!e) return null;

    const recovered = await db
      .select({ id: turns.id })
      .from(turns)
      .where(
        and(eq(turns.mind, mind), eq(turns.status, "complete"), gt(turns.created_at, e.created_at)),
      )
      .limit(1);
    if (recovered.length > 0) return null;

    const m = metaOf(e);
    return {
      kind: String(m.subtype ?? "notice"),
      reason: String(m.reason ?? "unknown"),
      detail: e.body,
      at: e.created_at,
    };
  } catch (err) {
    if (!failureReadErrorLogged) {
      failureReadErrorLogged = true;
      elog.error(`failed to read latest failure event for ${mind}`, log.errorData(err));
    }
    return null;
  }
}

/** The most recent undelivered next-turn event for a mind. Used by `mind status`. */
export async function latestEvent(
  mind: string,
): Promise<{ kind: string; reason: string; detail: string; created_at: string } | null> {
  const db = await getDb();
  const row = await db
    .select()
    .from(systemEvents)
    .where(
      and(
        eq(systemEvents.mind, mind),
        eq(systemEvents.delivery, "next-turn"),
        isNull(systemEvents.delivered_at),
      ),
    )
    .orderBy(desc(systemEvents.id))
    .limit(1)
    .get();
  if (!row) return null;
  const m = metaOf(row);
  return {
    kind: String(m.subtype ?? row.type),
    reason: String(m.reason ?? row.type),
    detail: row.body,
    created_at: row.created_at,
  };
}

/**
 * True if the mind has ever been sent an event of this type — already delivered, or
 * still pending and therefore on its way.
 *
 * The "ever" is the point, and the difference from {@link hasUndeliveredEvent}: that one
 * answers "is there an unread notice about this right now", which goes false the moment
 * the mind reads it. For a once-in-a-lifetime event that is the wrong predicate — a seed
 * that had read its birth message was told it had just been born again on the next
 * restart (#697).
 *
 * Rows stamped `delivered_at` *without* reaching the mind do not count. `delivered_at`
 * is set on four paths that discard an event rather than deliver it — expired at flush,
 * skipped while sleeping, dropped by the next-turn cap, and superseded as a held repeat —
 * so "delivered_at is set" is not "the mind heard it". Treating one as proof of receipt
 * would permanently silence the thing it was meant to dedupe: a seed whose orientation
 * POST failed and whose row later expired would never be oriented at all.
 *
 * All four are excluded rather than only the ones a caller happens to hit today, because
 * this is a general predicate: `superseded` cannot reach an orientation row (it only
 * matches rows carrying `meta.scheduleId`), but the next caller to ask this about a
 * schedule-typed event would otherwise count a superseded row as receipt.
 */
export async function hasEverReceivedEvent(mind: string, type: string): Promise<boolean> {
  const db = await getDb();
  const row = await db
    .select({ id: systemEvents.id })
    .from(systemEvents)
    .where(
      and(
        eq(systemEvents.mind, mind),
        eq(systemEvents.type, type),
        ...DISCARD_MARKERS.map((m) => sql`json_extract(${systemEvents.meta}, ${`$.${m}`}) IS NULL`),
      ),
    )
    .limit(1)
    .get();
  return row != null;
}

/** The `meta` flags of a row stamped `delivered_at` without reaching the mind. */
const DISCARD_MARKERS = ["expired", "skipped", "dropped", "superseded"] as const;

/**
 * Where one event stands: "received" once it reached the mind, "pending" while it waits,
 * "discarded" when it was stamped delivered without reaching it (see
 * {@link hasEverReceivedEvent}), "gone" when the row no longer exists — which only the
 * purge of old delivered rows does.
 */
export async function eventReceipt(
  id: number,
): Promise<"received" | "pending" | "discarded" | "gone"> {
  const db = await getDb();
  const row = await db
    .select({ delivered: systemEvents.delivered_at, meta: systemEvents.meta })
    .from(systemEvents)
    .where(eq(systemEvents.id, id))
    .get();
  if (!row) return "gone";
  if (!row.delivered) return "pending";
  const meta = parseMeta(row.meta, `event ${id}`);
  return DISCARD_MARKERS.some((m) => meta[m] != null) ? "discarded" : "received";
}

/** True if the mind has an undelivered next-turn event with this meta.reason (any thread). */
export async function hasUndeliveredEvent(
  mind: string,
  reason: string,
  /**
   * Extra `meta` fields the pending event must also match, so a caller can ask
   * "is there already an unread notice about *this subject*" rather than only
   * "about this reason". Needed where one mind receives notices on behalf of
   * several others (the spirit's credential alerts name an `affectedMind`), and
   * a reason-only match would let an alert about one mind suppress the first
   * alert about another.
   */
  metaMatch?: Record<string, string>,
): Promise<boolean> {
  const db = await getDb();
  const conditions = [
    eq(systemEvents.mind, mind),
    eq(systemEvents.delivery, "next-turn"),
    isNull(systemEvents.delivered_at),
    sql`json_extract(${systemEvents.meta}, '$.reason') = ${reason}`,
  ];
  for (const [key, value] of Object.entries(metaMatch ?? {})) {
    // json_extract's path is built from a caller-supplied key, so bind it as a
    // parameter rather than interpolating it into the SQL text.
    conditions.push(sql`json_extract(${systemEvents.meta}, ${`$.${key}`}) = ${value}`);
  }
  const row = await db
    .select({ id: systemEvents.id })
    .from(systemEvents)
    .where(and(...conditions))
    .limit(1)
    .get();
  return row != null;
}

/**
 * Withdraw a mind's unread next-turn events with this meta.reason — for a notice that has
 * stopped being true before the mind read it. Rows are stamped delivered with
 * `meta.superseded` (visible in the events UI, like the overflow trim). Returns the
 * withdrawn rows' meta so the caller can undo whatever it recorded about sending them.
 */
export async function supersedeUndeliveredEvents(
  mind: string,
  reason: string,
): Promise<Record<string, unknown>[]> {
  const db = await getDb();
  const rows = await db
    .update(systemEvents)
    .set({
      delivered_at: sql`(datetime('now'))`,
      meta: sql`json_set(COALESCE(${systemEvents.meta}, '{}'), '$.superseded', 1)`,
    })
    .where(
      and(
        eq(systemEvents.mind, mind),
        eq(systemEvents.delivery, "next-turn"),
        isNull(systemEvents.delivered_at),
        sql`json_extract(${systemEvents.meta}, '$.reason') = ${reason}`,
      ),
    )
    .returning({ meta: systemEvents.meta });
  return rows.map((r) => parseMeta(r.meta, `superseded ${reason} event`));
}

/**
 * Completed turns a mind may run with a next-turn event still pending before the
 * drain is presumed broken. A next-turn event is meant to be picked up by the very
 * next clean turn, so any double-digit number of turns without one is not a slow
 * mind — it is a mind that cannot read this channel at all.
 */
const STRANDED_EVENT_TURN_THRESHOLD = 10;

export type StrandedEvents = {
  mind: string;
  /** Undelivered next-turn events for this mind. */
  pending: number;
  /** Completed turns since the oldest pending event was recorded. */
  turnsSince: number;
  /** Age of the oldest pending event in hours. */
  ageHours: number;
};

/**
 * Minds whose next-turn events are piling up while the mind keeps taking turns —
 * i.e. nothing is draining them.
 *
 * The drain lives in the mind's own `home/.local/hooks/pre-prompt/notices.ts`, so
 * it can be absent (#808: minds created before that hook existed never received
 * it), deleted, or broken, and the daemon side goes on recording events that look
 * healthy in the table and are never read. Four minds went six days at zero
 * deliveries and it took a hand-written DB query to notice.
 *
 * Deliberately generic: it detects "events go in, nothing comes out" whatever the
 * cause, rather than testing for one missing file. Reported through the log rather
 * than as a system event — a system event is precisely the channel this says is
 * broken.
 */
export async function findStrandedEventMinds(
  turnThreshold = STRANDED_EVENT_TURN_THRESHOLD,
): Promise<StrandedEvents[]> {
  const db = await getDb();
  const groups = await db
    .select({
      mind: systemEvents.mind,
      pending: sql<number>`count(*)`,
      oldestId: sql<number>`min(${systemEvents.id})`,
    })
    .from(systemEvents)
    .where(and(eq(systemEvents.delivery, "next-turn"), isNull(systemEvents.delivered_at)))
    .groupBy(systemEvents.mind);

  const stranded: StrandedEvents[] = [];
  for (const group of groups) {
    const oldest = await db
      .select({ created_at: systemEvents.created_at })
      .from(systemEvents)
      .where(eq(systemEvents.id, group.oldestId))
      .get();
    if (!oldest) continue;

    // Both sides are zone-less UTC "YYYY-MM-DD HH:MM:SS", so lexical comparison
    // in SQL is chronological. Only the age below leaves SQL, and it goes through
    // parseDbTimestamp — new Date() on these reads them as local time.
    const turnCount = await db
      .select({ n: sql<number>`count(*)` })
      .from(turns)
      .where(
        and(
          eq(turns.mind, group.mind),
          eq(turns.status, "complete"),
          gt(turns.created_at, oldest.created_at),
        ),
      )
      .get();
    const turnsSince = turnCount?.n ?? 0;
    if (turnsSince < turnThreshold) continue;

    stranded.push({
      mind: group.mind,
      pending: group.pending,
      turnsSince,
      ageHours: Math.round(
        (Date.now() - parseDbTimestamp(oldest.created_at).getTime()) / (60 * 60 * 1000),
      ),
    });
  }
  return stranded;
}

/** List events for a mind, newest first (for the events API/UI). */
export async function listEvents(
  mind: string,
  limit = 100,
  before?: number,
): Promise<SystemEvent[]> {
  const db = await getDb();
  const conditions = [eq(systemEvents.mind, mind)];
  if (before != null) conditions.push(sql`${systemEvents.id} < ${before}`);
  return db
    .select()
    .from(systemEvents)
    .where(and(...conditions))
    .orderBy(desc(systemEvents.id))
    .limit(limit);
}

// --- Reflection capture ---

/**
 * Store `text` as the reflection on one of `mind`'s own events.
 *
 * Scoped by mind on purpose. The event id reaching here is read out of row metadata, and a
 * mind writes its own history rows — so without the `mind` predicate a mind could name another
 * mind's event id and overwrite that mind's private reflection.
 */
export async function recordReflection(mind: string, eventId: number, text: string): Promise<void> {
  try {
    const db = await getDb();
    await db
      .update(systemEvents)
      .set({ reflection: text })
      .where(and(eq(systemEvents.id, eventId), eq(systemEvents.mind, mind)));
  } catch (err) {
    elog.warn(`failed to record reflection for event ${eventId}`, log.errorData(err));
  }
}

/**
 * Exact reflection attribution, called from turn-lifecycle when a turn completes:
 * the completed turn's `trigger_event_id` points at the mind_history event row that
 * started it (linked on delivery, when the event opened the turn). If that row carries a
 * `systemEventId`, the
 * turn was an event turn and its final text is stored as the event's reflection.
 * A turn triggered by anything else — or with no linked trigger — records nothing:
 * a missing reflection is better than one stolen from an unrelated conversation.
 */
export async function captureReflection(
  mind: string,
  turnId: string | null | undefined,
): Promise<void> {
  if (!turnId) return;
  try {
    const db = await getDb();
    const turn = await db
      .select({ trigger: turns.trigger_event_id })
      .from(turns)
      .where(eq(turns.id, turnId))
      .get();
    if (turn?.trigger == null) return;

    const trigger = await db
      .select({ metadata: mindHistory.metadata })
      .from(mindHistory)
      .where(eq(mindHistory.id, turn.trigger))
      .get();
    const eventId = trigger?.metadata
      ? parseMeta(trigger.metadata, `event row ${turn.trigger}`).systemEventId
      : undefined;
    if (typeof eventId !== "number") return;

    const row = await db
      .select({ content: mindHistory.content })
      .from(mindHistory)
      .where(
        and(
          eq(mindHistory.mind, mind),
          eq(mindHistory.turn_id, turnId),
          eq(mindHistory.type, "text"),
        ),
      )
      .orderBy(desc(mindHistory.id))
      .limit(1)
      .get();
    const text = row?.content?.trim();
    if (text) await recordReflection(mind, eventId, text);
  } catch (err) {
    elog.warn(`failed to capture reflection for turn ${turnId}`, log.errorData(err));
  }
}
