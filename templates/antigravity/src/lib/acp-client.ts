import { type ChildProcess, spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import {
  type ClientConnection,
  type ContentBlock,
  client,
  type LoadSessionResponse,
  type McpServer,
  type NewSessionResponse,
  ndJsonStream,
  PROTOCOL_VERSION,
  type PromptResponse,
  type SessionNotification,
  type SessionUpdate,
} from "@agentclientprotocol/sdk/unstable";
import { log, warn } from "./logger.js";

/** JSON-RPC error code returned by `agy acp` when the session is not logged in. */
export const ACP_AUTH_REQUIRED_CODE = -32000;

export function isAuthRequiredError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; message?: unknown };
  if (e.code === ACP_AUTH_REQUIRED_CODE) return true;
  if (typeof e.message === "string" && /authentication required/i.test(e.message)) return true;
  return false;
}

export type AgyProcessOptions = {
  cwd: string;
  geminiDir: string;
  sessionName?: string;
  sandbox?: boolean;
  /** Default true for live minds; false for read-only side calls. */
  skipPermissions?: boolean;
  /** Default true; set false for lean summarization calls. */
  includeDefaultCustomizations?: boolean;
  onUpdate?: (update: SessionUpdate, notification: SessionNotification) => void;
};

export type AgyClient = {
  readonly alive: boolean;
  newSession(opts: {
    cwd: string;
    systemPrompt?: string;
    mcpServers?: McpServer[];
  }): Promise<NewSessionResponse>;
  loadSession(opts: {
    sessionId: string;
    cwd: string;
    mcpServers?: McpServer[];
  }): Promise<LoadSessionResponse>;
  resumeSession(opts: { sessionId: string; cwd: string; mcpServers?: McpServer[] }): Promise<void>;
  setConfigOption(sessionId: string, configId: string, value: string): Promise<void>;
  prompt(sessionId: string, prompt: ContentBlock[]): Promise<PromptResponse>;
  cancel(sessionId: string): Promise<void>;
  closeSession(sessionId: string): Promise<void>;
  close(): Promise<void>;
};

/**
 * Spawn an unmodified `agy acp` subprocess connected via `@agentclientprotocol/sdk/unstable`.
 *
 * Uses `--gemini-dir <abs>` + `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` so all Antigravity state
 * and file-based OAuth tokens stay strictly inside the mind's `.mind/gemini` directory across
 * macOS, Linux, Docker, and OS-user isolation without any OS keyring dependency.
 */
export async function startAgyClient(opts: AgyProcessOptions): Promise<AgyClient> {
  const args = ["acp", "--gemini-dir", opts.geminiDir];
  if (opts.skipPermissions !== false) args.push("--dangerously-skip-permissions");
  if (opts.sandbox) args.push("--sandbox");
  if (opts.includeDefaultCustomizations === false) {
    args.push("--include-default-customizations=false");
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
  };
  if (opts.sessionName) env.VOLUTE_SESSION = opts.sessionName;
  else delete env.VOLUTE_SESSION;

  const child: ChildProcess = spawn("agy", args, {
    cwd: opts.cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  if (!child.stdin || !child.stdout) {
    child.kill();
    throw new Error("Failed to open stdio pipes for agy acp");
  }

  let exited = false;
  const exitPromise = new Promise<void>((resolve) => {
    child.once("exit", (code, signal) => {
      exited = true;
      if (code && code !== 0 && signal !== "SIGTERM" && signal !== "SIGKILL") {
        warn("agy", `agy acp exited with code ${code}${signal ? ` (${signal})` : ""}`);
      }
      resolve();
    });
    child.once("error", (err) => {
      exited = true;
      warn("agy", "agy acp spawn error:", err);
      resolve();
    });
  });

  // Drain stderr so logs never block the pipe; keep recent lines for diagnostics.
  const stderrRing: string[] = [];
  child.stderr?.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString().split("\n")) {
      if (!line.trim()) continue;
      stderrRing.push(line);
      if (stderrRing.length > 40) stderrRing.shift();
    }
  });

  const app = client()
    .onRequest("session/request_permission", async ({ params }) => {
      if (opts.skipPermissions === false) {
        return { outcome: { outcome: "cancelled" } };
      }
      const allow =
        params.options.find((o) => o.kind === "allow_once" || o.kind === "allow_always") ??
        params.options[0];
      if (!allow) return { outcome: { outcome: "cancelled" } };
      return { outcome: { outcome: "selected", optionId: allow.optionId } };
    })
    .onNotification("session/update", ({ params: notification }) => {
      try {
        opts.onUpdate?.(notification.update, notification);
      } catch (err) {
        warn("agy", "session/update handler threw:", err);
      }
    });

  const stream = ndJsonStream(
    Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
  );
  const connection: ClientConnection = app.connect(stream);

  try {
    await connection.agent.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: "volute-antigravity", version: "0.1.0" },
    });
  } catch (err) {
    connection.close();
    child.kill("SIGTERM");
    throw err;
  }

  async function withApiKeyFallback<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (isAuthRequiredError(err) && process.env.GEMINI_API_KEY) {
        log("agy", "oauth session absent; authenticating with GEMINI_API_KEY");
        await connection.agent.request("authenticate", { methodId: "gemini-api-key" });
        return await fn();
      }
      throw err;
    }
  }

  return {
    get alive() {
      return !exited && !connection.signal.aborted;
    },

    async newSession({ cwd, systemPrompt, mcpServers = [] }) {
      return withApiKeyFallback(() =>
        connection.agent.request("session/new", {
          cwd,
          mcpServers,
          ...(systemPrompt
            ? { _meta: { antigravity: { systemPrompt: { append: systemPrompt } } } }
            : {}),
        }),
      );
    },

    async loadSession({ sessionId, cwd, mcpServers = [] }) {
      return withApiKeyFallback(() =>
        connection.agent.request("session/load", {
          sessionId,
          cwd,
          mcpServers,
        }),
      );
    },

    async resumeSession({ sessionId, cwd, mcpServers = [] }) {
      await withApiKeyFallback(() =>
        connection.agent.request("session/resume", {
          sessionId,
          cwd,
          mcpServers,
        }),
      );
    },

    async setConfigOption(sessionId, configId, value) {
      await connection.agent.request("session/set_config_option", {
        sessionId,
        configId,
        value,
      });
    },

    async prompt(sessionId, promptBlocks) {
      return connection.agent.request("session/prompt", {
        sessionId,
        prompt: promptBlocks,
      });
    },

    async cancel(sessionId) {
      await connection.agent.notify("session/cancel", { sessionId });
    },

    async closeSession(sessionId) {
      try {
        await connection.agent.request("session/close", { sessionId });
      } catch {
        // Ignore if session already closed or process exiting
      }
    },

    async close() {
      connection.close();
      if (!exited) {
        child.kill("SIGTERM");
        const timeout = setTimeout(() => {
          if (!exited) child.kill("SIGKILL");
        }, 3000);
        await exitPromise;
        clearTimeout(timeout);
      }
    },
  };
}
