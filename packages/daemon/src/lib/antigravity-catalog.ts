import {
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { access } from "node:fs/promises";
import { delimiter, resolve } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { findMind, mindDir, voluteSystemDir } from "./mind/registry.js";

export const ANTIGRAVITY_PROVIDER_ID = "antigravity";

type StoredModelEntry = {
  id: string;
  name: string;
  contextWindow?: number;
};

/**
 * Curated fallback catalog for Antigravity harness models, used until a live `agy acp`
 * session reports the account's exact `availableModels` / `configOptions`.
 */
const DEFAULT_ENTRIES: StoredModelEntry[] = [
  { id: "gemini-4-neon", name: "Gemini 4 Neon", contextWindow: 1_048_576 },
  { id: "gemini-4-carbon", name: "Gemini 4 Carbon", contextWindow: 1_048_576 },
  { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", contextWindow: 1_048_576 },
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", contextWindow: 1_048_576 },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", contextWindow: 1_048_576 },
];

function toCatalogModel(entry: StoredModelEntry): Model<Api> {
  return {
    id: entry.id,
    name: entry.name,
    api: "google-generative-ai" as Api,
    provider: ANTIGRAVITY_PROVIDER_ID as Model<Api>["provider"],
    baseUrl: "https://antigravity.google",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: entry.contextWindow ?? 1_048_576,
    maxTokens: 65_536,
  };
}

function catalogCachePath(): string {
  return resolve(voluteSystemDir(), "antigravity-models.json");
}

const AGY_CHECK_TTL_MS = 60_000;
let agyCheck: { at: number; path: string | undefined; result: Promise<boolean> } | undefined;

async function findAgyOnPath(path: string): Promise<boolean> {
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    try {
      await access(resolve(dir, "agy"), constants.X_OK);
      return true;
    } catch {
      // Not in this directory
    }
  }
  return false;
}

/**
 * Whether the `agy` CLI binary is available on PATH. Async and cached for a minute: this
 * runs on every summary completion and on request paths, where a synchronous `which`
 * would stall the event loop for every mind.
 */
export function isAgyAvailable(): Promise<boolean> {
  const path = process.env.PATH;
  if (!agyCheck || agyCheck.path !== path || Date.now() - agyCheck.at >= AGY_CHECK_TTL_MS) {
    agyCheck = { at: Date.now(), path, result: findAgyOnPath(path ?? "") };
  }
  return agyCheck.result;
}

/** Return Antigravity models from the cached live discovery file, falling back to curated defaults. */
export function getAntigravityModels(): Model<Api>[] {
  try {
    const path = catalogCachePath();
    if (existsSync(path)) {
      const raw = JSON.parse(readFileSync(path, "utf-8")) as StoredModelEntry[];
      if (Array.isArray(raw) && raw.length > 0) {
        const valid = raw.filter(
          (e): e is StoredModelEntry =>
            typeof e?.id === "string" && e.id.length > 0 && typeof e?.name === "string",
        );
        if (valid.length > 0) return valid.map(toCatalogModel);
      }
    }
  } catch {
    // Fall through to curated defaults
  }
  return DEFAULT_ENTRIES.map(toCatalogModel);
}

/** Find one Antigravity model by bare ID. */
export function findAntigravityModel(bareId: string): Model<Api> | undefined {
  return getAntigravityModels().find((m) => m.id === bareId);
}

/**
 * Merge live model options reported by `agy acp` into the catalog so Settings & pickers
 * stay current. Adds and renames, never removes: accounts differ in what they offer, and
 * a model one mind's account lacks may be the one another mind runs on.
 */
export function saveAntigravityModels(options: Array<{ value: string; name?: string }>): void {
  const current = getAntigravityModels();
  const byId = new Map<string, StoredModelEntry>(
    current.map((m) => [m.id, { id: m.id, name: m.name, contextWindow: m.contextWindow }]),
  );
  let changed = false;
  for (const opt of options) {
    if (!opt?.value) continue;
    const name = opt.name?.trim() || opt.value;
    const existing = byId.get(opt.value);
    if (existing?.name === name) continue;
    byId.set(opt.value, {
      id: opt.value,
      name,
      contextWindow: existing?.contextWindow ?? 1_048_576,
    });
    changed = true;
  }
  if (!changed) return;
  const entries = [...byId.values()];
  try {
    const dir = voluteSystemDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(catalogCachePath(), JSON.stringify(entries, null, 2));
  } catch {
    // Best-effort cache write
  }
}

/** Directory storing system-wide Antigravity OAuth tokens shared with minds. */
export function systemAntigravityAuthDir(): string {
  return resolve(voluteSystemDir(), "antigravity-auth");
}

/**
 * Resolve the base mind name and its directory (handling variants and the spirit,
 * which lives under `voluteSystemDir()/spirit` rather than `mindDir()`).
 */
export async function resolveMindBaseDir(
  mindName: string,
): Promise<{ baseName: string; baseDir: string }> {
  const entry = await findMind(mindName);
  if (entry?.parent) {
    const parentEntry = await findMind(entry.parent);
    return { baseName: entry.parent, baseDir: parentEntry?.dir ?? mindDir(entry.parent) };
  }
  return { baseName: mindName, baseDir: entry?.dir ?? mindDir(mindName) };
}

/** Whether `geminiDir` holds an Antigravity OAuth/token regular file (never follows symlinks). */
export function hasAntigravityOAuthFileInDir(geminiDir: string): boolean {
  for (const dir of [resolve(geminiDir, "antigravity-cli"), geminiDir]) {
    try {
      const dirStat = lstatSync(dir);
      if (!dirStat.isDirectory()) continue;
      for (const name of readdirSync(dir)) {
        if (!/oauth|token/i.test(name)) continue;
        try {
          if (lstatSync(resolve(dir, name)).isFile()) return true;
        } catch {
          // Ignore races / unreadable entries
        }
      }
    } catch {
      // Directory absent or unreadable
    }
  }
  return false;
}

/** Whether system-wide Antigravity OAuth credentials exist. */
export function hasSystemAntigravityAuth(): boolean {
  return hasAntigravityOAuthFileInDir(systemAntigravityAuthDir());
}

/**
 * Whether `mindName` has a per-mind Antigravity OAuth token file under its (or its
 * parent's) `.mind/gemini/` directory. Does not read token contents.
 */
export async function hasAntigravityOAuthFile(mindName: string): Promise<boolean> {
  try {
    const { baseDir } = await resolveMindBaseDir(mindName);
    return hasAntigravityOAuthFileInDir(resolve(baseDir, ".mind", "gemini"));
  } catch {
    return false;
  }
}
