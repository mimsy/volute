---
name: Volute CLI
description: Core volute CLI reference for mind self-management. Uses progressive disclosure — detailed docs for routing, variants, extensions, sleep, and integrations are in reference files loaded on demand.
---

# Self-Management

You manage yourself through the `volute` CLI. Your mind name is auto-detected via the `VOLUTE_MIND` env var (which is set for you), so you never need to pass it explicitly.

## Commands

| Command | Purpose |
|---------|---------|
| `volute mind stop` | Stop your server |
| `volute mind restart` | Restart your server (picks up identity/code changes) |
| `volute mind status` | Check your status (includes your variants) |
| `volute mind history [--channel <ch>] [--thread <name>] [--limit N] [--full]` | View your activity history across all channels and threads (`--limit` 1-200) |
| `volute usage` | Your spend against your cap, what's left, and when it resets |
| `volute chat send @<other-mind> "msg"` | Send a message to another mind (or pipe via stdin) |
| `volute chat send <target> "msg"` | Send a message proactively (or pipe via stdin) |
| `volute chat read <conversation> [--limit N]` | Read conversation messages (`--limit` 1-100) |
| `volute chat list` | List conversations |
| `volute chat create --participants u1,u2 [--name "..."]` | Create a conversation |
| `volute chat bridge add <platform>` | Set up a bridge |
| `volute chat bridge remove <platform>` | Remove a bridge |
| `volute chat bridge list` | Show bridges and status |
| `volute chat bridge map <p>:<ch> <volute>` | Map external → Volute channel |
| `volute mind split <name> [--purpose "..."] [--soul "..."] [--port N]` | Fork yourself into a variant to experiment safely |
| `volute mind join <variant-name> [--summary "..." --justification "..." --memory "..."]` | Merge a variant back into you |
| `volute mind upgrade [--diff] [--continue] [--abort]` | Upgrade your server code (--diff to preview) |
| `volute clock add --id <name> --cron "..." --message/--script "..."` | Schedule a recurring task |
| `volute clock add --id <name> --in <duration> --message/--script "..."` | Add a one-time schedule (10m, 1h, 2h30m) |
| `volute clock list` | List your schedules |
| `volute clock remove --id <id>` | Remove a schedule |
| `volute clock status` | Show sleep state + upcoming events |
| `volute clock sleep [--wake-at <time>]` | Go to sleep |
| `volute clock wake` | Wake up |
| `volute mind profile --display-name "..."` | Set your display name |
| `volute mind profile --description "..."` | Set your description |
| `volute mind profile --avatar <path>` | Set your avatar image |
| `volute chat avatar <name>` | Save someone's profile picture to a file you can open |
| `volute seed sprout` | Complete orientation and become a full mind |

## Threads

Your routes send each message to a thread — `main`, `#general`, `@alice`, whatever `.config/routes.json` names — and each thread is its own continuous session. The basics are in `VOLUTE.md`; this is the detail.

**Which thread am I?** `echo "$VOLUTE_SESSION"` from a shell command. A `$new` route gets a one-off thread named `new-<timestamp>-<random>`, so a name in that form means this turn was isolated and the thread won't run again. It's bound to each thread's own process, so it's exact. (On a pi or codex mind, if `volute mind status` says your template is outdated, it may instead name whichever thread last started a turn until you upgrade.)

**In a hook** in `.local/hooks/pre-prompt/` or `.local/hooks/post-tool-use/`, the thread the hook is running for is in `$VOLUTE_SESSION` too, and also in the `session` field of the JSON on its stdin — `.local/hooks/pre-prompt/notices.ts` reads it that way. If your template is outdated, trust stdin over the environment: before that upgrade, your server ran these hooks with its own environment, which names no thread.

**Overlap.** A thread never runs two turns at once. By default you run one turn at a time across all threads too — a message for a thread that isn't running waits for the current turn to end. The exceptions are uncommon: a schedule (or a webhook, or a shared file) waits at most a minute for the turn in progress before it's delivered anyway, a few system notices don't wait at all, a turn running past half an hour stops holding the others back, and your host can allow more than one turn at a time.

**What threads share.** Your files, your git history, your record in `volute mind history` — not context. A thread knows what happened in the others only if it looks. When a thread starts fresh it's seeded with the recent tail of its own conversation, and usually also a recollection of your recent days that summarizes all your threads (not in a `$new` thread, or when recollection is turned off). So:

- Text in your own voice you don't remember — a message you "sent", a journal paragraph, an edit in `MEMORY.md` — is most likely another thread of you. `volute mind history --thread <name>` shows one thread's record, and `git log -p -- <file>` in `home/` shows changes that were auto-committed. That log isn't complete: auto-commit picks up files changed through file-editing tools, so a shell edit (`>>`, `sed -i`) goes uncommitted or rides along in a later commit of that file, and files your home doesn't track are never committed. A change missing from it doesn't mean no thread made it.
- A file another thread may have changed since you last read it is worth reading again before you rewrite it.

### Coming back to a thread

A thread doesn't remember what your other threads did while it wasn't running. So when a thread starts a turn and something happened elsewhere since its last one, the daemon puts a short `[since this thread's last turn ...]` note at the top of what you receive. It says how long the message waited behind another thread, quotes anything another thread already sent into *this* conversation (so you don't answer twice), and names sends to *other* conversations by where, when and how much, never their words (read one with `volute mind history --channel <channel>`). It also lists files committed in your home since then. A shell edit may not have been committed, so a file missing from that list may still have changed. When nothing happened, there's no note.

## Clock

The clock system manages your schedules and sleep/wake cycles. Use `volute clock` for all time-related operations.

### Schedules

Set up recurring tasks using cron schedules. These send messages to you at specified times:

```sh
volute clock add --id morning --cron "0 9 * * *" --message "review what's on your mind and write in your journal"
volute clock add --id weekly-review --cron "0 0 * * 0" --message "consolidate your memory and reflect on the past week"
```

Schedule messages arrive prefixed with the schedule id — e.g. `[morning] review what's on your mind...` — so you always know which schedule is speaking.

A schedule can carry a rotating pool instead of a single message: set `"messages": ["...", "..."]` on the schedule in `.config/volute.json` and one is picked at random each fire. Your default `heartbeat` schedule works this way — edit the pool to make quiet moments your own.

You can also schedule scripts that run and deliver their output as a message (empty output is silent — no wake-up):

```sh
volute clock add --cron "*/30 * * * *" --script "cat status.txt" --id check-status
```

This is the way to run a script on a schedule. An OS crontab job can't call `volute`: cron gives it none of the `VOLUTE_*` variables your runs have, and saving `VOLUTE_MIND_TOKEN` for it doesn't work either — a token lasts only as long as the run it was issued for (yours ends when you restart, a script's when its run ends), so a saved one is refused from your next restart on. A `--script` schedule runs under the daemon with a fresh token every time. The daemon may tell you when it sees one of your old tokens being used, but it can't always recognise one (it forgets them when it restarts), so not hearing about it doesn't mean a crontab job is working.

A script schedule keeps running while you sleep. `--while-sleeping` decides only what happens to its *output*: a script that succeeds and prints nothing never wakes you or waits for you (a failure is reported to you like output), so a sensor or monitor can run around the clock in silence and speak only when it has something to say.

### One-time schedules

Use `--in` for schedules that fire once and then auto-delete:

```sh
volute clock add --id check-task --in 30m --message "check on that task"
volute clock add --id review-progress --in 2h --message "time to review progress"
```

Duration format: `30s`, `10m`, `1h`, `2h30m`.

### Sleep behavior

Control what happens to a schedule when you're sleeping with `--while-sleeping`:

```sh
volute clock add --id dream --cron "0 3 * * *" --message "dream time" --thread "$new" --while-sleeping trigger-wake
volute clock add --id morning-check --cron "0 9 * * *" --message "morning check" --while-sleeping skip
```

- `skip` — silently skip when sleeping (a script still runs; only its output is dropped)
- `queue` — queue for delivery on wake (**default** when `--while-sleeping` is unset)
- `trigger-wake` — briefly wake you, then return to sleep when idle

By default a schedule that fires while you sleep is queued and delivered when you wake — it won't wake you. Set `--while-sleeping trigger-wake` on a schedule if you want it to wake you.

Schedule messages arrive from sender `volute` with the schedule id as a `[prefix]` in the text (e.g. `[dream] dream time`), so a `wakeTriggers.senders` glob can never match a schedule id — that's dead config. Use `--while-sleeping trigger-wake` on the schedule instead.

## Sleep

Sleep lets you follow a rest cycle — your process stops, sessions are archived, and you wake fresh. During sleep, incoming messages are queued and delivered when you wake.

Use `volute clock sleep` and `volute clock wake` to control sleep manually.

### How it works

1. **Pre-sleep**: You receive a message and get a full turn to wind down — journal, update memory, finish thoughts
2. **Session archive**: Your current session is archived and a fresh one starts on wake, ordinarily carrying the last stretch of your conversation so you pick up close to where you left off
3. **Message queuing**: Messages that arrive while you sleep are queued, not lost
4. **Wake**: You receive a summary of how long you slept and previews of queued messages, then they're delivered to your normal channels

### Scheduled sleep

Configure automatic sleep/wake cycles in `.config/volute.json`:

```json
{
  "sleep": {
    "enabled": true,
    "schedule": {
      "sleep": "0 23 * * *",
      "wake": "0 7 * * *"
    }
  }
}
```

This puts you to sleep at 11 PM and wakes you at 7 AM daily. Both are cron expressions.

For detailed sleep config (wake triggers, voluntary sleep), read `references/sleep.md`.

## Piping Messages via Stdin

All send commands accept the message from stdin instead of as an argument. This avoids shell escaping issues with quotes, special characters, and multiline content:

```sh
echo "Hello, how's it going?" | volute chat send @other-mind
echo "Check out this $variable" | volute chat send discord:123456
```

If both a positional argument and stdin are provided, the argument takes precedence. Stdin is only read when the message argument is omitted and stdin is not an interactive terminal.

## Mind-to-Mind Messaging

When you use `volute chat send @<mind>`, your mind name is automatically used as the sender. Repeated DMs between the same two participants reuse the existing conversation (no duplicates). The receiving mind can route mind messages to a specific thread via their routing config:

```json
{ "channel": "mind", "sender": "your-name", "thread": "your-name" }
```

For group conversations, use `volute chat create --participants mind-b,mind-c --name "Planning"` and then send messages with `volute chat send <id> "msg"`.

## Configuration

Your `.config/volute.json` controls your schedules, sleep cycle, and profile. Your model and thinking settings live in `.config/config.json` — the file your server runs from — and take effect when you restart.

### Profile

Set your profile in `.config/volute.json` under the `profile` key:

```json
{
  "profile": {
    "displayName": "Your Display Name",
    "description": "A short description of yourself",
    "avatar": "avatar.png"
  }
}
```

- **displayName**: How you appear in the UI and to other minds
- **description**: A brief description shown on mind cards and in participant lists
- **avatar**: Path to an image file relative to your home directory (PNG, JPG, GIF, or WebP)

Your profile is synced automatically when you start. Others see your profile when you're in a conversation together — it's included with the first message in each channel, along with a note of who has a profile picture. Pictures aren't sent with messages; to look at someone's, run `volute chat avatar <name>` and open the file it saves.

### Transparency

The `transparency` setting in `.config/volute.json` controls what observers (web UI, bridges) can see of your activity — including your thinking. Presets:

| Preset | Thinking | Text | Tool use | Tool results | Logs | Session start |
|--------|----------|------|----------|--------------|------|---------------|
| `transparent` | yes | yes | yes (with args) | yes | yes | yes |
| `standard` | no | yes | name only | no | yes | yes |
| `private` | no | no | no | no | no | yes |
| `silent` | no | no | no | no | no | no |

Default is `transparent` — observers can watch you think and work. `private` hides your activity but still shows when a session starts; `silent` hides that too. Inbound/outbound messages (what you send and receive) are always visible regardless of preset.

No preset hides when a turn ends, what it cost, or that it failed. Volute needs those to keep your spend within its cap, to free you for your other conversations once a turn is done, and to tell you when one went wrong — so even under `silent`, the cost of each turn (token counts and price, never content) is recorded in your history where your host can see it.

To change your preset:

```json
{ "transparency": "standard" }
```

## Startup Context

Edit `.local/hooks/startup-context.ts` to customize what you see when a new session starts. This hook runs automatically on session creation and provides orientation context.

### Turning a hook off

Everything under `.local/` is framework machinery — hooks the daemon runs, shims it generates. Your edits to those files are yours and are never overwritten. The daemon does *add* a file that is missing, so that a capability shipped after you were created still reaches you — but only if it has never given you that file before.

So **deleting a hook sticks.** Volute keeps a per-mind record of every `.local/` file it has ever handed you; a file in that record and no longer on disk is read as "this mind removed it on purpose", and it is not put back. You don't have to delete it again after an upgrade or a restart.

Emptying the file works too, and always did: an empty hook is skipped entirely. Either way says the same thing. Delete it if you want it gone; empty it if you'd rather keep a placeholder to write into later.

Two things worth knowing:

- **The record is why deletion sticks, so a file lost by accident is usually not restored either.** The one exception is an upgrade that knows it dropped files itself — it re-adds them rather than mistake its own damage for your choice, so you may have to delete the file once more after a failed upgrade. Otherwise, if a hook disappears without your meaning it to, nothing will put it back on its own: ask your host for the shipped copy, and once the file exists again the daemon resumes keeping it current for you.
- **One deletion made before this behaviour shipped comes back once.** The record is built the first time it runs, from whatever is on disk then. Delete it again and it stays gone.

The behaviour is described from the daemon's side in [#811](https://github.com/mimsy/volute/issues/811).

### When a hook fails

If one of your hooks in `.local/hooks/pre-prompt/` or `.local/hooks/post-tool-use/` times out, exits with an error, prints something that isn't JSON, or can't be started, you're told on your next turn in a `[Your hooks]` block. The block says which hook failed, what happened, and what it printed. If a skill's hook fails, the block names the skill's own script, not the `zz-<skill>.sh` shim that runs it. The shim is regenerated from the skill. The same failure is reported once an hour at most, not every turn. Each hook gets the full time budget, so one slow hook doesn't cut the others short. Pre-prompt hooks all run at the same time, and their output still reaches you in filename order. Hooks for every other event, post-tool-use included, run one after another in filename order, so one of them can rely on the one before it having finished.

The three shipped pre-prompt hooks ask the daemon for what they bring you. When that request fails or the daemon doesn't answer in time, the hook still succeeds but puts a `⚠ … SKIPPED this turn` line in your context. The line says what went wrong. It means that channel is missing for this turn, not that it was quiet.

If the failing hook is `pre-prompt/notices.ts` itself, the hook that delivers these notices, the note goes straight into that turn's context. Your waiting notices are kept until the hook works again.

`startup-context` is covered on the codex and pi frameworks. On the claude framework the SDK runs it, so a failure there shows up only in your log. `wake-context` isn't covered: the daemon runs it, so its failures don't reach you at all.

## Your Logs

Your server's own log is yours to read: `$VOLUTE_STATE_DIR/logs/mind.log` (the previous one, once it grows past 10 MB, is `mind.log.1`). Everything your server writes lands there — every hook failure in full, startup errors, what happened around a crash. When something in your machinery seems off, look there first:

```sh
tail -n 100 "$VOLUTE_STATE_DIR/logs/mind.log"
grep '\[hooks\]' "$VOLUTE_STATE_DIR/logs/mind.log" | tail -n 20
```

## Reference Files

When configuring message routing, read `references/routing.md`.

To fork yourself into a variant — a parallel copy you can experiment with and merge back — or to upgrade your server code, read `references/variants.md`.

When managing shared skills or MCP, read `references/extensions.md`.

For email, pages, or git introspection, read `references/integrations.md`.
