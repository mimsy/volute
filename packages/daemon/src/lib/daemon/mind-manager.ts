import { type ChildProcess, execFile, type SpawnOptions, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";
import { getAiConfig, getCustomModels, resolveApiKey } from "../ai-service.js";
import { resolveMindBaseDir } from "../antigravity-catalog.js";
import { deliverEvent, MIND_LEVEL_THREAD, recordNotice } from "../chat/system-events.js";
import { loadMergedEnv } from "../config/env.js";
import { getSystemName, readGlobalConfig } from "../config/setup.js";
import {
  chownMindDir,
  isIsolationEnabled,
  lockPrivateSubtrees,
  mindFileOwner,
  wrapForIsolation,
} from "../mind/isolation.js";
import { readMindFile, writeMindFile } from "../mind/mind-file-write.js";
import {
  findMind,
  getBaseName,
  isSpiritName,
  mindDir,
  mindTmpDir,
  mindTmpEnv,
  setMindRunning,
  stateDir,
  voluteSystemDir,
} from "../mind/registry.js";
import { isSandboxEnabled, wrapForSandbox } from "../mind/sandbox.js";
import { prepareMindTmp } from "../mind/tmp-reaper.js";
import { sandboxedToolchainBin } from "../mind/toolchain.js";
import { syncMindZshenv, wantsDaemonZshenv } from "../mind/zshenv.js";
import { getPrompt } from "../prompts.js";
import { refuseUnresolvedPiModel } from "../unresolved-models.js";
import { exec } from "../util/exec.js";
import { checkHealth } from "../util/health.js";
import { clearJsonMap, loadJsonMap, saveJsonMap } from "../util/json-state.js";
import log from "../util/logger.js";
import { buildMindBaseEnv, type IsolationMode } from "../util/mind-env.js";
import { resolveWithinBase } from "../util/paths.js";
import { isRunuser, killRemainder, stopGroup } from "../util/process-group.js";
import { type ProcessIdentity, processIdentity } from "../util/process-identity.js";
import { RotatingLog } from "../util/rotating-log.js";
import { ownerMarkReader, sweepMindProcesses } from "../util/uid-sweep.js";
import { syncSystemAntigravityAuthToMind } from "./antigravity-auth.js";
import { markCredentialDegraded, noteCredentialHealthy } from "./credential-recovery.js";
import { injectPiProviderCredentials, writeClaudeCredentials } from "./credential-sync.js";
import { ManagerNotReadyError } from "./manager-not-ready.js";
import { generateMindToken, revokeMindToken } from "./mind-tokens.js";
import {
  clearPendingContext,
  setPendingContext as persistPendingContext,
  readPendingContext,
} from "./pending-context.js";
import { RestartTracker } from "./restart-tracker.js";
import { DEFAULT_SPEND_PERIOD_MINUTES, getSpendBudget } from "./spend-budget.js";
import { clearMind as clearTurnState, summarizeOrphanedTurns } from "./turn-tracker.js";

const mlog = log.child("minds");

const execFileAsync = promisify(execFile);

/**
 * The mind's own spend cap, as environment variables it can read.
 *
 * A mind currently meets its economics only as constraint — a notice at 80%, a
 * hold at 100%. These let it see the shape of the thing before it hits it, which
 * is the difference between a budget and a trapdoor: a mind that knows what it
 * has left can finish a thought, journal, or compact on purpose.
 *
 * With no cap set, both keys are explicitly `undefined` rather than omitted. The
 * spread lands after `loadMergedEnv()`, so omitting them would let a stale
 * `VOLUTE_SPEND_CAP` in the mind's or the shared `env.json` survive into the child
 * — and a mind must not be handed a limit that isn't there. An env var naming a
 * number nothing enforces is worse than silence.
 *
 * The period is always written alongside the amount, defaulted explicitly, so the
 * value is readable without knowing Volute's defaults.
 *
 * This is a snapshot taken at spawn: a cap changed mid-run leaves it stale, which
 * is why the startup line points at `volute usage` for the live figure.
 */
export function spendCapEnv(
  usage: { capUsd: number; periodMinutes: number } | null,
): Record<string, string | undefined> {
  if (!usage || usage.capUsd <= 0) {
    return { VOLUTE_SPEND_CAP: undefined, VOLUTE_SPEND_CAP_PERIOD_MINUTES: undefined };
  }
  return {
    VOLUTE_SPEND_CAP: String(usage.capUsd),
    VOLUTE_SPEND_CAP_PERIOD_MINUTES: String(usage.periodMinutes || DEFAULT_SPEND_PERIOD_MINUTES),
  };
}

/**
 * The live enforced cap for a mind, or null. Reads the running budget rather than
 * `volute.json` so a variant reports the cap that actually binds it (its parent's
 * bucket) instead of the copy of its parent's config sitting in its worktree.
 *
 * Tolerates an uninitialized budget — `getSpendBudget()` throws before
 * `initSpendBudget()`, and a mind starting without one simply has no cap to report.
 */
function readLiveSpendCap(baseName: string): { capUsd: number; periodMinutes: number } | null {
  try {
    return getSpendBudget().getUsage(baseName);
  } catch {
    return null;
  }
}

/**
 * Wrap a mind's server command in whatever isolation applies to *this* mind, and
 * say which one that turned out to be. The mode is read off the wrap itself rather
 * than off config, because config can say "sandbox" while the mind runs bare —
 * codex minds are exempt, and `VOLUTE_SANDBOX_OPTIONAL=1` lets a missing runtime
 * degrade — and the mind is told this mode as a fact about its world (#368).
 */
export async function wrapMindServer(
  cmd: string,
  args: string[],
  opts: { name: string; template?: string; dir: string; allowWrite: string[] },
): Promise<{ cmd: string; args: string[]; isolationMode: IsolationMode; supervised: boolean }> {
  if (isIsolationEnabled()) {
    const [wrappedCmd, wrappedArgs, supervised] = await wrapForIsolation(cmd, args, opts.name);
    return { cmd: wrappedCmd, args: wrappedArgs, isolationMode: "user", supervised };
  }
  if (isSandboxEnabled() && opts.template !== "codex" && opts.template !== "antigravity") {
    // Codex and Antigravity minds can't use @anthropic-ai/sandbox-runtime — it blocks
    // Mach IPC / language server services their binaries need. Antigravity uses its own
    // `--sandbox` flag instead when sandbox isolation is configured.
    const [wrappedCmd, wrappedArgs] = await wrapForSandbox(
      cmd,
      args,
      opts.dir,
      opts.name,
      opts.allowWrite,
    );
    // wrapForSandbox hands the command back unwrapped when it degrades.
    const isolationMode = wrappedCmd === cmd ? "none" : "sandbox";
    return { cmd: wrappedCmd, args: wrappedArgs, isolationMode, supervised: false };
  }
  return { cmd, args, isolationMode: "none", supervised: false };
}

/**
 * A pi mind's configured model, or undefined when its config has none or can't be read —
 * the template then runs its own default, which resolves. Read as root through the
 * containment helper: no link or FIFO the mind planted there is followed.
 */
async function readPiModel(
  dir: string,
  owner: Parameters<typeof readMindFile>[2]["owner"],
): Promise<string | undefined> {
  try {
    const file = await readMindFile(dir, "home/.config/config.json", { owner });
    const model: unknown = file ? JSON.parse(file.text).model : undefined;
    return typeof model === "string" && model ? model : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The full environment a mind process is spawned with.
 *
 * Extracted from `_startMind` so the *wiring* is testable, not just the pieces.
 * The pieces each had coverage while the assembly had none — deleting the
 * spend-cap spread from an inline object literal broke no test, which is the
 * shape of #808: the daemon-side half of a capability goes missing and
 * everything still looks healthy.
 *
 * Order is load-bearing. `loadMergedEnv()` comes early so a mind's own env.json
 * cannot override the identity and cap the daemon assigns below it — a mind can
 * write its own env (`volute env set --mind`), and a `VOLUTE_SPEND_CAP` planted
 * there must not outrank the real one (or survive when there is none).
 */
export function composeMindEnv(opts: {
  name: string;
  baseName: string;
  dir: string;
  port: number;
  mindToken: string;
  isolationMode: IsolationMode;
}): Record<string, string | undefined> {
  const { name, baseName, dir, port, mindToken, isolationMode } = opts;
  // Prepend mind's .local/bin to PATH for skill commands and volute wrapper
  const mindLocalBin = resolve(dir, "home", ".local", "bin");
  const toolchain = sandboxedToolchainBin(isolationMode);
  const currentPath = [toolchain, process.env.PATH ?? ""].filter(Boolean).join(":");
  return {
    ...buildMindBaseEnv(),
    ...loadMergedEnv(name),
    VOLUTE_MIND: name,
    VOLUTE_STATE_DIR: stateDir(name),
    VOLUTE_MIND_DIR: dir,
    VOLUTE_MIND_PORT: String(port),
    VOLUTE_MIND_TOKEN: mindToken,
    // Left unset when the system has no configured name — the startup-context
    // hook then skips its "This system is named X" line rather than asserting
    // a fabricated one.
    VOLUTE_SYSTEM_NAME: readGlobalConfig().name,
    // The mind's own cap, keyed by baseName because that is the bucket a variant's
    // spend is recorded against (`handleMindEvent(baseName, …)`) and the one that
    // holds it. Both keys are cleared when no cap is configured.
    ...spendCapEnv(readLiveSpendCap(baseName)),
    // The walls this mind lives inside, so its startup context can name them — an
    // EACCES at the boundary should read as physics, not as something broken
    // (#368). Always set, "none" included: after loadMergedEnv, so a value the
    // mind planted in its own env.json can't describe a cage it isn't in.
    VOLUTE_ISOLATION_MODE: isolationMode,
    // The custom models the host registered, as `provider:id`: a pi mind runs one of these
    // (priced at its cloned sibling's rates) and refuses any other id the catalog lacks.
    // After loadMergedEnv, so a mind can't widen it from its own env.json.
    VOLUTE_CUSTOM_MODELS: JSON.stringify(getCustomModels().map((c) => `${c.provider}:${c.id}`)),
    ...mindTmpEnv(dir),
    PATH: `${mindLocalBin}:${currentPath}`,
    // Strip CLAUDECODE so the Agent SDK can spawn Claude Code subprocesses
    CLAUDECODE: undefined,
  };
}

/** How long a stopping mind gets between SIGTERM and SIGKILL. */
const STOP_GRACE_MS = 5000;
/**
 * A sweep this recent makes the next one for the same mind redundant: a start just
 * after a stop, a delete just after either (#1374).
 */
const RESWEEP_AFTER_MS = 30_000;

type TrackedMind = {
  child: ChildProcess;
  port: number;
  /** The base mind it runs as: a variant shares its parent's OS user. */
  baseName: string;
  /** A supervisor (`runuser`) leads the mind's process group — see `terminateGroup`. */
  supervised: boolean;
};

/**
 * Thrown when a mind process fails to become ready during startup. Carries the
 * child's recent stderr so callers (e.g. the restart route's last-known-good
 * recovery) can surface the actual failure to the mind.
 */
export class MindStartupError extends Error {
  constructor(
    message: string,
    readonly stderr: string,
  ) {
    super(message);
    this.name = "MindStartupError";
  }
}

/**
 * Thrown when a start is asked for after `stopAll()` has begun. Distinct from
 * MindStartupError: nothing is wrong with the mind, the daemon is simply on its
 * way out and will not supervise anything new.
 */
export class DaemonShuttingDownError extends Error {
  constructor(name: string) {
    super(`Cannot start mind ${name}: the daemon is shutting down`);
    this.name = "DaemonShuttingDownError";
  }
}

/**
 * Thrown when there is nothing to start: the registry has no such mind, or its
 * directory is gone. Unlike a strained daemon, waiting will not fix it, so crash
 * recovery ends on it rather than retrying.
 */
export class MindUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MindUnavailableError";
  }
}

/**
 * Where the daemon records a mind's server for the next daemon to find (#1366): its pid,
 * start time and boot. Under the system dir, which no mind can write — a record the
 * mind could edit could aim the root daemon's signal at any process.
 */
function mindPidPath(name: string): string {
  return resolveWithinBase(resolve(voluteSystemDir(), "mind-pids"), `${name}.json`);
}

function removeMindPid(name: string): void {
  try {
    rmSync(mindPidPath(name), { force: true });
  } catch (err) {
    mlog.warn(`failed to remove the PID record for ${name}`, log.errorData(err));
  }
}

/**
 * When the mind's current server was spawned, as epoch millis: the PID record is
 * written once per spawn, so its mtime is the start. Null when there is no record.
 */
export function mindServerStartedAt(name: string): number | null {
  try {
    return statSync(mindPidPath(name)).mtimeMs;
  } catch {
    return null;
  }
}

type MindPidRecord = { pid: number; start: string; boot: string | null };

/** The record, or null when it isn't one this daemon wrote. */
function parseMindPid(text: string): MindPidRecord | null {
  try {
    const { pid, start, boot } = JSON.parse(text);
    // A pid of 0 or below would signal a whole process group, or every process.
    if (!Number.isInteger(pid) || pid <= 1) return null;
    if (typeof start !== "string" || (typeof boot !== "string" && boot !== null)) return null;
    return { pid, start, boot };
  } catch {
    return null;
  }
}

/** Whether `argv` runs a mind's `src/server.ts` with `--port <port>`. */
function runsServer(argv: string[], port: number): boolean {
  return (
    argv.some((a) => a === "src/server.ts" || a.endsWith("/src/server.ts")) &&
    argv.some((a, i) => a === "--port" && argv[i + 1] === String(port))
  );
}

/**
 * Whether the process `id` describes is this mind's server: it is the one recorded
 * (same start time, same boot), and its argv runs `src/server.ts` on this mind's port —
 * directly, behind runuser or sudo, or shell-quoted inside the one `-c` argument of the
 * sandbox's `bash -c` or bwrap wrap.
 */
export function isOurMindServer(port: number, record: MindPidRecord, id: ProcessIdentity): boolean {
  if (record.start !== id.start || (record.boot ?? null) !== (id.boot ?? null)) return false;
  if (runsServer(id.argv, port)) return true;
  return id.argv.some(
    (a, i) => id.argv[i - 1] === "-c" && runsServer(a.replace(/['"\\]/g, "").split(/\s+/), port),
  );
}

/**
 * Build the message a mind receives after a lifecycle event (restart, merge,
 * split, sprout, upgrade). The leading line comes from the prompt registry; the
 * optional Changes/Why/Context lines, a split's purpose, a merge's memory delta,
 * and a merge's farewell note are appended from the pending context. Pure and
 * exported so the stringly-typed context seam — where a mistyped key would
 * silently drop the variant's purpose, narrated memory, or parting note — is
 * testable without spawning a mind.
 */
/** Map a pending-context `type` to a lifecycle event subtype. */
function lifecycleSubtype(type: unknown): string {
  switch (type) {
    case "merge":
    case "merged":
      return "merge";
    case "split":
      return "split";
    case "sprouted":
      return "sprout";
    case "upgraded":
      return "upgrade";
    default:
      return "restart";
  }
}

export async function buildPendingContextMessage(
  name: string,
  context: Record<string, unknown>,
): Promise<string> {
  const parts: string[] = [];
  if (context.type === "merge" || context.type === "merged") {
    parts.push(await getPrompt("merge_message", { name: String(context.name ?? "") }));
  } else if (context.type === "split") {
    parts.push(await getPrompt("split_message", { name, parent: String(context.parent ?? "") }));
    if (context.purpose) parts.push(`Why you were split off: ${String(context.purpose)}`);
  } else if (context.type === "sprouted") {
    parts.push(await getPrompt("sprout_message", { system: getSystemName() }));
  } else if (context.type === "upgraded") {
    parts.push(await getPrompt("upgrade_message"));
  } else {
    parts.push(await getPrompt("restart_message"));
  }
  // An upgrade whose dependency install failed says so here, in the same message
  // that tells the mind it was upgraded — and only once the mind is actually up to
  // read it. Delivering it as its own event before the restart lost it: the POST
  // landed on the process about to be SIGTERMed, and marking it delivered took it
  // out of the pending set that start-up replay draws from (#973).
  if (context.depsFailure) parts.push(`\n${String(context.depsFailure)}`);
  // A later install finished what the upgrade's could not (deps-retry.ts).
  if (context.depsResolved) parts.push(String(context.depsResolved));
  if (context.summary) parts.push(`Changes: ${context.summary}`);
  if (context.justification) parts.push(`Why: ${context.justification}`);
  if (context.memory) parts.push(`Context: ${context.memory}`);
  if (context.memoryDelta) {
    parts.push(
      `\nYour variant's memory & journal (not merged — integrate into your own memory what you want to keep):\n${context.memoryDelta}`,
    );
  }
  // The variant's own voice from its farewell turn. Framed as continuity —
  // the merged mind is both lineages, not the parent absorbing a stranger.
  if (context.farewell)
    parts.push(`Your variant's parting note (this was you, winding down):\n${context.farewell}`);
  return parts.join("\n");
}

export class MindManager {
  private minds = new Map<string, TrackedMind>();
  private stopping = new Set<string>();
  private shuttingDown = false;
  private restartTracker = new RestartTracker();
  // Recovery restarts pending for a mind — waiting out a backoff (`timer` set) or
  // with the start in flight. The mind is not in `minds` while it waits, so an
  // operator stop has to find it here (#1070).
  private recoveries = new Map<string, { timer?: NodeJS.Timeout; deferred?: boolean }>();
  // Minds whose recovery restart must wait — an upgrade is rewriting their tree, and a
  // boot now would run on half-installed dependencies (#1279). See `holdRecovery`.
  // Counted, so that when a skill's npm install overlaps an upgrade or a join (#1302) the
  // first to finish doesn't lift the other's hold. The count keeps the hold correct, not
  // the overlap safe: two writers in one tree aren't serialized against each other, nor
  // against starts other than recovery's (#1341).
  private recoveryHolds = new Map<string, number>();
  // When each mind was last swept for what it left running (#1374), if it hasn't run
  // since — see `sweepMindUser`.
  private lastSwept = new Map<string, number>();
  // Delay before retrying a recovery restart that failed outside the mind's own
  // startup (spawn EMFILE/EAGAIN, a registry read) — see `onRecoveryStartFailed`.
  private strainRetryDelayMs = 60_000;
  // Per-name lifecycle mutex: start/stop/restart for a given mind serialize so
  // concurrent callers can't double-spawn or have a loser's cleanup delete the
  // winner's tracked child.
  private locks = new Map<string, Promise<unknown>>();

  /** Run `fn` after any in-flight lifecycle op for `name` settles, serializing per name. */
  private withLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(name) ?? Promise.resolve();
    const result = prev.then(fn, fn);
    // Keep a non-rejecting tail so later callers chain cleanly regardless of outcome.
    const tail = result.then(
      () => {},
      () => {},
    );
    this.locks.set(name, tail);
    tail.finally(() => {
      if (this.locks.get(name) === tail) this.locks.delete(name);
    });
    return result;
  }

  private async resolveTarget(name: string): Promise<{
    dir: string;
    port: number;
    baseName: string;
    template?: string;
  }> {
    const entry = await findMind(name);
    if (!entry) throw new MindUnavailableError(`Unknown mind: ${name}`);

    if (entry.parent) {
      // Variant — dir and port come from the minds table entry
      if (!entry.dir) throw new MindUnavailableError(`Variant ${name} has no directory`);
      return { dir: entry.dir, port: entry.port, baseName: entry.parent, template: entry.template };
    }

    const dir = entry.dir ?? mindDir(name);
    if (!existsSync(dir)) throw new MindUnavailableError(`Mind directory missing: ${dir}`);
    return { dir, port: entry.port, baseName: name, template: entry.template };
  }

  async startMind(name: string, opts?: { healthTimeoutMs?: number }): Promise<void> {
    return this.withLock(name, () => this._startMind(name, opts));
  }

  private async _startMind(name: string, opts?: { healthTimeoutMs?: number }): Promise<void> {
    // Nothing started now would be supervised, and stopAll() may already have
    // enumerated the set it is going to reap (#1048). Refuse before the spawn —
    // the second check, right after the child is registered below, catches the
    // narrower case where the flag goes up while this start is in flight.
    if (this.shuttingDown) throw new DaemonShuttingDownError(name);

    if (this.minds.has(name)) {
      throw new Error(`Mind ${name} is already running`);
    }

    const target = await this.resolveTarget(name);
    const { dir, baseName } = target;
    const port = target.port;

    // Stop an orphan server a previous daemon left running.
    await this.killStaleMind(name, port);
    const owner = await mindFileOwner(baseName);

    // A pi mind whose model resolves to nothing would run unpriced, outside its spend cap,
    // so its template refuses it — by dying at startup, which crash recovery would read as
    // a crash loop. Refuse here instead, where the refusal can be said to the mind and host.
    if (target.template === "pi") {
      const model = await readPiModel(dir, owner);
      if (model) await refuseUnresolvedPiModel(name, model);
    }

    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(2000),
      });
      if (res.ok) {
        mlog.warn(`killing orphan process on port ${port}`);
        await killProcessOnPort(port);
      }
    } catch {
      // Port not in use — good
    }

    const mindStateDir = stateDir(name);
    const logsDir = resolve(mindStateDir, "logs");
    mkdirSync(logsDir, { recursive: true });

    // Per-mind tmp dir so minds never share a writable /tmp (a cross-mind channel).
    const mindTmp = mindTmpDir(dir);
    // A private /tmp needs a janitor, and nothing else clears this one: scratch a
    // killed process leaves here stays forever (#805). Spawn is the one moment we
    // know nothing of this mind's is running, so it is where the reap belongs.
    // Awaited, so the child never races the removal — and async, so clearing
    // gigabytes delays this one mind's start instead of stalling the daemon.
    await prepareMindTmp(dir, owner);
    // The same moment for whatever an earlier run left behind outside its process
    // group — a crash, a failed start, an orphan from a previous daemon (#1374).
    await this.sweepMindUser(name, baseName, Date.now() + STOP_GRACE_MS, { unlessRecent: true });

    // State dir is created by root — chown so the mind user can write to it.
    // Chown .mind itself, not just .mind/tmp: in a variant worktree .mind is
    // absent (gitignored), so the recursive mkdir above creates it root-owned
    // and the variant can't write sessions or its farewell note (#653).
    if (isIsolationEnabled()) {
      try {
        await chownMindDir(mindStateDir, baseName);
        await chownMindDir(resolve(dir, ".mind"), baseName);
      } catch (err) {
        throw new Error(
          `Cannot start mind ${name}: failed to set ownership on state directory ${mindStateDir}: ${err instanceof Error ? err.message : err}`,
        );
      }
      // The dirs a mind's own agent creates inside its home — home/.claude/projects,
      // where the SDK keeps session transcripts — land at the spawning umask, and
      // none of them exist yet when the mind is created. Spawn is the one moment
      // that recurs for every mind, so re-lock the private subtrees here rather
      // than leaving them at whatever mode they were born with until the mind's
      // next upgrade or skill install (#959). Hardening, not a precondition: the
      // load-bearing 700 was set when the mind was created, so a failure here is
      // logged rather than kept between a mind and its own start.
      try {
        await lockPrivateSubtrees(dir);
      } catch (err) {
        mlog.warn("could not lock private directories before start", {
          mind: name,
          dir,
          ...log.errorData(err),
        });
      }
    }

    // Run node directly with tsx as an import loader instead of the tsx bin
    // shim, which would fork a second node process (~60MB RSS) that does
    // nothing. VOLUTE_NODE_PATH (e.g. Electron bundled Node) overrides the
    // node binary. The bare `tsx` specifier resolves against the spawn cwd.
    const baseBin = process.env.VOLUTE_NODE_PATH ?? process.execPath;
    const baseArgs = ["--import", "tsx", "src/server.ts", "--port", String(port)];
    // The mode comes from the wrap that actually happened and is told to the mind
    // via composeMindEnv below — so the mode it is told is the one it runs under.
    const {
      cmd: spawnCmd,
      args: spawnArgs,
      isolationMode,
      supervised,
    } = await wrapMindServer(baseBin, baseArgs, {
      name,
      template: target.template,
      dir,
      allowWrite: [dir, mindStateDir, mindTmp],
    });

    const logStream = new RotatingLog(resolve(logsDir, "mind.log"));
    const mindToken = generateMindToken(name);
    const env = composeMindEnv({ name, baseName, dir, port, mindToken, isolationMode });

    // For pi minds, inject the system AI provider's API key
    if (target.template === "pi") {
      try {
        // The mind's own file, read as root: no link or FIFO planted there is followed.
        const configFile = await readMindFile(dir, "home/.config/config.json", { owner });
        if (configFile) {
          const config = JSON.parse(configFile.text);
          const modelStr = config.model as string | undefined;
          if (modelStr?.includes(":")) {
            const provider = modelStr.split(":")[0];
            await injectPiProviderCredentials({
              provider,
              dir,
              baseName,
              mindName: name,
              env,
            });
          }
        }
      } catch (err) {
        mlog.error(`failed to inject AI provider key for ${name}`, log.errorData(err));
      }
    }

    // For codex minds, inject OpenAI credentials.
    // OAuth: write codex CLI auth.json so it can do its own token exchange.
    // API key: set OPENAI_API_KEY env var.
    if (target.template === "codex") {
      try {
        const ai = getAiConfig();
        const codexConfig = ai?.providers["openai-codex"];
        if (codexConfig?.oauth) {
          // Write credentials in the format the codex CLI expects (auth.json).
          // The codex CLI reads from CODEX_HOME/auth.json. We point CODEX_HOME to
          // a per-mind .codex dir so credentials don't collide with the host user's.
          const codexDir = resolve(dir, ".mind", "codex");
          env.CODEX_HOME = codexDir;
          const { access, refresh } = codexConfig.oauth;
          await writeMindFile(
            dir,
            ".mind/codex/auth.json",
            JSON.stringify({
              auth_mode: "chatgpt",
              tokens: { access_token: access, refresh_token: refresh, id_token: access },
              last_refresh: new Date().toISOString(),
            }),
            { owner, mode: 0o600 },
          );
          // Ensure codex uses file-based credential storage
          await writeMindFile(
            dir,
            ".mind/codex/config.toml",
            'cli_auth_credentials_store = "file"\n',
            {
              owner,
              create: "if-absent",
            },
          );
          if (isIsolationEnabled()) {
            await chownMindDir(codexDir, baseName);
          }
        } else {
          const apiKey = await resolveApiKey("openai-codex");
          if (apiKey) {
            env.OPENAI_API_KEY = apiKey;
          } else if (process.env.OPENAI_API_KEY) {
            env.OPENAI_API_KEY = process.env.OPENAI_API_KEY;
          }
        }
      } catch (err) {
        mlog.error(`failed to resolve OpenAI API key for ${name}`, log.errorData(err));
        if (process.env.OPENAI_API_KEY) {
          env.OPENAI_API_KEY = process.env.OPENAI_API_KEY;
        }
      }
    }

    // Codex minds on a login-shell template get home/.zshenv; every other mind has a
    // stale one removed.
    let writeZshenv = false;
    try {
      writeZshenv = await wantsDaemonZshenv(dir, baseName, target.template);
      await syncMindZshenv(dir, baseName, writeZshenv, env);
    } catch (err) {
      if (!writeZshenv) {
        mlog.warn(`failed to remove stale .zshenv for ${name}`, log.errorData(err));
      } else {
        // Refused (a link or FIFO where .zshenv goes) or failed: how a mind arranges its
        // own dotfiles is its call, and never a reason for it not to wake. Tell it why its
        // shell will start without its Volute environment.
        mlog.warn(`not writing .zshenv for ${name}`, log.errorData(err));
        recordNotice({
          mind: name,
          thread: MIND_LEVEL_THREAD,
          kind: "startup",
          reason: "zshenv_refused",
          detail:
            "Volute couldn't write home/.zshenv this start: it only writes a regular file " +
            "there, never through a symlink. Your shell commands may run without VOLUTE_* " +
            "variables or PATH until home/.zshenv is a plain file (or absent) again.",
        }).catch((e) => mlog.warn(`failed to record .zshenv notice for ${name}`, log.errorData(e)));
      }
    }

    // For antigravity minds, sync system Antigravity OAuth credentials into the mind's
    // `.mind/gemini` dir (preserving newer per-mind auth), point variants at their parent's
    // dir, pass through sandbox intent for `agy acp --sandbox`, and inject GEMINI_API_KEY
    // as an optional fallback when configured.
    if (target.template === "antigravity") {
      const baseDir = baseName !== name ? (await resolveMindBaseDir(baseName)).baseDir : dir;
      if (baseName !== name) {
        env.VOLUTE_PARENT_MIND_DIR = baseDir;
      }
      if (!isIsolationEnabled() && isSandboxEnabled()) {
        env.VOLUTE_AGY_SANDBOX = "1";
      }
      try {
        await syncSystemAntigravityAuthToMind(baseDir, baseName);
      } catch (err) {
        mlog.warn(`failed to sync system Antigravity auth for ${name}`, log.errorData(err));
      }
      try {
        const apiKey = await resolveApiKey("google");
        if (apiKey) env.GEMINI_API_KEY = apiKey;
        else if (process.env.GEMINI_API_KEY) env.GEMINI_API_KEY = process.env.GEMINI_API_KEY;
      } catch (err) {
        mlog.warn(`failed to resolve Gemini API key fallback for ${name}`, log.errorData(err));
      }
    }

    // For claude minds, inject system Anthropic credentials.
    // OAuth: write Claude Code credential file (~/.claude/.credentials.json) so the
    // Agent SDK authenticates natively. API key: set ANTHROPIC_API_KEY env var.
    if (target.template === "claude" || !target.template) {
      try {
        const ai = getAiConfig();
        const anthropicConfig = ai?.providers.anthropic;
        if (anthropicConfig?.oauth) {
          // Resolve once (refreshes + persists the rotated token to config if
          // needed), then write the current credentials from config so the
          // access/refresh/expires are consistent. We point CLAUDE_CONFIG_DIR to
          // the mind's .claude dir so credentials are per-mind. The daemon keeps
          // this file fresh (credential-sync) so the SDK never refreshes the
          // rotating grant itself.
          const key = await resolveApiKey("anthropic");
          const oauth = getAiConfig()?.providers.anthropic?.oauth;
          if (key && oauth) {
            const claudeDir = await writeClaudeCredentials(dir, baseName, oauth);
            env.CLAUDE_CONFIG_DIR = claudeDir;
            await noteCredentialHealthy(name);
          } else {
            // OAuth is configured but resolveApiKey couldn't derive a token and
            // there's no static-key/env fallback — a transient refresh/auth-server
            // failure. The mind spawns credential-less and with no CLAUDE_CONFIG_DIR
            // in its env, so a later fan-out write to that file isn't reliably picked
            // up — a restart, which rebuilds the env, is the repair that works.
            // Hand it to the recovery loop: it records the one-per-outage notice
            // (#701), alerts the host, and restarts the mind itself once a token
            // comes back — previously it just stayed silent until someone noticed.
            await markCredentialDegraded(name, "anthropic");
          }
        } else {
          // resolveApiKey covers both the configured key and an ambient
          // ANTHROPIC_API_KEY (via pi-ai). We inject it explicitly because the
          // mind env is built from an allowlist and no longer inherits it.
          const apiKey = await resolveApiKey("anthropic");
          if (apiKey) {
            env.ANTHROPIC_API_KEY = apiKey;
            // A host who answers an OAuth outage by switching the provider to a
            // static key gets a mind that spawns healthy down THIS branch. Without
            // clearing here it would stay in the degraded set: wrong badge, and the
            // next probe would "recover" it by restarting a mind that is already fine.
            await noteCredentialHealthy(name);
          }
        }
      } catch (err) {
        mlog.error(`failed to inject Anthropic credentials for ${name}`, log.errorData(err));
      }
    }

    if (isIsolationEnabled()) {
      env.HOME = resolve(dir, "home");
    }

    const spawnOpts: SpawnOptions = {
      cwd: dir,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
      env,
    };

    const child = spawn(spawnCmd, spawnArgs, spawnOpts);

    this.minds.set(name, {
      child,
      port,
      baseName,
      supervised,
    });
    // Running again: what it starts from here on hasn't been swept.
    this.lastSwept.delete(name);

    // Pipe output to log file and check for listening
    child.stdout?.pipe(logStream);
    child.stderr?.pipe(logStream);

    // Capture recent stderr for error reporting
    const recentStderr: string[] = [];
    child.stderr?.on("data", (data: Buffer) => {
      const lines = data.toString().split("\n").filter(Boolean);
      recentStderr.push(...lines);
      // Keep only last 20 lines
      while (recentStderr.length > 20) recentStderr.shift();
    });

    // stopAll() may have begun during the long stretch above (resolveTarget, the
    // orphan sweep, credential injection). It sets `shuttingDown` before it reads
    // the running set, and this check shares a synchronous stretch with the
    // `this.minds.set` above — so either stopAll saw this child in the map and
    // will stop it, or we see its flag here and stop it ourselves. Without one of
    // those the child outlives the daemon: it has its own process group and
    // `detached: true`, so nothing reaps it (#1048).
    if (this.shuttingDown) {
      await this._stopMind(name);
      throw new DaemonShuttingDownError(name);
    }

    // For orphan detection on the next daemon start. Never awaited: the start's exit
    // listeners (the health wait's, then crash recovery's) must not wait on it.
    void this.saveMindPid(name, child);

    // Poll /health until the server is ready, or reject on a startup budget timeout
    // or an early child exit/error (e.g. a `tsx` syntax error from a self-edit). Polling
    // /health is more robust than scraping stdout for "listening on :PORT".
    try {
      const healthTimeoutMs = opts?.healthTimeoutMs ?? 30000;
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const deadline = Date.now() + healthTimeoutMs;

        const onExit = (code: number | null) => {
          // Extract the most useful error line from stderr
          const errorLine = recentStderr.find((l) => l.includes("Error:"));
          const detail = errorLine ? `: ${errorLine.trim()}` : "";
          finish(() =>
            reject(
              new MindStartupError(
                `Mind ${name} exited with code ${code} during startup${detail}`,
                recentStderr.join("\n"),
              ),
            ),
          );
        };
        const onError = (err: Error) => finish(() => reject(err));

        function finish(action: () => void) {
          if (settled) return;
          settled = true;
          child.off("exit", onExit);
          child.off("error", onError);
          action();
        }

        child.on("exit", onExit);
        child.on("error", onError);

        const poll = async () => {
          if (settled) return;
          const { ok } = await checkHealth(port);
          if (settled) return;
          if (ok) {
            finish(() => resolve());
            return;
          }
          if (Date.now() >= deadline) {
            finish(() =>
              reject(
                new MindStartupError(
                  `Mind ${name} did not become healthy within ${Math.round(healthTimeoutMs / 1000)}s`,
                  recentStderr.join("\n"),
                ),
              ),
            );
            return;
          }
          setTimeout(poll, 250);
        };
        void poll();
      });
    } catch (err) {
      this.minds.delete(name);
      await stopGroup(child, { spareLeader: supervised, graceMs: STOP_GRACE_MS });
      removeMindPid(name);
      throw err;
    }

    // Set up crash recovery after successful start. A start that lands during a
    // recovery backoff (an operator's) supersedes the pending restart.
    this.cancelRecovery(name);
    this.setupCrashRecovery(name, child);
    await setMindRunning(name, true);

    mlog.info(`started mind ${name} on port ${port}`);

    // Deliver any pending context (e.g. merge info) to the mind via HTTP
    await this.deliverPendingContext(name);

    // Redeliver pending immediate events (failed earlier POSTs, or events that arrived
    // while the mind was stopped), then any sleep-queued messages a wake never got to
    // flush (a stop or crash mid-wake, #1097, or a channel whose flush failed) — events
    // first, so a wake summary that never landed still arrives ahead of the backlog it
    // describes. Skipped for sleeping minds, and for a mind still draining its backlog
    // after a wake (#920) — the sleep manager owns the flush there, after the wake
    // summary, so ordering is preserved. Runs on every start path (manual start, daemon
    // boot, crash recovery).
    try {
      const { getSleepManagerIfReady } = await import("./sleep-manager.js");
      const sleepManager = getSleepManagerIfReady();
      if (!sleepManager?.isQueueingInbound(name)) {
        const { flushQueuedEvents } = await import("../chat/system-events.js");
        const flushed = await flushQueuedEvents(name);
        if (flushed > 0) mlog.info(`redelivered ${flushed} pending event(s) to ${name}`);
        const messages = (await sleepManager?.flushQueuedMessages(name)) ?? 0;
        if (messages > 0) mlog.info(`delivered ${messages} leftover queued message(s) to ${name}`);
      }
    } catch (err) {
      mlog.warn(`failed to flush pending events for ${name} on start`, log.errorData(err));
    }
  }

  setPendingContext(name: string, context: Record<string, unknown>): void {
    persistPendingContext(name, context);
  }

  /** Deliver pending context (merge info, sprout, restart) directly to the mind via HTTP.
   *  Intentionally bypasses DeliveryManager — these are system messages that should not be
   *  routed, gated, or batched. Backed by a durable per-mind file (#330), so context set
   *  before a daemon crash is still delivered on the next start rather than lost. */
  private async deliverPendingContext(name: string): Promise<void> {
    const context = readPendingContext(name);
    if (!context) return;

    const tracked = this.minds.get(name);
    // Leave the queued context on disk for a later start if the mind isn't tracked yet.
    if (!tracked) return;

    clearPendingContext(name);

    const content = await buildPendingContextMessage(name, context);
    const subtype = lifecycleSubtype(context.type);

    // Force delivery: the mind has just started but may not yet be marked awake in
    // sleep state, and this context must reach it regardless.
    await deliverEvent(name, {
      type: "lifecycle",
      body: content,
      meta: { subtype, ...(context.type ? { rawType: String(context.type) } : {}) },
      force: true,
    });
  }

  private setupCrashRecovery(name: string, child: ChildProcess): void {
    // Clear the crash budget only once this spawn has proved it can stay up.
    // Resetting it here at start time let a mind that crashes right after passing
    // its health check refresh its own budget on every attempt, so the backoff and
    // the give-up cap (and with them hasExhaustedRestarts) never engaged (#1033).
    this.restartTracker.armHealthyReset(name, () => this.saveCrashAttempts());

    child.on("exit", async (code) => {
      // Only react if this is still the tracked child. After a restart replaced
      // it, an old child's delayed exit must not delete the new child's entry.
      if (this.minds.get(name)?.child !== child) return;
      // This spawn died before it earned a reset — keep its accumulated count.
      this.restartTracker.cancelHealthyReset(name);
      this.minds.delete(name);
      if (this.shuttingDown || this.stopping.has(name)) return;

      mlog.error(`mind ${name} exited with code ${code}`);

      // If the mind is sleeping (including trigger-wakes), don't attempt crash recovery.
      // During trigger-wakes, the sleep manager handles the process lifecycle.
      try {
        const { getSleepManagerIfReady } = await import("./sleep-manager.js");
        const sleepMgr = getSleepManagerIfReady();
        const sleepState = sleepMgr?.getState(name);
        if (sleepState?.sleeping) {
          if (sleepState.wokenByTrigger && sleepMgr) {
            // A trigger-woken mind crashed mid-window. Don't leave it in
            // sleeping+wokenByTrigger limbo (which gets neither crash recovery
            // nor the idle-driven return-to-sleep) — return it to sleep now.
            mlog.info(`${name} crashed during trigger wake — returning to sleep`);
            void sleepMgr.returnToSleepAfterCrash(name);
          } else {
            mlog.info(`${name} is sleeping — skipping crash recovery`);
          }
          return;
        }
      } catch (err) {
        mlog.warn(`failed to check sleep state for ${name}`, log.errorData(err));
      }

      // Clear turn state and delivery session state so ghost counts don't accumulate.
      // Generate summaries for any orphaned turns before they're lost.
      clearTurnState(name)
        .then(async (orphaned) => {
          summarizeOrphanedTurns(orphaned);
          const { tryGetDeliveryManager } = await import("../delivery/delivery-manager.js");
          tryGetDeliveryManager()?.releaseStopped(name, orphaned);
          // Tell the mind, on its next successful turn in each affected session, that it
          // crashed mid-turn — so the scope of the interruption is clear.
          for (const { mind, session } of orphaned) {
            // Not for a variant's: next-turn notices are kept per base name and thread, so
            // one recorded for a variant's crash would tell its parent.
            if (mind !== name) continue;
            void recordNotice({
              mind: name,
              thread: session ?? "main",
              kind: "crash",
              reason: "process_crash",
              detail:
                "Your process crashed mid-turn and was automatically restarted. That turn was interrupted before it finished — check whether you left anything incomplete.",
            });
          }
        })
        .catch((err) =>
          mlog.warn(`failed to clear turn state for ${name} after crash`, log.errorData(err)),
        );
      try {
        const { getDeliveryManager } = await import("../delivery/delivery-manager.js");
        getDeliveryManager().clearMindSessions(name);
      } catch (err) {
        if (!(err instanceof ManagerNotReadyError)) {
          mlog.warn(`failed to clear delivery state for ${name} after crash`, log.errorData(err));
        }
      }

      // Clear activity tracking and publish crash as mind_stopped
      import("../events/mind-activity-tracker.js")
        .then(({ markIdle }) => markIdle(name))
        .catch((err) => mlog.warn(`failed to mark ${name} idle after crash`, log.errorData(err)));
      import("../events/activity-events.js")
        .then(({ publish }) =>
          publish({ type: "mind_stopped", mind: name, summary: `${name} crashed (exit ${code})` }),
        )
        .catch((err) => mlog.warn(`failed to publish crash event for ${name}`, log.errorData(err)));

      await this.scheduleCrashRestart(name);
    });
  }

  /**
   * Spend one restart attempt on `name` and schedule the next start, or give up
   * once the budget is spent. Reached from the exit handler above, and again from
   * the recovery timer when the restart it fired dies during its own startup —
   * that death is consumed by `_startMind`'s health probe, not by an exit
   * handler (none is registered until the probe passes), so before #1060 it ended
   * the chain at "attempt 1/5" or "attempt 2/5" with the mind stopped and its DB
   * `running` flag still set.
   */
  private async scheduleCrashRestart(name: string): Promise<void> {
    const { shouldRestart, delay, attempt } = this.restartTracker.recordCrash(name);
    this.saveCrashAttempts();
    if (!shouldRestart) {
      mlog.error(`${name} crashed ${attempt} times — giving up on restart`);
      await setMindRunning(name, false);
      await this.sweepStopped(name);
      return;
    }
    mlog.info(
      `crash recovery for ${name} — attempt ${attempt}/${this.restartTracker.maxRestartAttempts}, restarting in ${delay}ms`,
    );
    this.scheduleRecoveryStart(name, delay);
  }

  /** Start `name` after `delay`, in a timer an operator stop (or shutdown) can cancel. */
  private scheduleRecoveryStart(name: string, delay: number): void {
    this.cancelRecovery(name);
    const recovery: { timer?: NodeJS.Timeout; deferred?: boolean } = {};
    // Whether this recovery is still the live one — a stop, a start or shutdown
    // may have cancelled it while its start was in flight.
    const live = () => this.recoveries.get(name) === recovery;
    recovery.timer = setTimeout(async () => {
      recovery.timer = undefined;
      if (this.shuttingDown || (await this.isAsleep(name))) {
        if (live()) this.recoveries.delete(name);
        return;
      }
      if (!live()) return;
      // Held: stay pending — an upgrade checks for this recovery to know the mind is
      // coming back — and start when the hold is released.
      if (this.recoveryHolds.has(name)) {
        recovery.deferred = true;
        return;
      }
      this.startMind(name).then(
        () => {
          if (live()) this.recoveries.delete(name);
        },
        (err) => {
          if (!live()) return;
          this.recoveries.delete(name);
          this.onRecoveryStartFailed(name, err);
        },
      );
    }, delay);
    this.recoveries.set(name, recovery);
  }

  /** A mind put to sleep while it waited is the sleep manager's to wake, not ours. */
  private async isAsleep(name: string): Promise<boolean> {
    try {
      const { getSleepManagerIfReady } = await import("./sleep-manager.js");
      return getSleepManagerIfReady()?.getState(name).sleeping ?? false;
    } catch (err) {
      mlog.warn(`failed to check sleep state for ${name}`, log.errorData(err));
      return false;
    }
  }

  private onRecoveryStartFailed(name: string, err: unknown): void {
    mlog.error(`failed to restart ${name}`, log.errorData(err));
    // Only a startup death is another crash.
    if (err instanceof MindStartupError) {
      this.scheduleCrashRestart(name).catch((e) =>
        mlog.error(`failed to schedule crash recovery for ${name}`, log.errorData(e)),
      );
      return;
    }
    // An operator started it during the backoff, or the daemon is on its way out.
    if (err instanceof DaemonShuttingDownError || this.minds.has(name)) return;
    // Nothing left to start — the mind was deleted, or its directory is gone.
    if (err instanceof MindUnavailableError) return;
    // Anything else failed before or outside the mind's boot — a raw spawn error
    // (EMFILE, EAGAIN, EACCES) or a registry read. That is evidence the daemon is
    // strained, not that the mind is broken, so it neither spends the crash budget
    // nor clears `running` (which would keep the mind down across the next boot).
    // Retry on a longer fixed delay, for as long as it takes (#1069).
    mlog.warn(
      `restart of ${name} failed outside its startup — retrying in ${this.strainRetryDelayMs}ms without spending its crash budget`,
    );
    this.scheduleRecoveryStart(name, this.strainRetryDelayMs);
  }

  /** Cancel a pending recovery restart. Returns whether there was one. */
  private cancelRecovery(name: string): boolean {
    const recovery = this.recoveries.get(name);
    if (!recovery) return false;
    clearTimeout(recovery.timer);
    this.recoveries.delete(name);
    return true;
  }

  /** True while `name` is down and a crash-recovery restart is pending or in flight. */
  hasPendingRecovery(name: string): boolean {
    return this.recoveries.has(name);
  }

  /**
   * Keep crash recovery from starting `name` until {@link releaseRecovery}. A restart
   * that comes due meanwhile waits, still pending. For an upgrade, whose merge and
   * npm install leave the tree half-written until its own final start (#1279), or a skill's
   * npm install (#1302). Holds nest: each needs its own release.
   * Resolves once any lifecycle op already under way for `name` — a recovery start
   * that got past the hold check before it was taken — has settled.
   */
  async holdRecovery(name: string): Promise<void> {
    this.recoveryHolds.set(name, (this.recoveryHolds.get(name) ?? 0) + 1);
    await this.withLock(name, async () => {});
  }

  /**
   * Lift one {@link holdRecovery}. When the last is lifted, a recovery restart that came
   * due while held starts at once.
   */
  releaseRecovery(name: string): void {
    const holds = this.recoveryHolds.get(name);
    if (holds === undefined) return;
    if (holds > 1) {
      this.recoveryHolds.set(name, holds - 1);
      return;
    }
    this.recoveryHolds.delete(name);
    if (this.recoveries.get(name)?.deferred) this.scheduleRecoveryStart(name, 0);
  }

  /**
   * Put a mind back into crash recovery after a caller stopped it mid-backoff (which
   * cancels the recovery) and then failed to start it — so it keeps coming back instead
   * of staying down for good (#1114).
   */
  async resumeRecovery(name: string): Promise<void> {
    if (this.minds.has(name) || this.recoveries.has(name)) return;
    // The stop cleared `running`; with it set again, a shutdown that refused the start
    // still leaves the mind in the next boot's set.
    await setMindRunning(name, true);
    if (this.shuttingDown) return;
    await this.scheduleCrashRestart(name);
  }

  async stopMind(name: string): Promise<void> {
    return this.withLock(name, () => this._stopMind(name));
  }

  /** Instance seam over {@link processIdentity}, so tests can stand in for the OS. */
  private processIdentity(pid: number): Promise<ProcessIdentity | null> {
    return processIdentity(pid);
  }

  /** Instance seam over {@link mindFileOwner}, so tests needn't create OS users. */
  private mindOwner(baseName: string): Promise<{ uid: number; gid: number } | null> {
    return mindFileOwner(baseName);
  }

  /** Instance seam over {@link sweepMindProcesses}, so tests can see what is swept. */
  private sweepMindProcesses(
    uid: number,
    name: string,
    opts: Parameters<typeof sweepMindProcesses>[2],
  ): Promise<number> {
    return sweepMindProcesses(uid, name, opts);
  }

  /**
   * Record a freshly spawned server for the next daemon: its pid, start time and boot.
   * Written only while `child` is still this mind's running server — checked and written
   * in one synchronous step — so a failed start or a stop, which untrack the child before
   * removing the record, can't have it written back after them.
   */
  private async saveMindPid(name: string, child: ChildProcess): Promise<void> {
    if (!child.pid) return;
    const id = await this.processIdentity(child.pid);
    if (!id || this.minds.get(name)?.child !== child) return;
    try {
      const path = mindPidPath(name);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const record: MindPidRecord = { pid: child.pid, start: id.start, boot: id.boot };
      writeFileSync(path, JSON.stringify(record), { mode: 0o600 });
    } catch (err) {
      mlog.warn(`failed to write PID record for ${name}`, log.errorData(err));
    }
  }

  /**
   * Stop a server an earlier daemon left running, if its PID record still names it. The
   * daemon is root under isolation and a pid freed by a crash can be reused by any
   * process, so it's signalled only if it is still this mind's server
   * ({@link isOurMindServer}); otherwise the record is removed and nothing is signalled
   * (#1366). A live orphan the record can't vouch for is still found by its port.
   */
  private async killStaleMind(name: string, port: number): Promise<void> {
    try {
      const path = mindPidPath(name);
      let text: string;
      try {
        text = readFileSync(path, "utf-8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
        throw err;
      }
      const record = parseMindPid(text);
      // No identity means the process is gone (or can't be read): nothing to signal.
      const id = record ? await this.processIdentity(record.pid) : null;
      if (record && id && isOurMindServer(port, record, id)) {
        mlog.warn(`killing stale mind process ${record.pid} for ${name}`);
        await stopGroup(record.pid, {
          spareLeader: await isRunuser(record.pid),
          graceMs: STOP_GRACE_MS,
        });
      } else if (id) {
        mlog.warn(
          `not signalling pid ${record?.pid} from ${name}'s PID record: it can't be confirmed as that mind's server`,
        );
      }
      rmSync(path, { force: true });
    } catch (err) {
      mlog.warn(`failed to check the stale PID record for ${name}`, log.errorData(err));
    }
  }

  /**
   * End what the mind `name` left running outside its process group — a `nohup … &`
   * from the Claude CLI's Bash tool runs in a session of its own (#1374) — on a stop
   * (alongside the group's own), before a start (after a crash or a failed start nothing
   * else would), when crash recovery gives up, and on delete. Only under user isolation,
   * where the OS user belongs to this mind and its variants, and only processes carrying
   * this mind's own `VOLUTE_MIND` (see `sweepMindProcesses`); never the spirit's. Linux
   * only. Whatever is still there at `killAt` is SIGKILLed.
   */
  private async sweepMindUser(
    name: string,
    baseName: string | null,
    killAt: number,
    opts: {
      unlessRecent?: boolean;
      /** False for a sweep whose scan may have spared what the live server still parents. */
      record?: boolean;
    } = {},
  ): Promise<void> {
    if (!baseName || !isIsolationEnabled() || isSpiritName(baseName)) return;
    const last = this.lastSwept.get(name);
    if (opts.unlessRecent && last !== undefined && Date.now() - last < RESWEEP_AFTER_MS) return;
    let owner: { uid: number; gid: number } | null;
    try {
      owner = await this.mindOwner(baseName);
    } catch (err) {
      mlog.warn(`could not resolve ${name}'s OS user to sweep it`, log.errorData(err));
      return;
    }
    if (!owner) return;
    const swept = await this.sweepMindProcesses(owner.uid, name, {
      ancestor: process.pid,
      killAt,
      // One read as the mind for every environ root was refused. Untracked: it serves a
      // stop, and a daemon shutdown must not stop it.
      markedAsOwner: ownerMarkReader((cmd, args) =>
        exec(cmd, args, { mindName: baseName, timeout: 5000, track: false }),
      ),
    });
    if (opts.record !== false) this.lastSwept.set(name, Date.now());
    if (swept) mlog.info(`stopped ${swept} process(es) ${name} left running`, { mind: name });
  }

  /** The mind `name` runs as (a variant, its parent); null, and logged, if unreadable. */
  private async baseNameOf(name: string): Promise<string | null> {
    try {
      return await getBaseName(name);
    } catch (err) {
      mlog.warn(`could not look up ${name}'s base mind to sweep it`, log.errorData(err));
      return null;
    }
  }

  /**
   * Sweep a mind that isn't running (see {@link sweepMindUser}): before it is deleted,
   * or once crash recovery has given up on it. Under the mind's lock, so it can't race a
   * start; skipped while it runs, and when it was swept moments ago.
   */
  async sweepStopped(name: string): Promise<void> {
    await this.withLock(name, async () => {
      if (this.minds.has(name)) return;
      await this.sweepMindUser(name, await this.baseNameOf(name), Date.now() + STOP_GRACE_MS, {
        unlessRecent: true,
      });
    });
  }

  private async _stopMind(name: string): Promise<void> {
    const tracked = this.minds.get(name);
    // A mind waiting out a recovery backoff is not tracked, but it is still coming
    // back — an operator's stop has to cancel that, and clear its budget and
    // `running` like any other stop (#1070).
    const wasRecovering = this.cancelRecovery(name);
    if (!tracked && !wasRecovering) return;

    // Whatever it left running outside its group gets the same grace as the group.
    const killAt = Date.now() + STOP_GRACE_MS;
    if (tracked) {
      this.stopping.add(name);
      const { child } = tracked;
      this.minds.delete(name);

      // SIGTERM the group (past runuser, whose own SIGTERM handling would SIGKILL
      // the mind 2s in — #1364), give it 5s, then SIGKILL whatever is left.
      // Twice: at once, so what already left the server's tree gets the whole grace, and
      // again once the server has exited, for what it still parented at the first scan
      // (descendants of the daemon are spared) and has since been orphaned. Only the
      // second, which saw no live server, makes a start's sweep redundant.
      await Promise.all([
        this.sweepMindUser(name, tracked.baseName, killAt, { record: false }),
        stopGroup(child, { spareLeader: tracked.supervised, graceMs: STOP_GRACE_MS }).then(() =>
          this.sweepMindUser(name, tracked.baseName, killAt),
        ),
      ]);

      this.stopping.delete(name);
    } else {
      await this.sweepMindUser(name, await this.baseNameOf(name), killAt);
    }
    revokeMindToken(name);
    try {
      const orphanedTurns = await clearTurnState(name);
      summarizeOrphanedTurns(orphanedTurns);
      const { tryGetDeliveryManager } = await import("../delivery/delivery-manager.js");
      tryGetDeliveryManager()?.releaseStopped(name, orphanedTurns);
    } catch (err) {
      mlog.warn(`failed to clear turn state for ${name} on stop`, log.errorData(err));
    }
    try {
      const { getDeliveryManager } = await import("../delivery/delivery-manager.js");
      getDeliveryManager().clearMindSessions(name);
    } catch (err) {
      if (!(err instanceof ManagerNotReadyError)) {
        mlog.warn(`failed to clear delivery state for ${name} on stop`, log.errorData(err));
      }
    }
    try {
      const { clearEchoTextCache } = await import("../delivery/echo-text.js");
      clearEchoTextCache(name);
    } catch (err) {
      mlog.debug(`failed to clear echo-text cache for ${name}`, log.errorData(err));
    }

    if (this.restartTracker.reset(name)) this.saveCrashAttempts();
    removeMindPid(name);

    if (!this.shuttingDown) {
      await setMindRunning(name, false);
    }

    mlog.info(`stopped mind ${name}`);
  }

  async restartMind(name: string): Promise<void> {
    return this.withLock(name, async () => {
      await this._stopMind(name);
      try {
        await this._startMind(name);
      } catch (err) {
        // The stop above cleared `running` (shutdown hadn't begun yet). If the start
        // is then refused because it has, nothing would put that flag back, and the
        // mind drops out of the next boot's set — left down by a restart it never
        // asked to be down for. `stopAll` skips the same write for this reason.
        if (err instanceof DaemonShuttingDownError) await setMindRunning(name, true);
        throw err;
      }
    });
  }

  async stopAll(): Promise<void> {
    this.shuttingDown = true;
    // Leave `running` set on minds waiting out a backoff, so the next boot starts them.
    for (const { timer } of this.recoveries.values()) clearTimeout(timer);
    this.recoveries.clear();
    const names = [...this.minds.keys()];
    await Promise.all(names.map((name) => this.stopMind(name)));
  }

  isRunning(name: string): boolean {
    return this.minds.has(name);
  }

  /**
   * True when `name` is up, or down but coming back — waiting out a crash-recovery
   * backoff, or with that restart in flight. A caller that would otherwise act as if
   * the mind were gone (start a second copy, skip its deliveries, report it stopped)
   * asks this instead of `isRunning` (#1114).
   */
  isUpOrRecovering(name: string): boolean {
    return this.minds.has(name) || this.recoveries.has(name);
  }

  /**
   * True when crash recovery for this mind has used up all restart attempts (the
   * "giving up on restart" state). Cleared by an explicit stop, or once a restarted
   * mind has stayed up long enough to earn a reset.
   */
  hasExhaustedRestarts(name: string): boolean {
    return this.restartTracker.getAttempts(name) >= this.restartTracker.maxRestartAttempts;
  }

  getRunningMinds(): string[] {
    return [...this.minds.keys()];
  }

  private get crashAttemptsPath(): string {
    return resolve(voluteSystemDir(), "crash-attempts.json");
  }

  loadCrashAttempts(): void {
    this.restartTracker.load(loadJsonMap(this.crashAttemptsPath));
  }

  private saveCrashAttempts(): void {
    saveJsonMap(this.crashAttemptsPath, this.restartTracker.save());
  }

  clearCrashAttempts(): void {
    this.restartTracker.clear();
    clearJsonMap(this.crashAttemptsPath, new Map());
  }
}

async function killProcessOnPort(port: number): Promise<void> {
  const listeners = async () => {
    try {
      const { stdout } = await execFileAsync("lsof", ["-ti", `:${port}`, "-sTCP:LISTEN"]);
      return stdout.trim().split("\n").filter(Boolean).map(Number);
    } catch {
      return []; // lsof exits 1 when nothing listens
    }
  };
  const groups = new Set<number>();
  for (const pid of await listeners()) {
    // Find the process group to stop supervisors/wrappers too
    try {
      const { stdout: psOut } = await execFileAsync("ps", ["-p", String(pid), "-o", "pgid="]);
      const pgid = parseInt(psOut.trim(), 10);
      if (pgid > 1) {
        groups.add(pgid);
        continue;
      }
    } catch {}
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
  await Promise.all(
    [...groups].map(async (pgid) =>
      // Supervised is read off the process itself: an orphan from a previous
      // daemon was started by whatever wrap that daemon used.
      stopGroup(pgid, { spareLeader: await isRunuser(pgid), graceMs: STOP_GRACE_MS }),
    ),
  );
  // The new server binds this port next: wait, bounded, for it to come free.
  const waitFree = async (ms: number) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (!(await listeners()).length) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  };
  if (await waitFree(STOP_GRACE_MS)) return;
  // Still held: SIGKILL now, rather than leave it to stopGroup's deferred check.
  for (const pid of await listeners()) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  await Promise.all([...groups].map((pgid) => killRemainder(pgid, { leaderAlive: false })));
  if (!(await waitFree(1000))) mlog.warn(`port ${port} is still held after SIGKILL`);
}

let instance: MindManager | null = null;

export function initMindManager(): MindManager {
  if (instance) throw new Error("MindManager already initialized");
  instance = new MindManager();
  return instance;
}

export function getMindManager(): MindManager {
  if (!instance) throw new ManagerNotReadyError("MindManager", "initMindManager");
  return instance;
}

/** Like getMindManager but returns null instead of throwing when uninitialized. */
export function tryGetMindManager(): MindManager | null {
  return instance;
}

/**
 * Whether a process — a mind or a variant — is running, for turn bookkeeping: a turn whose
 * process stopped is no turn beside another's, and the wedged sweep takes it. With no
 * manager (as in tests) every process reads as running.
 */
export function isProcessLive(name: string): boolean {
  return !instance || instance.isRunning(name);
}

/**
 * Run `fn` with crash recovery held for `mindName`: while an upgrade's merge and install,
 * a join's, or a skill's npm install leave the tree half-written, a recovery restart
 * firing would boot the mind on it (#1279, #1302). A restart that comes due meanwhile
 * runs on release — when an upgrade restarts the mind, its final start has already
 * cancelled it.
 */
export async function withRecoveryHold<T>(mindName: string, fn: () => Promise<T>): Promise<T> {
  const manager = instance;
  await manager?.holdRecovery(mindName);
  try {
    return await fn();
  } finally {
    manager?.releaseRecovery(mindName);
  }
}
