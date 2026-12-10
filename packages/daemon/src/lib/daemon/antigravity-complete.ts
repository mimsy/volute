import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { chown } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import {
  type ClientConnection,
  client,
  ndJsonStream,
  PROTOCOL_VERSION,
} from "@agentclientprotocol/sdk/unstable";
import { BACKGROUND_COMPLETION_TIMEOUT_MS, type CompletionOutcome } from "../ai-service.js";
import {
  isAgyAvailable,
  resolveMindBaseDir,
  saveAntigravityModels,
} from "../antigravity-catalog.js";
import { isIsolationEnabled, mindFileOwner, wrapForIsolation } from "../mind/isolation.js";
import { isSandboxEnabled } from "../mind/sandbox.js";
import log from "../util/logger.js";
import { buildMindBaseEnv } from "../util/mind-env.js";
import { syncSystemAntigravityAuthToMind } from "./antigravity-auth.js";

const alog = log.child("agy-complete");

const IDLE_TIMEOUT_MS = 60_000;
const ACP_AUTH_REQUIRED_CODE = -32000;

function isAuthRequired(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; message?: unknown };
  return (
    e.code === ACP_AUTH_REQUIRED_CODE ||
    (typeof e.message === "string" && /authentication required/i.test(e.message))
  );
}

type PooledWorker = {
  child: ChildProcess;
  connection: ClientConnection;
  tmpDir: string;
  activeText: string;
  activeSessionId: string | null;
  busy: Promise<void>;
  /** Whether this worker's account models have been merged into the catalog. */
  modelsReported: boolean;
  idleTimer?: NodeJS.Timeout;
  closed: boolean;
};

const pool = new Map<string, PooledWorker>();

async function teardownWorker(key: string, worker: PooledWorker): Promise<void> {
  if (worker.closed) return;
  worker.closed = true;
  if (pool.get(key) === worker) pool.delete(key);
  if (worker.idleTimer) clearTimeout(worker.idleTimer);
  try {
    worker.connection.close();
  } catch {}
  try {
    worker.child.kill("SIGTERM");
    // A hung agy is the reason some teardowns happen at all; don't trust it to exit.
    setTimeout(() => {
      if (worker.child.exitCode === null && worker.child.signalCode === null) {
        worker.child.kill("SIGKILL");
      }
    }, 3000).unref();
  } catch {}
  try {
    rmSync(worker.tmpDir, { recursive: true, force: true });
  } catch {}
}

function armIdleTimer(key: string, worker: PooledWorker): void {
  if (worker.idleTimer) clearTimeout(worker.idleTimer);
  worker.idleTimer = setTimeout(() => {
    teardownWorker(key, worker).catch(() => {});
  }, IDLE_TIMEOUT_MS);
  worker.idleTimer.unref();
}

async function getOrStartWorker(
  baseName: string,
  baseDir: string,
  geminiDir: string,
  apiKey?: string,
): Promise<PooledWorker> {
  const existing = pool.get(baseName);
  if (existing && !existing.closed && !existing.connection.signal.aborted) {
    if (existing.idleTimer) clearTimeout(existing.idleTimer);
    return existing;
  }

  // Empty temp cwd so the summarization process sees no workspace files or rules.
  const tmpDir = mkdtempSync(resolve(tmpdir(), `volute-agy-sum-${baseName}-`));
  let cmd = "agy";
  let args = ["acp", "--gemini-dir", geminiDir, "--include-default-customizations=false"];
  if (isIsolationEnabled()) {
    // The dir is the daemon's (root, 0700) until handed over; agy runs in it as the mind.
    const owner = await mindFileOwner(baseName);
    if (owner) await chown(tmpDir, owner.uid, owner.gid);
    [cmd, args] = await wrapForIsolation(cmd, args, baseName);
  } else if (isSandboxEnabled()) {
    // Same boundary the mind's own agy runs under (VOLUTE_AGY_SANDBOX): this process reads
    // a gemini dir the mind can write, so it gets no more reach than the mind has.
    args.push("--sandbox");
  }

  const env: NodeJS.ProcessEnv = {
    ...buildMindBaseEnv(),
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    ...(apiKey ? { GEMINI_API_KEY: apiKey } : {}),
  };
  if (isIsolationEnabled()) {
    env.HOME = resolve(baseDir, "home");
  }

  const child = spawn(cmd, args, {
    cwd: tmpDir,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  if (!child.stdin || !child.stdout) {
    child.kill();
    rmSync(tmpDir, { recursive: true, force: true });
    throw new Error("Failed to open stdio pipes for agy acp");
  }

  // Drain stderr to prevent buffer backpressure
  child.stderr?.resume();

  const worker: PooledWorker = {
    child,
    connection: undefined as unknown as ClientConnection,
    tmpDir,
    activeText: "",
    activeSessionId: null,
    busy: Promise.resolve(),
    modelsReported: false,
    closed: false,
  };

  const app = client()
    // Strictly read-only: reject every permission prompt.
    .onRequest("session/request_permission", async () => ({
      outcome: { outcome: "cancelled" },
    }))
    .onNotification("session/update", ({ params: notification }) => {
      if (notification.sessionId !== worker.activeSessionId) return;
      const u = notification.update;
      if (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text") {
        worker.activeText += u.content.text;
      }
    });

  const stream = ndJsonStream(
    Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
  );
  worker.connection = app.connect(stream);

  child.once("exit", () => {
    teardownWorker(baseName, worker).catch(() => {});
  });

  try {
    await worker.connection.agent.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: "volute-daemon-summarizer", version: "0.1.0" },
    });
  } catch (err) {
    await teardownWorker(baseName, worker);
    throw err;
  }

  pool.set(baseName, worker);
  return worker;
}

/**
 * Run a read-only, single-turn text completion through a mind's own `agy acp` harness
 * so turn/day/week/month summaries stay in the mind's own model and voice.
 *
 * Reuses a warm per-mind `agy acp` worker with a 60s idle timeout. Returns
 * `{ status: "unconfigured" }` when `agy` is unavailable or the mind is not yet logged in.
 */
export async function completeWithAntigravity(
  mind: string,
  systemPrompt: string,
  userMessage: string,
  modelId: string,
  apiKey?: string,
  timeoutMs = BACKGROUND_COMPLETION_TIMEOUT_MS,
): Promise<CompletionOutcome> {
  if (!(await isAgyAvailable())) return { status: "unconfigured" };

  const { baseName, baseDir } = await resolveMindBaseDir(mind);
  try {
    await syncSystemAntigravityAuthToMind(baseDir, baseName);
  } catch (err) {
    alog.warn(`failed to sync system Antigravity auth for ${mind}`, log.errorData(err));
  }
  const geminiDir = resolve(baseDir, ".mind", "gemini");
  const bareModel = modelId.startsWith("antigravity:")
    ? modelId.slice("antigravity:".length)
    : modelId;

  let worker: PooledWorker;
  try {
    worker = await getOrStartWorker(baseName, baseDir, geminiDir, apiKey);
  } catch (err) {
    alog.warn(`failed to start agy acp summarizer for ${mind}`, log.errorData(err));
    return { status: "failed" };
  }

  let sessionId: string | null = null;
  const work = async (): Promise<CompletionOutcome> => {
    const openSession = () =>
      worker.connection.agent.request("session/new", {
        cwd: worker.tmpDir,
        mcpServers: [],
        _meta: { antigravity: { systemPrompt: { append: systemPrompt } } },
      });

    let sess: Awaited<ReturnType<typeof openSession>>;
    try {
      sess = await openSession();
    } catch (err) {
      if (isAuthRequired(err) && apiKey) {
        await worker.connection.agent.request("authenticate", { methodId: "gemini-api-key" });
        sess = await openSession();
      } else if (isAuthRequired(err)) {
        return { status: "unconfigured" };
      } else {
        throw err;
      }
    }

    sessionId = sess.sessionId;
    worker.activeSessionId = sessionId;
    worker.activeText = "";

    // The catalog is learned here, from the daemon's own agy session — never from a
    // mind's report, which any mind token could forge for the whole install.
    if (!worker.modelsReported) {
      worker.modelsReported = true;
      const modelOpt = (
        sess.configOptions as Array<{ id: string; options?: unknown }> | undefined
      )?.find((o) => o.id === "model");
      if (Array.isArray(modelOpt?.options)) {
        saveAntigravityModels(
          modelOpt.options.filter(
            (o): o is { value: string; name?: string } => typeof o?.value === "string",
          ),
        );
      }
    }

    if (bareModel) {
      await worker.connection.agent
        .request("session/set_config_option", {
          sessionId,
          configId: "model",
          value: bareModel,
        })
        .catch(() => {});
    }
    await worker.connection.agent
      .request("session/set_config_option", {
        sessionId,
        configId: "thought_level",
        value: "low",
      })
      .catch(() => {});

    await worker.connection.agent.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: userMessage }],
    });

    const text = worker.activeText.trim();
    return text ? { status: "ok", text } : { status: "failed" };
  };

  // Serialize calls on the pooled worker so activeText/activeSessionId don't interleave.
  const run = async (): Promise<CompletionOutcome> => {
    if (worker.closed) return { status: "failed" };
    let timer: NodeJS.Timeout | undefined;
    try {
      // The caller's deadline only abandons its promise. Without one here, a hung agy
      // holds `worker.busy` forever and every later summary for this mind queues behind it.
      return await Promise.race([
        work(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("agy acp summary timed out")), timeoutMs);
        }),
      ]);
    } catch (err) {
      if (isAuthRequired(err)) return { status: "unconfigured" };
      alog.warn(`antigravity summary failed for ${mind}`, log.errorData(err));
      await teardownWorker(baseName, worker);
      return { status: "failed" };
    } finally {
      clearTimeout(timer);
      worker.activeSessionId = null;
      worker.activeText = "";
      if (sessionId && !worker.closed) {
        await worker.connection.agent.request("session/close", { sessionId }).catch(() => {});
      }
      if (!worker.closed) armIdleTimer(baseName, worker);
    }
  };

  const result = worker.busy.then(run, run);
  worker.busy = result.then(
    () => {},
    () => {},
  );
  return result;
}

/** Tear down a single mind's warm summarization worker (e.g. after re-authentication). */
export async function closeAntigravityCompletionForMind(baseName: string): Promise<void> {
  const worker = pool.get(baseName);
  if (worker) await teardownWorker(baseName, worker);
}

/** Tear down all warm summarization workers on daemon shutdown. */
export async function closeAllAntigravityCompletions(): Promise<void> {
  const entries = [...pool.entries()];
  await Promise.all(entries.map(([key, worker]) => teardownWorker(key, worker)));
}
