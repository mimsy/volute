import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";

/**
 * What the CLI says when a mind's script can't authenticate (#1448). Both cases are
 * a script run outside the daemon — typically from the mind's own OS crontab — and
 * both have the same answer, so both name it.
 */
const SCHEDULE_ADVICE = [
  "To run a script on a schedule, use:",
  '  volute clock add --id <name> --cron "..." --script "..."',
  "Every run gets a fresh token, it keeps running while you sleep, and a script that succeeds and prints nothing doesn't start a turn.",
];

/** The daemon refused the `VOLUTE_MIND_TOKEN` this process was given. */
export function staleMindTokenMessage(): string {
  return [
    "The daemon refused this VOLUTE_MIND_TOKEN: it is no longer valid (usually because it is from an earlier run).",
    "A mind's token ends when the mind restarts, and a scheduled script's when its run ends, so a token saved for later stops working.",
    ...SCHEDULE_ADVICE,
  ].join("\n");
}

/**
 * The mind whose home this is, when the CLI runs with its home directory set to a
 * mind's `home/` — as cron sets it for a mind's own OS user under user isolation,
 * whose passwd home is `<mindDir>/home`. Read from the filesystem because cron's
 * environment carries nothing else (not even `VOLUTE_USER_PREFIX`).
 */
export function mindHomeOwner(home: string = safeHomedir()): string | null {
  if (!home) return null;
  const isMindHome =
    existsSync(resolve(home, ".config", "volute.json")) && existsSync(resolve(home, "..", ".mind"));
  return isMindHome ? basename(dirname(resolve(home))) : null;
}

/**
 * A mind's script run outside any of its runs (an OS crontab job), without the
 * `VOLUTE_*` env a run is given or with only part of it — said plainly, instead of
 * "not set up", "run volute login", or "try sudo", none of which a mind can act on.
 */
export function outsideRunMessage(mind: string | null): string {
  const who = mind ? `${mind}'s` : "a mind's";
  return [
    `volute can't reach the daemon from here: this looks like ${who} script running outside any of its runs (an OS crontab job, for instance), without the VOLUTE_* variables a run is given.`,
    "They can't be saved for later either: a token stops working when the run it was issued for ends.",
    ...SCHEDULE_ADVICE,
  ].join("\n");
}

function safeHomedir(): string {
  try {
    return homedir();
  } catch {
    return "";
  }
}
