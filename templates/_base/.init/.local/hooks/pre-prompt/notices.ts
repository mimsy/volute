// Failure notices — surfaces failures (auth, rate-limit, overloaded, network, crash,
// budget) that happened in this session while you couldn't respond, on your next turn.
// The daemon records them; this hook whispers them in. Customize or remove as you like.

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
let messageId = "";
try {
  const parsed = JSON.parse(input);
  session = parsed.session ?? "";
  // The delivery this prompt answers: the daemon marks what this drains delivered only
  // when that turn ends cleanly.
  messageId = parsed.messageId ?? "";
} catch {}

if (!session) {
  console.log("{}");
  process.exit(0);
}

// A failed drain says so in your context, so a missing channel never reads as a quiet
// one — printing "{}" here once hid a stale path's 404 for weeks (#938).
//
// Unlike the other pre-prompt hooks, this request has no timeout of its own: the daemon
// counts what it drains as delivered to this turn, so walking away from a slow answer
// could drop notices that were drained but never read. A drain that outlasts the hook's
// budget is killed, and the hook loader tells you that in-band instead.
function skipped(why: string): void {
  console.error(`notices drain failed: ${why}`);
  console.log(
    JSON.stringify({
      additionalContext:
        `⚠ [notices] SKIPPED this turn — ${why}. Any notices waiting for you are held ` +
        "until this works. A missing channel, not a quiet one.",
    }),
  );
}

try {
  const res = await fetch(
    `http://127.0.0.1:${VOLUTE_DAEMON_PORT}/api/v1/minds/${VOLUTE_MIND}/history/notices?session=${encodeURIComponent(session)}${messageId ? `&messageId=${encodeURIComponent(messageId)}` : ""}`,
    { headers: { Authorization: `Bearer ${VOLUTE_MIND_TOKEN}` } },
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
