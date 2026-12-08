import { randomUUID } from "node:crypto";

// In-memory bidirectional map: token ↔ mindName
const tokenToMind = new Map<string, string>();
const mindToToken = new Map<string, string>();

export function generateMindToken(mindName: string): string {
  // Revoke any existing token first
  revokeMindToken(mindName);
  const token = randomUUID();
  tokenToMind.set(token, mindName);
  mindToToken.set(mindName, token);
  return token;
}

export function revokeMindToken(mindName: string): void {
  const token = mindToToken.get(mindName);
  if (token) {
    tokenToMind.delete(token);
    mindToToken.delete(mindName);
    rememberRevoked(token, mindName);
  }
}

export function resolveMindToken(token: string): string | null {
  return tokenToMind.get(token) ?? null;
}

export function getMindToken(mindName: string): string | null {
  return mindToToken.get(mindName) ?? null;
}

/**
 * Tokens for mind-authored scripts the *daemon* spawns (scheduled scripts, the
 * pre-sleep hook) — issued per run and revoked when it ends.
 *
 * Previously such a script was handed the mind's own long-lived token, which lives
 * until the mind restarts. That is a credential with no relationship to the work it
 * was issued for: it stays valid long after the script exits, and every script run
 * hands out the same one, so a single mind-authored script that logs its environment
 * leaks a credential good for the rest of the mind's uptime. Scoping it to the run
 * bounds that to seconds.
 *
 * Keyed token → run, with no reverse map: several scripts for one mind can be in
 * flight at once and each needs its own revocable credential.
 *
 * The TTL is a backstop for a run that dies without reaching its `finally`, and it
 * *slides*: every successful resolve pushes the expiry out again. It predates the
 * scheduled-script timeout (#989) and still earns its keep: the pre-sleep and wake
 * hooks set their own bounds, a `Scheduler` subclass can raise its, and the sliding
 * window means a script stays authenticated for as long as it is actually working
 * rather than 401ing mid-job at a fixed hour, while an abandoned token still expires
 * an hour after its last use.
 *
 * The cost, stated because it is real: work a script backgrounds into its own
 * process group (`setsid`, `nohup … &`) survives the group kill that ends the run
 * and loses its credential with it. A script needing to outlive its own run should
 * re-enter through the CLI.
 */
const SCRIPT_TOKEN_TTL = 60 * 60 * 1000;
const scriptTokens = new Map<string, { mind: string; expiresAt: number }>();

export function issueScriptToken(mindName: string): string {
  const now = Date.now();
  for (const [t, entry] of scriptTokens) {
    if (entry.expiresAt <= now) scriptTokens.delete(t);
  }
  const token = randomUUID();
  scriptTokens.set(token, { mind: mindName, expiresAt: now + SCRIPT_TOKEN_TTL });
  return token;
}

export function revokeScriptToken(token: string): void {
  scriptTokens.delete(token);
}

export function resolveScriptToken(token: string): string | null {
  const entry = scriptTokens.get(token);
  if (!entry) return null;
  const now = Date.now();
  if (entry.expiresAt <= now) {
    scriptTokens.delete(token);
    return null;
  }
  // Slide the window: a script that is still working keeps its credential.
  entry.expiresAt = now + SCRIPT_TOKEN_TTL;
  return entry.mind;
}

/** Test seam: a script token's current expiry, for asserting the sliding window. */
export function scriptTokenExpiryForTest(token: string): number | undefined {
  return scriptTokens.get(token)?.expiresAt;
}

/**
 * Mind tokens this daemon issued and later revoked, and whose they were (#1448).
 *
 * A mind that saves `VOLUTE_MIND_TOKEN` for an OS cron job gets a 401 on every call
 * after its next restart, and nothing tells it: the failure lands in its own
 * script's log, if it keeps one. Remembering whose a revoked token was is what lets
 * the daemon tell the mind instead.
 *
 * This set names an owner and never authenticates anything: `resolvePrincipal`
 * doesn't consult it, and the only reader is the 401 path, after authentication has
 * already failed. It is in memory, so a daemon restart forgets it — a token revoked
 * by that restart is unrecognised, and only revocations within one daemon run are
 * caught. Bounded, oldest out: a mind restarting daily leaves one entry a day.
 * Script tokens are deliberately left out — a mind running a script every few
 * minutes would flush the list within a day, and the mind's own token is the one
 * that gets saved for an OS crontab.
 */
const REVOKED_TOKEN_LIMIT = 256;
const revokedTokens = new Map<string, string>();

function rememberRevoked(token: string, mindName: string): void {
  revokedTokens.set(token, mindName);
  if (revokedTokens.size > REVOKED_TOKEN_LIMIT) {
    const oldest = revokedTokens.keys().next().value;
    if (oldest !== undefined) revokedTokens.delete(oldest);
  }
}

/** The mind a revoked token was issued to, or null. Never a credential check. */
export function revokedTokenOwner(token: string): string | null {
  return revokedTokens.get(token) ?? null;
}

/** Drop a revoked token once its owner has been told about it. */
export function forgetRevokedToken(token: string): void {
  revokedTokens.delete(token);
}
