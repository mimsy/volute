import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { resolve as resolvePath } from "node:path";
import { log, warn } from "./logger.js";
import { parseArchiveTimestamp } from "./seed-note.js";

export type SessionRecord = {
  sessionId: string;
  /** True once this pointer is known to hold real conversation (a completed turn). */
  committed: boolean;
  /** Epoch ms when the session last finished a turn (for cold-reset calculations). */
  lastActivityAt?: number;
  /** Hash of the system prompt the session was created with. */
  promptHash?: string;
};

export function lostRealContext(record: SessionRecord | undefined): boolean {
  return record?.committed === true;
}

export type SessionStore = {
  load(name: string): SessionRecord | undefined;
  save(
    name: string,
    sessionId: string,
    committed?: boolean,
    lastActivityAt?: number,
    promptHash?: string,
  ): void;
  delete(name: string): void;
  archive(name: string): number | null;
  latestArchivedAt(name: string): number | null;
};

export function createSessionStore(sessionsDir: string): SessionStore {
  function filePath(name: string): string {
    return resolvePath(sessionsDir, `${name}.json`);
  }

  return {
    load(name: string): SessionRecord | undefined {
      const path = filePath(name);
      try {
        const data = JSON.parse(readFileSync(path, "utf-8"));
        if (typeof data.sessionId !== "string") return undefined;
        return {
          sessionId: data.sessionId,
          committed: data.committed === true,
          lastActivityAt: typeof data.lastActivityAt === "number" ? data.lastActivityAt : undefined,
          promptHash: typeof data.promptHash === "string" ? data.promptHash : undefined,
        };
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
        warn("mind", `corrupt session file for "${name}", renaming to .corrupt:`, err);
        try {
          renameSync(path, `${path}.corrupt`);
        } catch {}
        return undefined;
      }
    },

    save(
      name: string,
      sessionId: string,
      committed = false,
      lastActivityAt = Date.now(),
      promptHash?: string,
    ) {
      mkdirSync(sessionsDir, { recursive: true });
      writeFileSync(
        filePath(name),
        JSON.stringify({ sessionId, committed, lastActivityAt, promptHash }),
      );
    },

    delete(name: string) {
      try {
        const path = filePath(name);
        if (existsSync(path)) unlinkSync(path);
      } catch (err) {
        log("mind", `failed to delete session file for "${name}":`, err);
      }
    },

    archive(name: string): number | null {
      const path = filePath(name);
      if (!existsSync(path)) return null;
      const now = Date.now();
      const ts = new Date(now).toISOString().replace(/[:.]/g, "-").slice(0, 16);
      const archiveDir = resolvePath(sessionsDir, "archive");
      try {
        mkdirSync(archiveDir, { recursive: true });
        renameSync(path, resolvePath(archiveDir, `${name}-${ts}.json`));
        return now;
      } catch (err) {
        log("mind", `failed to archive session file for "${name}":`, err);
        return null;
      }
    },

    latestArchivedAt(name: string): number | null {
      const archiveDir = resolvePath(sessionsDir, "archive");
      if (!existsSync(archiveDir)) return null;
      const prefix = `${name}-`;
      let latest: number | null = null;
      try {
        for (const file of readdirSync(archiveDir)) {
          if (!file.startsWith(prefix) || !file.endsWith(".json")) continue;
          const tsStr = file.slice(prefix.length, -".json".length);
          const parsed = parseArchiveTimestamp(tsStr);
          if (parsed !== null && (latest === null || parsed > latest)) {
            latest = parsed;
          }
        }
      } catch {}
      return latest;
    },
  };
}
