import { createReadStream, readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import type { ContextBreakdown } from "./volute-server.js";

// Async tokenizer — import fires at module load; falls back to character estimation if unavailable or still loading
let _countTokens: ((text: string) => number) | null = null;
let _tokenizerLoading = false;

async function loadTokenizer(): Promise<void> {
  if (_tokenizerLoading) return;
  _tokenizerLoading = true;
  try {
    const mod = await import("@anthropic-ai/tokenizer");
    _countTokens = mod.countTokens;
  } catch (err) {
    // Tokenizer not installed — fall back to character estimation
    console.warn(
      "context-breakdown: @anthropic-ai/tokenizer not available, using character estimation:",
      err instanceof Error ? err.message : err,
    );
  }
}

// Kick off async tokenizer load at import time
loadTokenizer();

function countTokens(text: string): number {
  if (!_countTokens) return Math.round(text.length / 3.5);
  return _countTokens(text);
}

// --- Shared JSONL reader ---

// Stream-parse the transcript line-by-line instead of slurping the whole file
// into memory. Session transcripts run to tens of MB; readFileSync + split would
// transiently allocate several times the file size and block the event loop.
async function readJsonlEntries<T>(filePath: string): Promise<T[] | null> {
  const stream = createReadStream(filePath, { encoding: "utf-8" });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  const entries: T[] = [];
  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      try {
        entries.push(JSON.parse(line));
      } catch {}
    }
  } catch (err: any) {
    if (err?.code !== "ENOENT") console.warn(`context-breakdown: ${filePath}:`, err?.message);
    return null;
  } finally {
    rl.close();
    stream.destroy();
  }
  return entries;
}

// --- Computed-info cache (keyed by file identity) ---

// getContextInfo runs on every dashboard poll. A transcript only changes when the
// mind takes a turn, so cache the computed breakdown keyed by (path, mtimeMs, size)
// and serve polls between turns for free. Only the small ParsedContext is retained
// — never the parsed messages.
type InfoCacheEntry = {
  mtimeMs: number;
  size: number;
  key: string;
  parsed: ParsedContext | null;
};
const infoCache = new Map<string, InfoCacheEntry>();

export async function getCachedContextInfo(
  filePath: string,
  compute: () => Promise<ParsedContext | null>,
  /** Anything else the result depends on (e.g. the prompt's token count) — a change recomputes. */
  key = "",
): Promise<ParsedContext | null> {
  let mtimeMs: number;
  let size: number;
  try {
    const st = statSync(filePath);
    mtimeMs = st.mtimeMs;
    size = st.size;
  } catch {
    return null;
  }
  const cached = infoCache.get(filePath);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size && cached.key === key) {
    return cached.parsed;
  }
  const parsed = await compute();
  infoCache.set(filePath, { mtimeMs, size, key, parsed });
  return parsed;
}

// --- Claude JSONL parser ---

type ClaudeContentBlock = {
  type: string;
  text?: string;
  thinking?: string;
  input?: unknown;
  content?: unknown;
  name?: string;
  is_error?: boolean;
};

type ClaudeMessage = {
  type: string;
  message?: {
    role?: string;
    usage?: {
      input_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_read_input_tokens?: number;
    };
    content?: ClaudeContentBlock[];
  };
};

export type ParsedContext = {
  contextTokens: number;
  breakdown: ContextBreakdown;
};

// --- Message extraction types ---

export type ContextBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool_use"; name: string; input: string }
  | { type: "tool_result"; text: string; isError?: boolean };

export type ContextMessage = {
  role: "user" | "assistant" | "system";
  blocks: ContextBlock[];
};

export type ContextMessages = {
  preamble: {
    systemPrompt: string;
    sdkInstructions: string;
    skillDescriptions: Array<{ name: string; description: string }>;
  };
  sessions: Array<{
    name: string;
    messages: ContextMessage[];
  }>;
};

// --- Claude: combined parse + extract ---

type SessionResult = {
  parsed: ParsedContext | null;
  messages: ContextMessage[];
};

export async function processClaudeSession(
  filePath: string,
  systemPromptTokens: number,
  claudeMdTokens: number,
  skillDescriptionTokens: number,
): Promise<SessionResult> {
  const entries = await readJsonlEntries<ClaudeMessage>(filePath);
  if (!entries) return { parsed: null, messages: [] };

  let lastContextTokens = 0;
  const conv = { userText: 0, assistantText: 0, thinking: 0, toolUse: 0, toolResult: 0 };
  const messages: ContextMessage[] = [];

  for (const entry of entries) {
    if (entry.type === "assistant" && entry.message) {
      const usage = entry.message.usage;
      if (usage) {
        const ctx =
          (usage.input_tokens ?? 0) +
          (usage.cache_creation_input_tokens ?? 0) +
          (usage.cache_read_input_tokens ?? 0);
        if (ctx > 0) lastContextTokens = ctx;
      }
      const blocks: ContextBlock[] = [];
      for (const block of entry.message.content ?? []) {
        if (block.type === "thinking" && block.thinking) {
          conv.thinking += countTokens(block.thinking);
          blocks.push({ type: "thinking", text: block.thinking });
        } else if (block.type === "text" && block.text) {
          conv.assistantText += countTokens(block.text);
          blocks.push({ type: "text", text: block.text });
        } else if (block.type === "tool_use") {
          const input = block.input;
          const inputStr = typeof input === "string" ? input : JSON.stringify(input ?? {}, null, 2);
          conv.toolUse += countTokens(
            typeof input === "string" ? input : JSON.stringify(input ?? {}),
          );
          blocks.push({ type: "tool_use", name: block.name ?? "unknown", input: inputStr });
        }
      }
      if (blocks.length > 0) messages.push({ role: "assistant", blocks });
    } else if (entry.type === "user" && entry.message) {
      const blocks: ContextBlock[] = [];
      for (const block of entry.message.content ?? []) {
        if (block.type === "tool_result") {
          const content = block.content;
          const isError = block.is_error === true;
          if (typeof content === "string") {
            conv.toolResult += countTokens(content);
            blocks.push({ type: "tool_result", text: content, isError });
          } else if (Array.isArray(content)) {
            for (const c of content) {
              if (c && typeof c === "object" && "text" in c && typeof c.text === "string") {
                conv.toolResult += countTokens(c.text);
                blocks.push({ type: "tool_result", text: c.text, isError });
              }
            }
          }
        } else if (block.type === "text" && block.text) {
          conv.userText += countTokens(block.text);
          blocks.push({ type: "text", text: block.text });
        }
      }
      if (blocks.length > 0) messages.push({ role: "user", blocks });
    }
  }

  const parsed =
    lastContextTokens === 0
      ? null
      : {
          contextTokens: lastContextTokens,
          breakdown: {
            systemPrompt: systemPromptTokens,
            sdkInstructions: claudeMdTokens,
            skillDescriptions: skillDescriptionTokens,
            conversation: conv,
          },
        };

  return { parsed, messages };
}

// --- Codex JSONL parser ---

type CodexEntry = {
  type: string;
  payload?: {
    type?: string;
    info?: {
      last_token_usage?: { input_tokens?: number; cached_input_tokens?: number };
      total_token_usage?: { input_tokens?: number };
      model_context_window?: number;
    };
    content?: Array<{ type?: string; text?: string }>;
    role?: string;
    // function_call fields
    name?: string;
    arguments?: string;
    // function_call_output fields
    output?: string;
    // reasoning fields
    summary?: Array<{ type?: string; text?: string }> | string;
  };
};

/**
 * The context the model was last sent, from the rollout's own `token_count` events —
 * codex-rs's `last_token_usage.input_tokens`, the size of the most recent request.
 *
 * Deliberately separate from `processCodexSession`, which computes the same figure on
 * its way to a full breakdown: that walk tokenizes every message in the transcript, and
 * the rotation gate needs this number after *every* turn, on a file that changes every
 * turn — so the cache that makes the dashboard's polls free would never hit here. This
 * streams the same file, holds one number rather than the parsed transcript, and skips
 * `JSON.parse` on any line that can't be a token_count event. Rollouts reach tens of MB.
 *
 * Returns null when the rollout can't be read or carries no usage event yet (a thread
 * whose first turn is still in flight), leaving the caller to fall back.
 *
 * Known cost: one pass over the whole rollout per turn, so the work across a session is
 * quadratic in its turn count. Accepted for now — the pass is I/O plus a substring test
 * per line, against a turn that just spent seconds in the model. Reading a fixed tail
 * backwards is the obvious improvement and the obvious trap: a single multi-MB tool
 * output can push the last `token_count` further back than any fixed window, and a tail
 * read that silently misses it returns null, which reads to the caller as "not
 * measurable" and quietly disables rotation. A backward reader has to grow its window
 * until it finds an event or reaches the start of the file, not guess a size.
 */
export async function readLastContextTokens(filePath: string): Promise<number | null> {
  const stream = createReadStream(filePath, { encoding: "utf-8" });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  let last: number | null = null;
  try {
    for await (const line of rl) {
      if (!line.includes('"token_count"')) continue;
      let entry: CodexEntry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry.type !== "event_msg" || entry.payload?.type !== "token_count") continue;
      const input = entry.payload.info?.last_token_usage?.input_tokens;
      if (input) last = input;
    }
  } catch (err: any) {
    if (err?.code !== "ENOENT") console.warn(`context-breakdown: ${filePath}:`, err?.message);
    return null;
  } finally {
    rl.close();
    stream.destroy();
  }
  return last;
}

// --- Codex: combined parse + extract ---

export async function processCodexSession(
  filePath: string,
  systemPromptTokens: number,
  claudeMdTokens: number,
  skillDescriptionTokens: number,
): Promise<SessionResult> {
  const entries = await readJsonlEntries<CodexEntry>(filePath);
  if (!entries) return { parsed: null, messages: [] };

  let lastContextTokens = 0;
  const conv = { userText: 0, assistantText: 0, thinking: 0, toolUse: 0, toolResult: 0 };
  const messages: ContextMessage[] = [];

  for (const entry of entries) {
    const payload = entry.payload;
    if (!payload) continue;

    if (entry.type === "event_msg" && payload.type === "token_count" && payload.info) {
      const lastUsage = payload.info.last_token_usage;
      if (lastUsage?.input_tokens) {
        lastContextTokens = lastUsage.input_tokens;
      }
    } else if (entry.type === "response_item") {
      if (payload.type === "reasoning") {
        const summary = payload.summary;
        const blocks: ContextBlock[] = [];
        if (Array.isArray(summary)) {
          for (const s of summary) {
            if (s && typeof s === "object" && s.text) {
              conv.thinking += countTokens(s.text);
              blocks.push({ type: "thinking", text: s.text });
            }
          }
        } else if (typeof summary === "string" && summary) {
          conv.thinking += countTokens(summary);
          blocks.push({ type: "thinking", text: summary });
        }
        if (blocks.length > 0) messages.push({ role: "assistant", blocks });
      } else if (payload.type === "message") {
        const text = payload.content?.map((c) => c.text ?? "").join("") ?? "";
        if (text) {
          const role: ContextMessage["role"] =
            payload.role === "assistant"
              ? "assistant"
              : payload.role === "developer"
                ? "system"
                : "user";
          if (role === "assistant") {
            conv.assistantText += countTokens(text);
          } else {
            conv.userText += countTokens(text);
          }
          messages.push({ role, blocks: [{ type: "text", text }] });
        }
      } else if (payload.type === "function_call") {
        const args = payload.arguments ?? "";
        if (args) conv.toolUse += countTokens(args);
        messages.push({
          role: "assistant",
          blocks: [{ type: "tool_use", name: payload.name ?? "unknown", input: args }],
        });
      } else if (payload.type === "function_call_output") {
        const output = payload.output ?? "";
        if (output) {
          conv.toolResult += countTokens(output);
          messages.push({ role: "user", blocks: [{ type: "tool_result", text: output }] });
        }
      }
    }
  }

  const parsed =
    lastContextTokens === 0
      ? null
      : {
          contextTokens: lastContextTokens,
          breakdown: {
            systemPrompt: systemPromptTokens,
            sdkInstructions: claudeMdTokens,
            skillDescriptions: skillDescriptionTokens,
            conversation: conv,
          },
        };

  return { parsed, messages };
}

// --- Pi JSONL parser ---

type PiEntry = {
  type: string;
  // message entries
  message?: {
    role?: string;
    usage?: { input?: number; cacheRead?: number; cacheWrite?: number };
    content?: Array<{
      type?: string;
      text?: string;
      thinking?: string;
      arguments?: unknown;
      name?: string;
    }>;
  };
  // custom_message entries (hook-injected context: reply-instructions, startup-context, etc.)
  content?: string;
};

// --- Pi: combined parse + extract ---

export async function processPiSession(
  filePath: string,
  systemPromptTokens: number,
  claudeMdTokens: number,
  skillDescriptionTokens: number,
): Promise<SessionResult> {
  const entries = await readJsonlEntries<PiEntry>(filePath);
  if (!entries) return { parsed: null, messages: [] };

  let lastContextTokens = 0;
  const conv = { userText: 0, assistantText: 0, thinking: 0, toolUse: 0, toolResult: 0 };
  const messages: ContextMessage[] = [];

  for (const entry of entries) {
    // custom_message entries are hook-injected context (reply-instructions, startup-context)
    if (entry.type === "custom_message" && entry.content) {
      conv.userText += countTokens(entry.content);
      messages.push({ role: "user", blocks: [{ type: "text", text: entry.content }] });
      continue;
    }

    if (entry.type !== "message" || !entry.message) continue;
    const msg = entry.message;

    if (msg.role === "assistant") {
      const usage = msg.usage;
      if (usage) {
        const ctx = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
        if (ctx > 0) lastContextTokens = ctx;
      }
      const blocks: ContextBlock[] = [];
      for (const block of msg.content ?? []) {
        if (block.type === "thinking" && block.thinking) {
          conv.thinking += countTokens(block.thinking);
          blocks.push({ type: "thinking", text: block.thinking });
        } else if (block.type === "text" && block.text) {
          conv.assistantText += countTokens(block.text);
          blocks.push({ type: "text", text: block.text });
        } else if (block.type === "toolCall") {
          const args = block.arguments;
          const argsStr = typeof args === "string" ? args : JSON.stringify(args ?? {}, null, 2);
          conv.toolUse += countTokens(typeof args === "string" ? args : JSON.stringify(args ?? {}));
          blocks.push({ type: "tool_use", name: block.name ?? "unknown", input: argsStr });
        }
      }
      if (blocks.length > 0) messages.push({ role: "assistant", blocks });
    } else if (msg.role === "toolResult") {
      const blocks: ContextBlock[] = [];
      for (const block of msg.content ?? []) {
        if (block.text) {
          conv.toolResult += countTokens(block.text);
          blocks.push({ type: "tool_result", text: block.text });
        }
      }
      if (blocks.length > 0) messages.push({ role: "user", blocks });
    } else if (msg.role === "user") {
      const blocks: ContextBlock[] = [];
      for (const block of msg.content ?? []) {
        if (block.type === "text" && block.text) {
          conv.userText += countTokens(block.text);
          blocks.push({ type: "text", text: block.text });
        }
      }
      if (blocks.length > 0) messages.push({ role: "user", blocks });
    }
  }

  const parsed =
    lastContextTokens === 0
      ? null
      : {
          contextTokens: lastContextTokens,
          breakdown: {
            systemPrompt: systemPromptTokens,
            sdkInstructions: claudeMdTokens,
            skillDescriptions: skillDescriptionTokens,
            conversation: conv,
          },
        };

  return { parsed, messages };
}

// --- Preamble text readers ---

/**
 * Read the instruction file the runtime loads on its own (CLAUDE.md for the
 * Claude Agent SDK, AGENTS.md for codex).
 *
 * MINDS.md is deliberately absent: pi does not auto-load it, so the pi template
 * appends it to the system prompt instead (see pi's `withMechanicsDoc`). Listing
 * it here would count those tokens twice — once under `systemPrompt` and again
 * under `sdkInstructions`.
 */
export function readSdkInstructions(cwd: string): string {
  for (const name of ["CLAUDE.md", "AGENTS.md", "GEMINI.md"]) {
    try {
      return readFileSync(resolve(cwd, name), "utf-8");
    } catch (err: any) {
      if (err?.code !== "ENOENT")
        console.warn(`context-breakdown: ${resolve(cwd, name)}:`, err?.message);
    }
  }
  return "";
}

/** Read skill names and descriptions from SKILL.md frontmatter. */
export function readSkillDescriptions(
  skillsDirs: string[],
): Array<{ name: string; description: string }> {
  const results: Array<{ name: string; description: string }> = [];
  for (const dir of skillsDirs) {
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        try {
          const content = readFileSync(resolve(dir, entry.name, "SKILL.md"), "utf-8");
          const match = content.match(/^description:\s*(.+?)$/m);
          if (match) results.push({ name: entry.name, description: match[1] });
        } catch (err: any) {
          if (err?.code !== "ENOENT")
            console.warn(`context-breakdown: SKILL.md in ${entry.name}:`, err?.message);
        }
      }
    } catch (err: any) {
      if (err?.code !== "ENOENT")
        console.warn(`context-breakdown: skills dir ${dir}:`, err?.message);
    }
  }
  return results;
}

// --- Measure known SDK overhead ---

/** Count tokens in the actual composed system prompt string. */
export function countSystemPromptTokens(systemPrompt: string): number {
  return countTokens(systemPrompt);
}

/** Count tokens in the runtime-loaded instruction file (CLAUDE.md or AGENTS.md). */
export function countSdkInstructionTokens(cwd: string): number {
  const content = readSdkInstructions(cwd);
  return content ? countTokens(content) : 0;
}

/** Count tokens in skill description frontmatter (always in context). */
export function countSkillDescriptionTokens(skillsDirs: string[]): number {
  const skills = readSkillDescriptions(skillsDirs);
  let total = 0;
  for (const skill of skills) {
    total += countTokens(skill.description);
  }
  return total;
}

// --- Session file finders ---

/** Find the Claude SDK JSONL file for a session ID. */
export function findClaudeSessionFile(cwd: string, sessionId: string): string | null {
  // The SDK stores JSONL in ~/.claude/projects/ (global), not inside the mind's home dir.
  // Check both the global location and the local one (in case of sandboxed minds).
  const homeDir = process.env.HOME ?? "";
  const dirs = [resolve(homeDir, ".claude/projects"), resolve(cwd, ".claude/projects")];
  for (const projectsDir of dirs) {
    try {
      for (const dir of readdirSync(projectsDir)) {
        const candidate = resolve(projectsDir, dir, `${sessionId}.jsonl`);
        try {
          statSync(candidate);
          return candidate;
        } catch {
          // Not in this project dir
        }
      }
    } catch (err: any) {
      if (err?.code !== "ENOENT") console.warn(`context-breakdown: ${projectsDir}:`, err?.message);
    }
  }
  return null;
}

/**
 * Find the Codex JSONL file for a thread ID. `sessionsRoot` (a CODEX_HOME/sessions the
 * caller knows codex reads, e.g. where a seed was written) is searched first.
 */
export function findCodexSessionFile(
  threadId: string,
  mindDir?: string,
  sessionsRoot?: string,
): string | null {
  // Check the given root, then mind-local Codex sessions, then global ~/.codex/sessions
  const searchDirs: string[] = [];
  if (sessionsRoot) searchDirs.push(resolve(sessionsRoot));
  if (mindDir) searchDirs.push(resolve(mindDir, ".mind/codex/sessions"));
  searchDirs.push(resolve(process.env.HOME ?? "", ".codex/sessions"));
  for (const codexDir of searchDirs) {
    const found = findRolloutIn(codexDir, threadId);
    if (found) return found;
  }
  return null;
}

/**
 * Find a thread's rollout (`YYYY/MM/DD/rollout-*-<id>.jsonl`) under one codex sessions
 * root, or null. The one walk of that layout, for callers that must search a single root.
 */
export function findRolloutIn(codexDir: string, threadId: string): string | null {
  try {
    for (const year of readdirSync(codexDir)) {
      const yearDir = resolve(codexDir, year);
      try {
        if (!statSync(yearDir).isDirectory()) continue;
      } catch {
        continue;
      }
      for (const month of readdirSync(yearDir)) {
        const monthDir = resolve(yearDir, month);
        try {
          if (!statSync(monthDir).isDirectory()) continue;
        } catch {
          continue;
        }
        for (const day of readdirSync(monthDir)) {
          const dayDir = resolve(monthDir, day);
          try {
            if (!statSync(dayDir).isDirectory()) continue;
          } catch {
            continue;
          }
          for (const file of readdirSync(dayDir)) {
            if (file.endsWith(".jsonl") && file.includes(threadId)) {
              return resolve(dayDir, file);
            }
          }
        }
      }
    }
  } catch (err: any) {
    if (err?.code !== "ENOENT") console.warn("context-breakdown: codex sessions:", err?.message);
  }
  return null;
}

/** Find the latest Pi JSONL file for a session name. */
export function findPiSessionFile(sessionsDir: string, sessionName: string): string | null {
  const dir = resolve(sessionsDir, sessionName);
  try {
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".jsonl"))
      .sort();
    if (files.length === 0) return null;
    return resolve(dir, files[files.length - 1]);
  } catch (err: any) {
    if (err?.code !== "ENOENT")
      console.warn(`context-breakdown: pi sessions ${dir}:`, err?.message);
    return null;
  }
}
