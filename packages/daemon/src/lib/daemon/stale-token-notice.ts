import { MIND_LEVEL_THREAD, recordNotice } from "../chat/system-events.js";
import { findMind } from "../mind/registry.js";
import log from "../util/logger.js";
import { forgetRevokedToken, revokedTokenOwner } from "./mind-tokens.js";

/**
 * Tell a mind, once, that something is calling volute with a token from an earlier
 * run of it (#1448) — the OS-crontab script that saved `VOLUTE_MIND_TOKEN` and has
 * done nothing since the mind's next restart.
 *
 * Twice bounded, because whoever presents the token picks the mind that hears about
 * it: each revoked token raises at most one notice (it is forgotten once noticed), and
 * a mind hears at most one such notice a day. Presenting another mind's old token
 * therefore costs that mind one notice — and holding it means the token already
 * leaked, which the mind is better off knowing. The caller learns nothing: the 401 it
 * gets is the same as for any unknown token.
 */
const slog = log.child("stale-token");
const NOTICE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const lastNoticed = new Map<string, number>();

export async function noticeStaleToken(token: string, method: string, path: string): Promise<void> {
  const owner = revokedTokenOwner(token);
  if (!owner) return;
  const entry = await findMind(owner);
  if (!entry) {
    // Deleted, or a variant since joined: nobody is left to tell.
    forgetRevokedToken(token);
    return;
  }
  const mind = entry.parent ?? owner;
  const now = Date.now();
  const last = lastNoticed.get(mind);
  if (last !== undefined && now - last < NOTICE_INTERVAL_MS) return;
  // Claimed before the await, so a burst of requests raises one notice, not several.
  lastNoticed.set(mind, now);

  // The path is the mind's best clue to which script it is. It is the caller's text in
  // a daemon-voiced notice, so it keeps only the characters a route path uses.
  const request =
    `${method.replace(/[^A-Z]/g, "")} ${path.replace(/[^A-Za-z0-9/._~%-]/g, "")}`.slice(0, 160);
  const id = await recordNotice({
    mind,
    thread: MIND_LEVEL_THREAD,
    kind: "stale_token",
    reason: "revoked_token",
    detail:
      `Something called volute with your token from an earlier run (\`${request}\`), and the daemon refused it. ` +
      "Your token lasts only until you restart, so one saved for later (in a file, or for an OS crontab job) stops working, " +
      "and whatever uses it has been failing since. " +
      'To run a script on a schedule, use `volute clock add --id <name> --cron "..." --script "..."`: every run gets a fresh token, ' +
      "it keeps running while you sleep, and a script that succeeds and prints nothing doesn't start a turn. " +
      "You won't hear about this token again.",
  });
  if (id == null) {
    // Not recorded: let a later request try again rather than losing the only notice.
    lastNoticed.delete(mind);
    slog.warn(`could not record the stale-token notice for ${mind}`);
    return;
  }
  forgetRevokedToken(token);
}

/** Test seam: forget the per-mind rate limit. */
export function resetStaleTokenNoticesForTest(): void {
  lastNoticed.clear();
}
