import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";
import type { ContextBlock, ContextMessage } from "./context-breakdown.js";
import { warn } from "./logger.js";

export type TailTurn = {
  ts: string;
  user: string;
  assistant: string;
  thinking?: string;
  tools?: Array<{ name: string; input: string; output?: string; isError?: boolean }>;
};

const MAX_TAIL_TURNS = 200;

/**
 * Lightweight per-session JSONL turn log stored beside `.mind/agy-sessions/<name>.json`.
 *
 * Because `agy`'s internal conversation storage is protobuf-encoded and private, this log
 * gives Volute two things cleanly without touching internal files:
 *  1. Verbatim recent turns to carry across seams (rotation, wake after sleep, cold reset)
 *  2. Message history for the dashboard's `/context/messages` inspector
 */
export function tailLogPath(sessionsDir: string, sessionName: string): string {
  return resolvePath(sessionsDir, `${sessionName}.tail.jsonl`);
}

export function appendTailTurn(sessionsDir: string, sessionName: string, turn: TailTurn): void {
  const path = tailLogPath(sessionsDir, sessionName);
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${JSON.stringify(turn)}\n`);
  } catch (err) {
    warn("mind", `failed to append tail log for "${sessionName}":`, err);
  }
}

export function readTailTurns(sessionsDir: string, sessionName: string): TailTurn[] {
  const path = tailLogPath(sessionsDir, sessionName);
  if (!existsSync(path)) return [];
  try {
    const lines = readFileSync(path, "utf-8").split("\n").filter(Boolean);
    const turns: TailTurn[] = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as TailTurn;
        if (typeof parsed.user === "string" && typeof parsed.assistant === "string") {
          turns.push(parsed);
        }
      } catch {}
    }
    if (turns.length > MAX_TAIL_TURNS) {
      const trimmed = turns.slice(-MAX_TAIL_TURNS);
      try {
        writeFileSync(path, `${trimmed.map((t) => JSON.stringify(t)).join("\n")}\n`);
      } catch {}
      return trimmed;
    }
    return turns;
  } catch {
    return [];
  }
}

/**
 * Format the verbatim tail of recent turns within an estimated token budget (~4 chars/token)
 * plus optional consolidated recollection entries ahead of it.
 */
export function buildSeamTranscript(opts: {
  turns: TailTurn[];
  tokenBudget: number;
  recollection?: unknown[];
}): { text: string; hasTail: boolean; hasRecollection: boolean; tailStartedAt?: string } {
  const parts: string[] = [];
  let hasRecollection = false;

  if (opts.recollection && opts.recollection.length > 0) {
    const recallLines: string[] = [];
    for (const entry of opts.recollection) {
      if (typeof entry === "string" && entry.trim()) {
        recallLines.push(entry.trim());
      } else if (entry && typeof entry === "object") {
        const e = entry as Record<string, unknown>;
        const label = e.period ?? e.date ?? e.label ?? "memory";
        const body = e.summary ?? e.content ?? e.text;
        if (typeof body === "string" && body.trim()) {
          recallLines.push(`[recall: ${String(label)}] ${body.trim()}`);
        }
      }
    }
    if (recallLines.length > 0) {
      hasRecollection = true;
      parts.push(recallLines.join("\n"));
    }
  }

  let hasTail = false;
  let tailStartedAt: string | undefined;
  if (opts.tokenBudget > 0 && opts.turns.length > 0) {
    const charBudget = opts.tokenBudget * 4;
    const selected: TailTurn[] = [];
    let used = 0;
    for (let i = opts.turns.length - 1; i >= 0; i--) {
      const t = opts.turns[i];
      const block = formatTurn(t);
      if (used + block.length > charBudget && selected.length > 0) break;
      selected.unshift(t);
      used += block.length;
    }
    if (selected.length > 0) {
      hasTail = true;
      tailStartedAt = selected[0].ts;
      parts.push(selected.map(formatTurn).join("\n\n"));
    }
  }

  return {
    text: parts.join("\n\n"),
    hasTail,
    hasRecollection,
    tailStartedAt,
  };
}

function formatTurn(t: TailTurn): string {
  const lines = [`User (${t.ts}): ${t.user}`];
  if (t.assistant) lines.push(`Assistant: ${t.assistant}`);
  return lines.join("\n");
}

/** Convert stored tail turns to Volute ContextMessage[] for `/context/messages`. */
export function tailTurnsToContextMessages(turns: TailTurn[]): ContextMessage[] {
  const messages: ContextMessage[] = [];
  for (const t of turns) {
    messages.push({ role: "user", blocks: [{ type: "text", text: t.user }] });
    const blocks: ContextBlock[] = [];
    if (t.thinking) blocks.push({ type: "thinking", text: t.thinking });
    for (const tool of t.tools ?? []) {
      blocks.push({ type: "tool_use", name: tool.name, input: tool.input });
      if (tool.output !== undefined) {
        blocks.push({ type: "tool_result", text: tool.output, isError: tool.isError });
      }
    }
    if (t.assistant) blocks.push({ type: "text", text: t.assistant });
    if (blocks.length > 0) messages.push({ role: "assistant", blocks });
  }
  return messages;
}
