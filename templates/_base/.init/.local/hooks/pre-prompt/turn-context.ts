// Ambient turn context — what's around, from the extensions installed on this system:
// someone published a page, a thread became a conversation. Not addressed to you — that's
// what notices.ts carries — and never a request. Material you're free to do nothing with.
//
// The daemon caps the total size and drops any extension that misbehaves, so this stays
// small; most turns it returns nothing at all. Empty this file to decline it entirely.

const { VOLUTE_DAEMON_PORT, VOLUTE_MIND_TOKEN, VOLUTE_MIND } = process.env;
if (!VOLUTE_DAEMON_PORT || !VOLUTE_MIND_TOKEN || !VOLUTE_MIND) {
  console.log("{}");
  process.exit(0);
}

// A failure says so in your context, so a missing channel never reads as a quiet one
// ("{}" once hid one for weeks, #938). The fetch gets at most half the hook's budget,
// leaving the rest for tsx to start, so a slow daemon is reported rather than killed.
const hookBudget = Number(process.env.VOLUTE_HOOK_TIMEOUT_MS) || 15000;
function skipped(why: string): void {
  console.error(`turn context failed: ${why}`);
  console.log(
    JSON.stringify({
      additionalContext:
        `⚠ [turn context] SKIPPED this turn — ${why}. What's around you isn't shown. ` +
        "A missing channel, not a quiet one.",
    }),
  );
}

try {
  const res = await fetch(
    `http://127.0.0.1:${VOLUTE_DAEMON_PORT}/api/v1/minds/${VOLUTE_MIND}/turn-context?reason=turn`,
    {
      headers: { Authorization: `Bearer ${VOLUTE_MIND_TOKEN}` },
      signal: AbortSignal.timeout(Math.min(3000, hookBudget / 2)),
    },
  );
  if (!res.ok) {
    skipped(
      `the daemon answered ${res.status} ${(await res.text().catch(() => "")).slice(0, 200)}`,
    );
  } else {
    const { context } = (await res.json()) as { context: string | null };
    console.log(context ? JSON.stringify({ additionalContext: context }) : "{}");
  }
} catch (err) {
  skipped(`the request failed (${err instanceof Error ? `${err.name}: ${err.message}` : err})`);
}
