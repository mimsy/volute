import { createHash } from "node:crypto";
import { resolve as resolvePath } from "node:path";
import type { McpServer, SessionUpdate } from "@agentclientprotocol/sdk/unstable";
import { type AgyClient, isAuthRequiredError, startAgyClient } from "./lib/acp-client.js";
import { flushFileChanges, trackFileChange } from "./lib/auto-commit.js";
import { extractText, toAcpPrompt } from "./lib/content.js";
import {
  countSdkInstructionTokens,
  countSkillDescriptionTokens,
  countSystemPromptTokens,
  readSdkInstructions,
  readSkillDescriptions,
} from "./lib/context-breakdown.js";
import {
  daemonEmit,
  daemonNotice,
  daemonRecollection,
  type EventType,
} from "./lib/daemon-client.js";
import { discoverHooks, runHooks } from "./lib/hook-loader.js";
import { createIdentityNotice, snapshotIdentityFiles } from "./lib/identity-watch.js";
import { log, warn } from "./lib/logger.js";
import { buildSeededNote, type SeedCause } from "./lib/seed-note.js";
import { createSessionStore, lostRealContext } from "./lib/session-store.js";
import {
  getStartupContext,
  loadPrompts,
  loadSubagents,
  type StartupSource,
  type SubagentConfig,
} from "./lib/startup.js";
import {
  type SubagentOutcome,
  type SubagentServer,
  startSubagentServer,
} from "./lib/subagent-server.js";
import {
  appendTailTurn,
  buildSeamTranscript,
  readTailTurns,
  tailTurnsToContextMessages,
} from "./lib/tail-log.js";
import { threadRef } from "./lib/thread-ref.js";
import {
  extractToolInput,
  extractToolOutput,
  extractTouchedPaths,
  isWriteTool,
  normalizeToolName,
} from "./lib/tool-map.js";
import { filterEvent, loadTransparencyPreset } from "./lib/transparency.js";
import { newModelContext, turnContextFor } from "./lib/turn-context.js";
import type {
  HandlerMeta,
  HandlerResolver,
  Listener,
  MessageHandler,
  VoluteContentPart,
  VoluteEvent,
} from "./lib/types.js";
import type { ContextInfo, ContextMessages, SessionContextInfo } from "./lib/volute-server.js";

const DEFAULT_IDLE_MINUTES = 30;
const DEFAULT_COLD_RESET_MINUTES = 55;
const DEFAULT_SEED_TOKENS = 10_000;
const TAIL_ONLY_SEED_TOKENS = 30_000;
const MAX_CONSECUTIVE_ROTATIONS = 3;
const SUBAGENT_TIMEOUT_MS = 15 * 60_000;

type QueuedMessage = {
  content: VoluteContentPart[];
  meta: HandlerMeta;
};

type ActiveTool = {
  id: string;
  rawName: string;
  name: string;
  input: Record<string, unknown>;
  isWrite: boolean;
  paths: Set<string>;
};

type AgySession = {
  name: string;
  client: AgyClient | null;
  sessionId: string | null;
  listeners: Set<Listener>;
  messageQueue: QueuedMessage[];
  processing: boolean;
  currentMessageId?: string;
  messageChannels: Map<string, string>;
  replyInstructionsFired: boolean;
  eventNoteFired: boolean;
  startupSource: StartupSource | null;
  contextTokens: number;
  contextWindow?: number;
  lastActivityAt: number;
  seeded: boolean;
  seededArchivedAt: number | null;
  seededCause: SeedCause;
  seededRecollection: boolean;
  seededTranscript: string;
  rotationPending: boolean;
  consecutiveRotations: number;
  committed: boolean;
  identityWatcher: { check(): string | null } | null;
  /** Hash of the system prompt this session was created with (agy never reloads it). */
  promptHash: string | null;
  pendingIdentityNotice: string | null;
  /** Suppress replayed notifications while `session/load` is running. */
  replaying: boolean;
  /** Per-turn streaming accumulators. */
  turnThinking: string;
  turnText: string;
  turnTools: Map<string, ActiveTool>;
  completedTools: Array<{ name: string; input: string; output?: string; isError?: boolean }>;
  activeSubagents: Set<() => void>;
};

const preset = loadTransparencyPreset();

function stripProviderPrefix(model: string | undefined): string | undefined {
  if (!model) return undefined;
  return model.startsWith("antigravity:") ? model.slice("antigravity:".length) : model;
}

function mapThoughtLevel(
  level: string | undefined,
): "low" | "medium" | "high" | "xhigh" | undefined {
  if (!level || level === "off") return undefined;
  if (level === "minimal" || level === "low") return "low";
  if (level === "medium" || level === "high" || level === "xhigh") return level;
  if (level === "max") return "xhigh";
  return undefined;
}

function emit(
  session: AgySession,
  event: {
    type: EventType;
    content?: string;
    metadata?: Record<string, unknown>;
    covers?: string[];
  },
): Promise<void> {
  const channel = session.currentMessageId
    ? session.messageChannels.get(session.currentMessageId)
    : undefined;
  const filtered = filterEvent(preset, {
    ...event,
    session: session.name,
    channel,
    messageId: session.currentMessageId,
  });
  return filtered ? daemonEmit(filtered) : Promise.resolve();
}

function hashPrompt(prompt: string): string {
  return createHash("sha256").update(prompt).digest("hex");
}

export function createMind(options: {
  loadSystemPrompt: () => string;
  cwd: string;
  mindDir: string;
  model?: string;
  thinkingLevel?: string;
  sessionsDir: string;
  maxContextTokens?: number;
  sessionIdleMinutes?: number;
  seedTokens?: number;
  coldResetMinutes?: number;
  recollection?: boolean;
  subagents?: Record<string, SubagentConfig>;
}): {
  resolve: HandlerResolver;
  getContextInfo: () => Promise<ContextInfo>;
  getContextMessages: () => Promise<ContextMessages>;
  reapAllSessions: () => Promise<void>;
} {
  const prompts = loadPrompts();
  const sessionStore = createSessionStore(options.sessionsDir);
  const sessions = new Map<string, AgySession>();
  const hooksDir = resolvePath(options.cwd, ".local/hooks");
  const maxContextTokens = options.maxContextTokens;
  const recollection = options.recollection !== false;
  const seedTokens = options.seedTokens;
  const idleMinutes = options.sessionIdleMinutes ?? DEFAULT_IDLE_MINUTES;
  const coldResetMs = (options.coldResetMinutes ?? DEFAULT_COLD_RESET_MINUTES) * 60_000;
  const useSandbox = process.env.VOLUTE_AGY_SANDBOX === "1";

  // Variants share their parent's OS user and `.mind/gemini` directory.
  const baseMindDir = process.env.VOLUTE_PARENT_MIND_DIR || options.mindDir;
  const geminiDir = resolvePath(baseMindDir, ".mind/gemini");

  const targetModel = stripProviderPrefix(options.model);
  const targetThoughtLevel = mapThoughtLevel(options.thinkingLevel);

  let systemPrompt = options.loadSystemPrompt();
  let authNoticed = false;
  let shuttingDown = false;

  // --- Subagents (config-driven MCP server) ---
  const subagents = new Map(Object.entries(loadSubagents(options.subagents, options.cwd)));
  let subagentServer: SubagentServer | null = null;
  const subagentsReady: Promise<void> =
    subagents.size === 0
      ? Promise.resolve()
      : startSubagentServer(
          [...subagents].map(([name, def]) => ({
            name,
            description: `Your ${name} subagent: ${def.description}`,
          })),
          (sessionName, subName, prompt) => runSubagent(sessionName, subName, prompt),
        ).then(
          (server) => {
            subagentServer = server;
          },
          (err) => warn("mind", "failed to offer subagents, running without them:", err),
        );

  function mcpServersFor(sessionName: string): McpServer[] {
    if (!subagentServer) return [];
    return [
      {
        type: "http",
        name: "volute-subagents",
        url: subagentServer.url(sessionName),
        headers: [{ name: "Authorization", value: `Bearer ${subagentServer.token}` }],
      },
    ];
  }

  async function runSubagent(
    parentSessionName: string,
    subName: string,
    prompt: string,
  ): Promise<SubagentOutcome> {
    const def = subagents.get(subName);
    if (!def) return { text: `Unknown subagent: ${subName}`, isError: true };
    const parent = sessions.get(parentSessionName);
    let subText = "";
    let agy: AgyClient | null = null;
    let timer: NodeJS.Timeout | undefined;

    try {
      agy = await startAgyClient({
        cwd: options.cwd,
        geminiDir,
        sessionName: parentSessionName,
        sandbox: useSandbox,
        onUpdate: (u) => {
          if (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text") {
            subText += u.content.text;
          }
        },
      });
      const sess = await agy.newSession({
        cwd: options.cwd,
        systemPrompt: def.prompt,
      });
      const subModel = stripProviderPrefix(def.model) ?? targetModel;
      if (subModel) {
        await agy.setConfigOption(sess.sessionId, "model", subModel).catch(() => {});
      }
      if (targetThoughtLevel) {
        await agy
          .setConfigOption(sess.sessionId, "thought_level", targetThoughtLevel)
          .catch(() => {});
      }

      const stop = () => {
        agy?.cancel(sess.sessionId).catch(() => {});
        agy?.close().catch(() => {});
      };
      parent?.activeSubagents.add(stop);
      timer = setTimeout(stop, SUBAGENT_TIMEOUT_MS);

      try {
        await agy.prompt(sess.sessionId, [{ type: "text", text: prompt }]);
        return { text: subText || "(no response)" };
      } finally {
        clearTimeout(timer);
        parent?.activeSubagents.delete(stop);
        await agy.closeSession(sess.sessionId);
      }
    } catch (err) {
      return {
        text: `Subagent "${subName}" failed: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
      };
    } finally {
      if (timer) clearTimeout(timer);
      await agy?.close().catch(() => {});
    }
  }

  function broadcastToSession(session: AgySession, event: VoluteEvent) {
    const tagged =
      session.currentMessageId != null ? { ...event, messageId: session.currentMessageId } : event;
    for (const listener of session.listeners) {
      try {
        listener(tagged);
      } catch (err) {
        log("mind", "listener threw during broadcast:", err);
      }
    }
  }

  function isEphemeral(name: string): boolean {
    return name.startsWith("new-");
  }

  async function buildSeedFor(
    sessionName: string,
    _cause: SeedCause,
    archivedAtMs: number | null,
  ): Promise<{ transcript: string; hasRecollection: boolean; hasTail: boolean }> {
    if (seedTokens === 0) {
      return { transcript: "", hasRecollection: false, hasTail: false };
    }
    const turns = readTailTurns(options.sessionsDir, sessionName);
    let recallEntries: unknown[] = [];
    if (recollection) {
      const before = new Date(archivedAtMs ?? Date.now()).toISOString();
      const budget = seedTokens ?? DEFAULT_SEED_TOKENS;
      const preview = buildSeamTranscript({ turns, tokenBudget: budget });
      try {
        recallEntries = await daemonRecollection({
          before,
          tailStartedAt: preview.tailStartedAt,
        });
      } catch (err) {
        log("mind", `session "${sessionName}": recollection unavailable, seeding tail only:`, err);
      }
    }
    const effectiveBudget =
      seedTokens !== undefined
        ? seedTokens
        : recallEntries.length > 0
          ? DEFAULT_SEED_TOKENS
          : TAIL_ONLY_SEED_TOKENS;
    const built = buildSeamTranscript({
      turns,
      tokenBudget: effectiveBudget,
      recollection: recallEntries,
    });
    return {
      transcript: built.text,
      hasRecollection: built.hasRecollection,
      hasTail: built.hasTail,
    };
  }

  function refreshSystemPrompt(session: AgySession): string {
    const snap = snapshotIdentityFiles(options.cwd);
    try {
      systemPrompt = options.loadSystemPrompt();
    } catch (err) {
      warn("mind", "failed to reload system prompt, keeping last good copy:", err);
    }
    session.identityWatcher = createIdentityNotice(options.cwd, {
      // 0, not `idleMinutes`: an idle resume reattaches the same agy session and its
      // prompt, so the notice must not name it as a boundary that loads the edit.
      sessionIdleMinutes: 0,
      mechanicsDoc: { file: "GEMINI.md", staleLine: "restarts you immediately" },
      baseline: snap,
    });
    session.pendingIdentityNotice = null;
    return systemPrompt;
  }

  function handleUpdate(session: AgySession, update: SessionUpdate): void {
    if (session.replaying) return;

    switch (update.sessionUpdate) {
      case "agent_thought_chunk": {
        if (update.content.type === "text" && update.content.text) {
          session.turnThinking += update.content.text;
        }
        break;
      }

      case "agent_message_chunk": {
        if (update.content.type === "text" && update.content.text) {
          session.turnText += update.content.text;
          broadcastToSession(session, { type: "text", content: update.content.text });
        }
        break;
      }

      case "tool_call": {
        const input = extractToolInput(update);
        const name = normalizeToolName(update.name ?? update.title);
        const paths = new Set(extractTouchedPaths(update));
        const active: ActiveTool = {
          id: update.toolCallId,
          rawName: update.name ?? update.title,
          name,
          input,
          isWrite: isWriteTool(update),
          paths,
        };
        session.turnTools.set(update.toolCallId, active);
        broadcastToSession(session, { type: "tool_use", name, input });
        emit(session, {
          type: "tool_use",
          content: JSON.stringify(input),
          metadata: { name, id: update.toolCallId },
        }).catch(() => {});
        break;
      }

      case "tool_call_update": {
        const existing = session.turnTools.get(update.toolCallId);
        const paths = extractTouchedPaths(update);
        if (existing) {
          for (const p of paths) existing.paths.add(p);
          if (isWriteTool(update)) existing.isWrite = true;
        }
        if (update.status === "completed" || update.status === "failed") {
          const isError = update.status === "failed";
          const output = extractToolOutput(update);
          const name = existing?.name ?? normalizeToolName(update.name ?? update.title);
          const input = existing?.input ?? extractToolInput(update);

          broadcastToSession(session, { type: "tool_result", output, is_error: isError });
          emit(session, {
            type: "tool_result",
            content: output,
            metadata: { name, id: update.toolCallId, is_error: isError },
          }).catch(() => {});

          session.completedTools.push({
            name,
            input: JSON.stringify(input),
            output,
            isError,
          });

          if (!isError && (existing?.isWrite || isWriteTool(update))) {
            const touched = existing ? [...existing.paths] : paths;
            for (const p of touched) trackFileChange(p, options.cwd);
          }

          if (session.identityWatcher) {
            const notice = session.identityWatcher.check();
            if (notice) session.pendingIdentityNotice = notice;
          }

          // Run Volute's dynamic post-tool-use hooks asynchronously (best-effort)
          if (discoverHooks(hooksDir, "post-tool-use").length > 0) {
            runHooks(hooksDir, "post-tool-use", {
              tool_name: name,
              tool_input: input,
              tool_response: output,
              tool_use_id: update.toolCallId,
              session: session.name,
            }).catch((err) => log("mind", "post-tool-use hook failed:", err));
          }

          session.turnTools.delete(update.toolCallId);
        }
        break;
      }

      case "usage_update": {
        session.contextTokens = update.used;
        session.contextWindow = update.size;
        break;
      }

      default:
        break;
    }
  }

  async function applyConfigOptions(
    agy: AgyClient,
    sessionId: string,
    configOptions?: Array<{ id: string; currentValue?: string; options?: unknown }>,
  ): Promise<void> {
    if (targetModel) {
      const current = configOptions?.find((o) => o.id === "model")?.currentValue;
      if (current !== targetModel) {
        await agy.setConfigOption(sessionId, "model", targetModel).catch((err) => {
          warn("mind", `failed to select model "${targetModel}":`, err);
        });
      }
    }

    if (targetThoughtLevel) {
      const current = configOptions?.find((o) => o.id === "thought_level")?.currentValue;
      if (current !== targetThoughtLevel) {
        await agy.setConfigOption(sessionId, "thought_level", targetThoughtLevel).catch((err) => {
          warn("mind", `failed to select thought_level "${targetThoughtLevel}":`, err);
        });
      }
    }
  }

  async function ensureSessionLive(session: AgySession): Promise<void> {
    await subagentsReady;

    // Cold reset check when reviving a reaped persistent session after long quiet
    if (!session.client && !isEphemeral(session.name) && coldResetMs > 0) {
      const stored = sessionStore.load(session.name);
      if (
        stored?.committed &&
        stored.lastActivityAt &&
        Date.now() - stored.lastActivityAt >= coldResetMs
      ) {
        log("mind", `session "${session.name}": cold-resetting after idle stretch`);
        sessionStore.archive(session.name);
        session.sessionId = null;
        session.committed = false;
        session.seeded = true;
        session.seededCause = "cold";
        session.seededArchivedAt = stored.lastActivityAt;
        const seed = await buildSeedFor(session.name, "cold", stored.lastActivityAt);
        session.seededTranscript = seed.transcript;
        session.seededRecollection = seed.hasRecollection;
        session.startupSource = "resume";
        newModelContext(session);
      }
    }

    if (session.client?.alive && session.sessionId) return;

    if (session.client) {
      await session.client.close().catch(() => {});
      session.client = null;
    }

    const agy = await startAgyClient({
      cwd: options.cwd,
      geminiDir,
      sessionName: session.name,
      sandbox: useSandbox,
      onUpdate: (u) => handleUpdate(session, u),
    });
    try {
      await attachSession(session, agy);
    } catch (err) {
      // A client that never became the session's own (most often: not signed in yet) is
      // otherwise an orphaned `agy acp` process per failed message.
      if (session.client !== agy) await agy.close().catch(() => {});
      throw err;
    }
  }

  async function attachSession(session: AgySession, agy: AgyClient): Promise<void> {
    const mcpServers = mcpServersFor(session.name);
    const stored = isEphemeral(session.name) ? undefined : sessionStore.load(session.name);
    let resumeId = session.sessionId ?? stored?.sessionId ?? null;

    // agy fixes a session's system prompt at session/new, so a resumed session keeps the
    // identity it started with. A restart is the boundary a mind asks for to load an
    // identity edit: when the prompt has changed since this session's was sent, start a
    // fresh session seeded from the tail instead of resuming the old prompt.
    if (resumeId && session.startupSource === "resume") {
      const prompt = refreshSystemPrompt(session);
      if (session.promptHash && session.promptHash !== hashPrompt(prompt)) {
        log("mind", `session "${session.name}": identity changed since it began, starting fresh`);
        sessionStore.archive(session.name);
        session.sessionId = null;
        session.committed = false;
        resumeId = null;
        newModelContext(session);
      }
    }

    if (resumeId) {
      try {
        try {
          await agy.resumeSession({ sessionId: resumeId, cwd: options.cwd, mcpServers });
          session.client = agy;
          session.sessionId = resumeId;
          session.committed = session.committed || stored?.committed === true;
          await applyConfigOptions(agy, resumeId);
          return;
        } catch {
          // Fall back to session/load (suppressing replayed history notifications)
          session.replaying = true;
          try {
            const loaded = await agy.loadSession({
              sessionId: resumeId,
              cwd: options.cwd,
              mcpServers,
            });
            session.client = agy;
            session.sessionId = resumeId;
            session.committed = session.committed || stored?.committed === true;
            await applyConfigOptions(
              agy,
              resumeId,
              loaded.configOptions as Array<{
                id: string;
                currentValue?: string;
                options?: unknown;
              }>,
            );
            return;
          } finally {
            session.replaying = false;
          }
        }
      } catch (err) {
        if (isAuthRequiredError(err)) throw err;
        warn(
          "mind",
          `session "${session.name}": resume failed for ${resumeId}, starting fresh:`,
          err,
        );
        if (lostRealContext(stored) || session.committed) {
          await daemonNotice({
            kind: "context_lost",
            message: `Previous Antigravity session for ${threadRef(session.name)} could not be resumed; started a fresh session.`,
          }).catch(() => {});
        }
        if (!isEphemeral(session.name)) sessionStore.delete(session.name);
        session.sessionId = null;
        session.committed = false;
      }
    }

    // Fresh session — check for archived session to seed from (e.g. after sleep)
    if (!session.seeded && !isEphemeral(session.name)) {
      const archivedAt = sessionStore.latestArchivedAt(session.name);
      if (archivedAt !== null) {
        const seed = await buildSeedFor(session.name, "restored", archivedAt);
        if (seed.hasTail || seed.hasRecollection) {
          session.seeded = true;
          session.seededCause = "restored";
          session.seededArchivedAt = archivedAt;
          session.seededTranscript = seed.transcript;
          session.seededRecollection = seed.hasRecollection;
        }
      }
    }

    const prompt = refreshSystemPrompt(session);
    const created = await agy.newSession({
      cwd: options.cwd,
      systemPrompt: prompt,
      mcpServers,
    });
    session.client = agy;
    session.sessionId = created.sessionId;
    session.promptHash = hashPrompt(prompt);
    if (!isEphemeral(session.name)) {
      sessionStore.save(session.name, created.sessionId, false, Date.now(), session.promptHash);
    }
    await applyConfigOptions(
      agy,
      created.sessionId,
      created.configOptions as Array<{ id: string; currentValue?: string; options?: unknown }>,
    );
    await emit(session, {
      type: "session_start",
      metadata: { sessionId: created.sessionId },
    });
  }

  async function rotateSession(session: AgySession): Promise<void> {
    log(
      "mind",
      `session "${session.name}": rotating at ${session.contextTokens} tokens (limit ${maxContextTokens})`,
    );
    const prevClient = session.client;
    const prevId = session.sessionId;
    session.client = null;
    session.sessionId = null;
    session.rotationPending = false;
    session.committed = false;

    if (!isEphemeral(session.name)) sessionStore.archive(session.name);
    if (prevClient && prevId) {
      await prevClient.closeSession(prevId).catch(() => {});
    }
    if (prevClient) await prevClient.close().catch(() => {});

    const seed = await buildSeedFor(session.name, "rotation", Date.now());
    session.seeded = true;
    session.seededCause = "rotation";
    session.seededArchivedAt = null;
    session.seededTranscript = seed.transcript;
    session.seededRecollection = seed.hasRecollection;
    session.startupSource = "compact";
    session.contextTokens = 0;
    newModelContext(session);
  }

  async function processQueue(session: AgySession): Promise<void> {
    if (session.processing || shuttingDown) return;
    session.processing = true;

    try {
      while (session.messageQueue.length > 0 && !shuttingDown) {
        const next = session.messageQueue.shift()!;
        await runTurn(session, next);
      }
    } finally {
      session.processing = false;
      if (isEphemeral(session.name) && session.messageQueue.length === 0) {
        await reapSession(session);
        sessions.delete(session.name);
      }
    }
  }

  async function runTurn(session: AgySession, item: QueuedMessage): Promise<void> {
    const { content, meta } = item;
    const messageId = meta.messageId;
    session.currentMessageId = messageId;
    if (meta.channel) session.messageChannels.set(messageId, meta.channel);

    session.turnThinking = "";
    session.turnText = "";
    session.turnTools.clear();
    session.completedTools = [];
    session.lastActivityAt = Date.now();

    const userText = extractText(content);

    try {
      await ensureSessionLive(session);
      const agy = session.client!;
      const sessionId = session.sessionId!;

      const prefixes: string[] = [];

      // 1. Seeded seam transcript + honest boundary note (first turn after seam)
      if (session.seeded) {
        if (session.seededTranscript) prefixes.push(session.seededTranscript);
        prefixes.push(
          buildSeededNote({
            cause: session.seededCause,
            archivedAtMs: session.seededArchivedAt,
            recollection: session.seededRecollection,
          }),
        );
      }

      // 2. Startup context hook (first turn of a fresh/rotated/resumed session)
      if (session.startupSource) {
        const ctx = await getStartupContext({
          source: session.startupSource,
          session: session.name,
          mindDir: options.mindDir,
        });
        if (ctx) {
          prefixes.push(ctx);
          await emit(session, {
            type: "context",
            content: ctx,
            metadata: { source: "startup-context" },
          });
        }
      }

      // 3. Pending identity-edit notice from an earlier turn
      if (session.pendingIdentityNotice) {
        prefixes.push(session.pendingIdentityNotice);
        session.pendingIdentityNotice = null;
      }

      // 4. Reply / event instructions
      const turnCtx = turnContextFor([meta], session, prompts);
      if (turnCtx) {
        prefixes.push(turnCtx.content);
        await emit(session, {
          type: "context",
          content: turnCtx.content,
          metadata: { source: turnCtx.source },
        });
      }

      // 5. Dynamic pre-prompt hooks (notices drain, session-activity, skill hooks)
      const preHooks = await runHooks(hooksDir, "pre-prompt", {
        message: userText,
        channel: meta.channel,
        sender: meta.sender,
        session: session.name,
        messageId,
      });
      if (preHooks.additionalContext) {
        prefixes.push(preHooks.additionalContext);
        await emit(session, {
          type: "context",
          content: preHooks.additionalContext,
          metadata: { source: "pre-prompt" },
        });
      }

      const promptBlocks = toAcpPrompt(content, prefixes);
      const result = await agy.prompt(sessionId, promptBlocks);

      // Clear one-shot seam flags only after the turn completes
      session.seeded = false;
      session.seededTranscript = "";
      session.startupSource = null;
      session.committed = true;
      session.lastActivityAt = Date.now();

      if (!isEphemeral(session.name)) {
        sessionStore.save(
          session.name,
          sessionId,
          true,
          session.lastActivityAt,
          session.promptHash ?? undefined,
        );
      }

      if (session.turnThinking) {
        await emit(session, { type: "thinking", content: session.turnThinking });
      }
      if (session.turnText) {
        await emit(session, { type: "text", content: session.turnText });
      }

      // Emit usage event (in agy acp, `inputTokens` is already uncached; `cachedReadTokens` is separate)
      if (result.usage) {
        const u = result.usage;
        const inputTokens = u.inputTokens ?? 0;
        const outputTokens = u.outputTokens ?? 0;
        const cacheRead = u.cachedReadTokens ?? 0;
        const cacheWrite = u.cachedWriteTokens ?? 0;
        const modelLabel = targetModel ? `antigravity:${targetModel}` : undefined;
        const usageEvent: VoluteEvent = {
          type: "usage",
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          cache_read_input_tokens: cacheRead,
          cache_creation_input_tokens: cacheWrite,
          ...(modelLabel ? { model: modelLabel } : {}),
        };
        broadcastToSession(session, usageEvent);
        await emit(session, {
          type: "usage",
          metadata: {
            input_tokens: inputTokens,
            output_tokens: outputTokens,
            cache_read_input_tokens: cacheRead,
            cache_creation_input_tokens: cacheWrite,
            thought_tokens: u.thoughtTokens ?? 0,
            ...(modelLabel ? { model: modelLabel } : {}),
          },
        });
      }

      // Record turn in lightweight tail log for seam continuity and /context/messages
      appendTailTurn(options.sessionsDir, session.name, {
        ts: new Date().toISOString(),
        user: userText,
        assistant: session.turnText,
        ...(session.turnThinking ? { thinking: session.turnThinking } : {}),
        ...(session.completedTools.length > 0 ? { tools: session.completedTools } : {}),
      });

      await flushFileChanges(options.cwd);

      // Rotation gate based on live `usage_update`
      if (maxContextTokens && session.contextTokens >= maxContextTokens) {
        if (session.consecutiveRotations < MAX_CONSECUTIVE_ROTATIONS) {
          session.consecutiveRotations++;
          session.rotationPending = true;
        } else {
          warn(
            "mind",
            `session "${session.name}": hit max consecutive rotations (${MAX_CONSECUTIVE_ROTATIONS}), deferring rotation`,
          );
        }
      } else if (maxContextTokens && session.contextTokens > 0) {
        session.consecutiveRotations = 0;
      }

      broadcastToSession(session, { type: "done" });
      await emit(session, { type: "done", covers: [messageId] });

      if (session.rotationPending && !shuttingDown) {
        await rotateSession(session);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warn("mind", `session "${session.name}": turn failed:`, err);

      if (isAuthRequiredError(err) && !authNoticed) {
        authNoticed = true;
        const mindName = process.env.VOLUTE_MIND ?? "this mind";
        await daemonNotice({
          kind: "startup",
          message: `Antigravity is not authenticated for ${mindName}. Sign in under Settings → AI (or Mind Settings, \`volute mind auth ${mindName}\`, or GEMINI_API_KEY).`,
        }).catch(() => {});
      }

      await emit(session, { type: "error", content: msg });
      broadcastToSession(session, { type: "done" });
      await emit(session, { type: "done", covers: [messageId] });

      // Reset dead client so the next turn respawns cleanly
      if (session.client && !session.client.alive) {
        session.client = null;
      }
    } finally {
      for (const stop of session.activeSubagents) stop();
      session.activeSubagents.clear();
      session.messageChannels.delete(messageId);
      session.currentMessageId = undefined;
    }
  }

  function getOrCreateSession(name: string): AgySession {
    let session = sessions.get(name);
    if (session) return session;
    const stored = isEphemeral(name) ? undefined : sessionStore.load(name);
    session = {
      name,
      client: null,
      sessionId: stored?.sessionId ?? null,
      listeners: new Set(),
      messageQueue: [],
      processing: false,
      messageChannels: new Map(),
      replyInstructionsFired: false,
      eventNoteFired: false,
      startupSource: stored ? "resume" : "startup",
      contextTokens: 0,
      lastActivityAt: stored?.lastActivityAt ?? Date.now(),
      seeded: false,
      seededArchivedAt: null,
      seededCause: "restored",
      seededRecollection: false,
      seededTranscript: "",
      rotationPending: false,
      consecutiveRotations: 0,
      committed: stored?.committed === true,
      identityWatcher: null,
      promptHash: stored?.promptHash ?? null,
      pendingIdentityNotice: null,
      replaying: false,
      turnThinking: "",
      turnText: "",
      turnTools: new Map(),
      completedTools: [],
      activeSubagents: new Set(),
    };
    sessions.set(name, session);
    return session;
  }

  async function reapSession(session: AgySession): Promise<void> {
    for (const stop of session.activeSubagents) stop();
    session.activeSubagents.clear();
    const client = session.client;
    session.client = null;
    if (client) {
      await client.close().catch(() => {});
    }
  }

  // Idle reaper: retire live ACP subprocesses that haven't seen activity for `idleMinutes`.
  let reaperTimer: NodeJS.Timeout | undefined;
  if (idleMinutes > 0) {
    const idleMs = idleMinutes * 60_000;
    reaperTimer = setInterval(() => {
      const now = Date.now();
      for (const session of sessions.values()) {
        if (!session.client || session.processing) continue;
        if (now - session.lastActivityAt >= idleMs) {
          log("mind", `session "${session.name}": reaping idle agy acp process`);
          reapSession(session).catch(() => {});
        }
      }
    }, 60_000);
    reaperTimer.unref();
  }

  const resolve: HandlerResolver = (sessionName: string): MessageHandler => {
    const session = getOrCreateSession(sessionName);
    return {
      handle(content, meta, listener) {
        if (listener) session.listeners.add(listener);
        if (meta.interrupt && session.processing && session.client && session.sessionId) {
          session.client.cancel(session.sessionId).catch(() => {});
        }
        session.messageQueue.push({ content, meta });
        processQueue(session).catch((err) => warn("mind", "queue loop error:", err));
        return () => {
          if (listener) session.listeners.delete(listener);
        };
      },
    };
  };

  async function getContextInfo(): Promise<ContextInfo> {
    const sysTokens = countSystemPromptTokens(systemPrompt);
    const sdkTokens = countSdkInstructionTokens(options.cwd);
    const skillsDirs = [resolvePath(options.cwd, ".agents/skills")];
    const skillTokens = countSkillDescriptionTokens(skillsDirs);

    const sessionInfos: SessionContextInfo[] = [];
    for (const session of sessions.values()) {
      sessionInfos.push({
        name: session.name,
        contextTokens: session.contextTokens,
        ...(session.contextWindow ? { contextWindow: session.contextWindow } : {}),
        breakdown: {
          systemPrompt: sysTokens,
          sdkInstructions: sdkTokens,
          skillDescriptions: skillTokens,
          conversation: {
            userText: 0,
            assistantText: Math.max(0, session.contextTokens - sysTokens - sdkTokens - skillTokens),
            thinking: 0,
            toolUse: 0,
            toolResult: 0,
          },
        },
      });
    }
    return { sessions: sessionInfos, systemPrompt: sysTokens };
  }

  async function getContextMessages(): Promise<ContextMessages> {
    const skillsDirs = [resolvePath(options.cwd, ".agents/skills")];
    const sessionList = [...sessions.keys()];
    if (sessionList.length === 0) sessionList.push("main");
    return {
      preamble: {
        systemPrompt,
        sdkInstructions: readSdkInstructions(options.cwd),
        skillDescriptions: readSkillDescriptions(skillsDirs),
      },
      sessions: sessionList.map((name) => ({
        name,
        messages: tailTurnsToContextMessages(readTailTurns(options.sessionsDir, name)),
      })),
    };
  }

  async function reapAllSessions(): Promise<void> {
    shuttingDown = true;
    if (reaperTimer) clearInterval(reaperTimer);
    subagentServer?.close();
    await Promise.all([...sessions.values()].map((s) => reapSession(s)));
  }

  return {
    resolve,
    getContextInfo,
    getContextMessages,
    reapAllSessions,
  };
}
