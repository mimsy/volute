import { type ChildProcess, spawn } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  type Stats,
} from "node:fs";
import { join, resolve } from "node:path";
import { resolveApiKey } from "../ai-service.js";
import {
  hasAntigravityOAuthFile,
  hasSystemAntigravityAuth,
  isAgyAvailable,
  resolveMindBaseDir,
  systemAntigravityAuthDir,
} from "../antigravity-catalog.js";
import { loadMergedEnv } from "../config/env.js";
import {
  chownMindDir,
  isIsolationEnabled,
  mindFileOwner,
  wrapForIsolation,
} from "../mind/isolation.js";
import { ensureMindDir, writeMindFile } from "../mind/mind-file-write.js";
import log from "../util/logger.js";
import { buildMindBaseEnv } from "../util/mind-env.js";

const alog = log.child("agy-auth");

const SKIP_DIRS = new Set(["log", "logs", "tmp", "cache"]);
const MAX_AUTH_FILE_BYTES = 1024 * 1024;
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;

export type AntigravityLoginSession = {
  /** Submit an authorization code or full callback URL to `agy acp --login`. */
  submitCode(code: string): void;
  /** Resolves when login exits 0; rejects on non-zero exit, error, or abort. */
  done: Promise<void>;
  /** Terminate the login subprocess if still running. */
  abort(): void;
};

export type MindAntigravityAuthStatus = {
  authenticated: boolean;
  source: "mind" | "system" | "api_key" | "none";
  agyAvailable: boolean;
};

const activeLogins = new Set<AntigravityLoginSession>();

/** Remove stored system-wide Antigravity credentials (called when removing the provider). */
export function clearSystemAntigravityAuth(): void {
  try {
    rmSync(systemAntigravityAuthDir(), { recursive: true, force: true });
  } catch (err) {
    alog.warn("failed to remove system antigravity auth directory", log.errorData(err));
  }
}

function isSkippableAuthFile(name: string): boolean {
  return /\.(?:db|db-wal|db-shm|log)$/i.test(name);
}

type CollectedAuthFile = {
  /** Relative path under the geminiDir (POSIX separators). */
  relPath: string;
  fullPath: string;
  mtimeMs: number;
};

/**
 * Walk `geminiDir` collecting regular credential/config files (skipping symlinks,
 * logs, caches, and SQLite DBs) up to depth 3.
 */
function collectAuthFiles(geminiDir: string, prefix = "", depth = 0): CollectedAuthFile[] {
  if (depth > 3) return [];
  const dir = prefix ? resolve(geminiDir, prefix) : geminiDir;
  let dirStat: Stats;
  try {
    dirStat = lstatSync(dir);
  } catch {
    return [];
  }
  if (!dirStat.isDirectory()) return [];

  const result: CollectedAuthFile[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }

  for (const name of entries) {
    const full = resolve(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    let st: Stats;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      if (SKIP_DIRS.has(name.toLowerCase())) continue;
      result.push(...collectAuthFiles(geminiDir, rel, depth + 1));
    } else if (st.isFile()) {
      if (isSkippableAuthFile(name)) continue;
      if (st.size > MAX_AUTH_FILE_BYTES) continue;
      result.push({ relPath: rel, fullPath: full, mtimeMs: st.mtimeMs });
    }
  }
  return result;
}

/** Newest mtime among OAuth/token files in `geminiDir`, or 0 when absent. */
function newestOAuthMtimeMs(geminiDir: string): number {
  let newest = 0;
  for (const file of collectAuthFiles(geminiDir)) {
    if (/oauth|token/i.test(file.relPath) && file.mtimeMs > newest) {
      newest = file.mtimeMs;
    }
  }
  return newest;
}

/**
 * Copy system-wide Antigravity credentials into a mind's `.mind/gemini/` directory
 * when system credentials exist and either the mind has no OAuth token yet, `force`
 * is set, or the system credentials are newer than the mind's own token file.
 *
 * Uses `writeMindFile` so symlink/FIFO attacks under OS-user isolation are refused.
 */
export async function syncSystemAntigravityAuthToMind(
  baseDir: string,
  baseName: string,
  opts?: { force?: boolean },
): Promise<boolean> {
  const sysDir = systemAntigravityAuthDir();
  const sysMtime = newestOAuthMtimeMs(sysDir);
  if (sysMtime === 0) return false;

  const mindGeminiDir = resolve(baseDir, ".mind", "gemini");
  if (!opts?.force) {
    const mindMtime = newestOAuthMtimeMs(mindGeminiDir);
    if (mindMtime >= sysMtime) return false;
  }

  const files = collectAuthFiles(sysDir);
  if (files.length === 0) return false;

  const owner = await mindFileOwner(baseName);
  await ensureMindDir(baseDir, ".mind/gemini", owner);

  let copied = 0;
  for (const file of files) {
    const data = readFileSync(file.fullPath);
    await writeMindFile(baseDir, join(".mind/gemini", file.relPath), data, {
      owner,
      mode: 0o600,
    });
    copied++;
  }
  if (isIsolationEnabled()) {
    await chownMindDir(mindGeminiDir, baseName);
  }
  return copied > 0;
}

/** Inspect how an Antigravity mind is currently authenticated. */
export async function getMindAntigravityAuthStatus(
  mindName: string,
): Promise<MindAntigravityAuthStatus> {
  const agyAvailable = await isAgyAvailable();
  if (await hasAntigravityOAuthFile(mindName)) {
    return { authenticated: true, source: "mind", agyAvailable };
  }
  if (hasSystemAntigravityAuth()) {
    return { authenticated: true, source: "system", agyAvailable };
  }
  if (
    (await resolveApiKey("google")) ||
    process.env.GEMINI_API_KEY ||
    loadMergedEnv(mindName).GEMINI_API_KEY
  ) {
    return { authenticated: true, source: "api_key", agyAvailable };
  }
  return { authenticated: false, source: "none", agyAvailable };
}

/** Extract the Google OAuth URL printed by `agy acp --login`. */
export function extractAntigravityAuthUrl(text: string): string | null {
  const match = text.match(/https:\/\/accounts\.google\.com\/[^\s]+/);
  if (match) return match[0];
  const fallback = text.match(/https:\/\/[^\s]+/);
  return fallback ? fallback[0] : null;
}

/** Extract the last human-readable error line from `agy acp --login` output. */
function extractLoginError(output: string, exitCode: number | null): string {
  const lines = output
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/couldn't log in|error|failed|denied|invalid/i.test(lines[i])) {
      return lines[i];
    }
  }
  return exitCode !== null
    ? `Antigravity login exited with code ${exitCode}`
    : "Antigravity login failed";
}

/**
 * Start a non-interactive-browser `agy acp --login` subprocess (`NO_BROWSER=1`)
 * that emits a Google OAuth URL and accepts the authorization code or callback URL
 * on stdin. Works for both local and remote web UI sessions.
 */
export async function startAntigravityLogin(opts: {
  /** Target mind name for per-mind login, or omitted for system-wide provider auth. */
  mind?: string;
  onUrl?: (url: string) => void;
  signal?: AbortSignal;
}): Promise<AntigravityLoginSession> {
  if (!(await isAgyAvailable())) {
    throw new Error(
      "The `agy` (Antigravity) CLI was not found on PATH. Install Antigravity CLI first.",
    );
  }

  let geminiDir: string;
  let cwd: string;
  let spawnCmd = "agy";
  let spawnArgs: string[];
  const env: NodeJS.ProcessEnv = {
    ...buildMindBaseEnv(),
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    NO_BROWSER: "1",
  };

  if (opts.mind) {
    const { baseName, baseDir } = await resolveMindBaseDir(opts.mind);
    const owner = await mindFileOwner(baseName);
    geminiDir = await ensureMindDir(baseDir, ".mind/gemini", owner);
    cwd = resolve(baseDir, "home");
    spawnArgs = ["acp", "--login", "--gemini-dir", geminiDir];
    if (isIsolationEnabled()) {
      [spawnCmd, spawnArgs] = await wrapForIsolation(spawnCmd, spawnArgs, baseName);
      env.HOME = cwd;
    }
  } else {
    geminiDir = systemAntigravityAuthDir();
    mkdirSync(geminiDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(geminiDir, 0o700);
    } catch {
      // Best-effort permission tightening
    }
    cwd = geminiDir;
    spawnArgs = ["acp", "--login", "--gemini-dir", geminiDir];
  }

  const child: ChildProcess = spawn(spawnCmd, spawnArgs, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let aborted = false;
  let settled = false;
  let urlFound = false;
  let combinedOutput = "";

  const killChild = () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill("SIGTERM");
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {}
        }
      }, 2000).unref();
    } catch {}
  };

  const abort = () => {
    if (aborted) return;
    aborted = true;
    killChild();
  };

  const onAbortSignal = () => abort();
  opts.signal?.addEventListener("abort", onAbortSignal, { once: true });

  const timeout = setTimeout(() => {
    abort();
  }, LOGIN_TIMEOUT_MS);
  timeout.unref();

  const handleChunk = (chunk: Buffer) => {
    const text = chunk.toString();
    combinedOutput += text;
    if (combinedOutput.length > 32_768) {
      combinedOutput = combinedOutput.slice(-16_384);
    }
    if (!urlFound) {
      const url = extractAntigravityAuthUrl(combinedOutput);
      if (url) {
        urlFound = true;
        opts.onUrl?.(url);
      }
    }
  };

  child.stdout?.on("data", handleChunk);
  child.stderr?.on("data", handleChunk);

  let session!: AntigravityLoginSession;

  const done = new Promise<void>((resolveDone, rejectDone) => {
    const cleanup = () => {
      clearTimeout(timeout);
      opts.signal?.removeEventListener("abort", onAbortSignal);
      activeLogins.delete(session);
    };

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectDone(err);
    });

    child.once("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code === 0) {
        resolveDone();
      } else if (aborted) {
        rejectDone(new Error("Antigravity login cancelled"));
      } else {
        rejectDone(
          new Error(extractLoginError(combinedOutput, code) + (signal ? ` (${signal})` : "")),
        );
      }
    });
  });

  session = {
    submitCode(code: string) {
      if (settled || aborted) return;
      const clean = code.replace(/[\r\n]+/g, "").trim();
      if (!clean || !child.stdin || child.stdin.destroyed || !child.stdin.writable) return;
      child.stdin.write(`${clean}\n`);
    },
    done,
    abort,
  };

  activeLogins.add(session);
  return session;
}

/** Abort any in-flight `agy acp --login` subprocesses on daemon shutdown. */
export function closeAllAntigravityLogins(): void {
  for (const session of [...activeLogins]) {
    session.abort();
  }
}
