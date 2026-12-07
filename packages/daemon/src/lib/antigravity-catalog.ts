import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { getBaseName, mindDir, voluteSystemDir } from "./mind/registry.js";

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

/** Whether the `agy` CLI binary is available on PATH. */
export function isAgyAvailable(): boolean {
  try {
    execFileSync(process.platform === "win32" ? "where" : "which", ["agy"], {
      stdio: "ignore",
      timeout: 3000,
    });
    return true;
  } catch {
    return false;
  }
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

/** Persist live model options reported by `agy acp` so Settings & pickers stay current. */
export function saveAntigravityModels(options: Array<{ value: string; name?: string }>): void {
  const seen = new Set<string>();
  const entries: StoredModelEntry[] = [];
  for (const opt of options) {
    if (!opt?.value || seen.has(opt.value)) continue;
    seen.add(opt.value);
    entries.push({
      id: opt.value,
      name: opt.name?.trim() || opt.value,
      contextWindow: 1_048_576,
    });
  }
  if (entries.length === 0) return;
  try {
    const dir = voluteSystemDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(catalogCachePath(), JSON.stringify(entries, null, 2));
  } catch {
    // Best-effort cache write
  }
}

/**
 * Whether `mindName` has a per-mind Antigravity OAuth token file under its (or its
 * parent's) `.mind/gemini/antigravity-cli/` directory. Does not read token contents.
 */
export async function hasAntigravityOAuthFile(mindName: string): Promise<boolean> {
  try {
    const baseName = await getBaseName(mindName);
    const appDir = resolve(mindDir(baseName), ".mind", "gemini", "antigravity-cli");
    if (!existsSync(appDir)) return false;
    const files = readdirSync(appDir);
    return files.some((f) => /oauth|token/i.test(f));
  } catch {
    return false;
  }
}
