// Cross-session activity — shows what happened in other sessions since last check.
// Uses the daemon history API. Customize or remove this hook as you like.

const input = await new Promise<string>((resolve) => {
  let data = "";
  process.stdin.on("data", (chunk) => {
    data += chunk;
  });
  process.stdin.on("end", () => resolve(data));
});

const { VOLUTE_DAEMON_PORT, VOLUTE_MIND_TOKEN, VOLUTE_MIND } = process.env;
if (!VOLUTE_DAEMON_PORT || !VOLUTE_MIND_TOKEN || !VOLUTE_MIND) {
  console.log("{}");
  process.exit(0);
}

let session = "";
try {
  session = JSON.parse(input).session ?? "";
} catch {}

// A failure says so in your context, so a missing channel never reads as a quiet one
// ("{}" once hid one for weeks, #938). The fetch gets at most half the hook's budget,
// leaving the rest for tsx to start, so a slow daemon is reported rather than killed.
const hookBudget = Number(process.env.VOLUTE_HOOK_TIMEOUT_MS) || 15000;
function skipped(why: string): void {
  console.error(`cross-session activity failed: ${why}`);
  console.log(
    JSON.stringify({
      additionalContext:
        `⚠ [other sessions] SKIPPED this turn — ${why}. What happened in your other ` +
        "sessions isn't shown. A missing channel, not a quiet one.",
    }),
  );
}

try {
  const res = await fetch(
    `http://127.0.0.1:${VOLUTE_DAEMON_PORT}/api/v1/minds/${VOLUTE_MIND}/history/cross-session?session=${encodeURIComponent(session)}`,
    {
      headers: { Authorization: `Bearer ${VOLUTE_MIND_TOKEN}` },
      signal: AbortSignal.timeout(Math.min(8000, hookBudget / 2)),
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
