/**
 * Pricing for the per-turn `usage` events minds emit.
 *
 * Templates report tokens; only the daemon knows the model catalog, so cost is attached
 * here, once, on receipt — and persisted with the `mind_history` row. That freezes each
 * turn at the price in effect when it ran: a later catalog update never rewrites history.
 *
 * The unit is USD. pi-ai's catalog quotes **USD per million tokens** (verified against
 * v0.80.6: `claude-haiku-4-5` → `{input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25}`),
 * so every rate is divided by 1e6.
 */

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { getBuiltinModel, getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { buildCustomModel, getAiConfig, getCustomModels } from "../ai-service.js";
import { findMind, mindDir } from "../mind/registry.js";
import log from "../util/logger.js";

const plog = log.child("usage-pricing");

/** USD-per-million rates, as the catalog quotes them. */
export type CostRates = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

/** A model id, with its catalog provider when one could be attributed. */
export type ModelRef = { provider?: string; id: string };

/** The token counts a turn used. `cacheRead`/`cacheCreation` are absent for un-upgraded minds. */
export type UsageTokens = {
  input: number;
  output: number;
  cacheRead?: number;
  cacheCreation?: number;
  /** The part of `cacheCreation` written with a 1-hour TTL; the rest is 5-minute. */
  cacheCreation1h?: number;
};

/**
 * The provider a template's model ids belong to when the id carries no `provider:` prefix.
 * pi is absent on purpose: its model ids are always prefixed, so an unprefixed one is
 * genuinely unresolvable rather than defaulting to a guess.
 */
const TEMPLATE_PROVIDER: Record<string, string> = {
  claude: "anthropic",
  codex: "openai",
  antigravity: "antigravity",
};

/**
 * Fallback model per template, used only when the mind's own `home/.config/config.json`
 * can't be read. Mirrors the `model` field of each template's shipped config.json.
 */
const TEMPLATE_DEFAULT_MODEL: Record<string, string> = {
  claude: "claude-opus-4-6",
  codex: "gpt-5.4",
  pi: "openrouter:moonshotai/kimi-k2.5",
  antigravity: "gemini-4-neon",
};

/** Whether the catalog knows this provider — the test for "is this prefix really a provider?". */
function isKnownProvider(provider: string): boolean {
  if (provider === "antigravity") return true;
  return (getBuiltinModels(provider as never) as unknown[]).length > 0;
}

/**
 * Split a model reference into provider and id.
 *
 * A `provider:id` prefix wins (pi's format, and the format a mind's config.json uses) —
 * but only when the catalog actually knows that provider. Not every colon is a provider
 * separator: a Bedrock or Vertex deployment id looks like
 * `us.anthropic.claude-opus-4-6-20260115-v1:0`, and splitting it would mangle the id down
 * to `0` and stamp the mangled form into history for later surfaces to display. When the
 * prefix isn't a provider the id is kept whole and the provider comes from the template.
 *
 * The provider can end up undefined — an id we can't attribute to a catalog. That is a
 * recorded fact (the id survives, the cost is null), not a guess.
 */
export function parseModelRef(model: string | undefined, template?: string): ModelRef | null {
  if (!model) return null;
  const colon = model.indexOf(":");
  if (colon > 0) {
    const provider = model.slice(0, colon);
    if (isKnownProvider(provider)) return { provider, id: model.slice(colon + 1) };
  }
  return { provider: template ? TEMPLATE_PROVIDER[template] : undefined, id: model };
}

/** Render a ref the way it is stamped into history: `provider:id`, or the bare id. */
export function formatModelRef(ref: ModelRef): string {
  return ref.provider ? `${ref.provider}:${ref.id}` : ref.id;
}

/**
 * Whether `id` names the model `base`: the same id, a dated form of it
 * (`claude-opus-4-6-20260115`), or either carrying the SDK's `[1m]` context suffix
 * (`claude-opus-4-6[1m]`). Directional — `gpt-5.9` does not name `gpt-5`, and neither
 * does `gpt-5` name `gpt-5-mini`.
 */
export function sameModel(id: string, base: string): boolean {
  const a = id.replace(/\[1m\]$/i, "");
  const b = base.replace(/\[1m\]$/i, "");
  return a === b || a.startsWith(`${b}-`);
}

/**
 * The catalog rates for a model, or null when the model is unknown or unpriced.
 *
 * A model the host registered as custom is priced at the rates of the catalog model it is
 * cloned from (`buildCustomModel`): approximate, but metered — a null here leaves every turn
 * on it outside the spend cap.
 *
 * Providers hand back dated ids (`claude-sonnet-4-5-20250929`) that the catalog may not
 * carry verbatim, so an exact miss falls back to the longest catalog id the given id
 * extends at a `-` boundary — `claude-opus-4-6-20260115` resolves to `claude-opus-4-6`,
 * while `gpt-5.9` does *not* silently resolve to `gpt-5`.
 *
 * "Unpriced" is `input === 0 && output === 0` together — a catalog entry with no rates. A
 * single zero field is not enough: `openai/gpt-4` legitimately has `cacheRead: 0`.
 */
export function lookupRates(ref: ModelRef): CostRates | null {
  if (!ref.provider) return null;
  let model = getBuiltinModel(ref.provider as never, ref.id as never) as Model<Api> | undefined;
  if (!model && getCustomModels().some((c) => c.provider === ref.provider && c.id === ref.id)) {
    model = buildCustomModel(ref.provider, ref.id);
  }
  if (!model) {
    let best: Model<Api> | undefined;
    for (const candidate of getBuiltinModels(ref.provider as never) as Model<Api>[]) {
      if (!sameModel(ref.id, candidate.id)) continue;
      if (!best || candidate.id.length > best.id.length) best = candidate;
    }
    model = best;
  }
  if (!model) return null;
  const cost = model.cost;
  if (cost.input === 0 && cost.output === 0) return null;
  return {
    input: cost.input,
    output: cost.output,
    cacheRead: cost.cacheRead,
    cacheWrite: cost.cacheWrite,
  };
}

/**
 * Cost of a turn in USD.
 *
 * Tiered pricing (`ModelCost.tiers`, e.g. gpt-5.4 above 272k input tokens) is deliberately
 * ignored: tiers apply per *request*, and a usage event is a per-*turn* aggregate over
 * however many requests the tool loop made, so no tier can be picked correctly from it.
 * The base rate is the honest approximation.
 *
 * The catalog's `cacheWrite` is the 5-minute rate (1.25x input). A 1-hour write costs 2x
 * input — Anthropic's published multiplier, and exactly what pi-ai's own `calculateCost`
 * charges for its `cacheWrite1h` — so that share is priced off `input` instead. Writes
 * are only priced as 1-hour when the template reports the split: the TTL depends on the
 * SDK, the auth mode and the backend, so no default can be right for all of them.
 */
export function costOf(rates: CostRates, tokens: UsageTokens): number {
  const cacheCreation = tokens.cacheCreation ?? 0;
  const long = Math.min(tokens.cacheCreation1h ?? 0, cacheCreation);
  return (
    (tokens.input * rates.input +
      tokens.output * rates.output +
      (tokens.cacheRead ?? 0) * rates.cacheRead +
      (cacheCreation - long) * rates.cacheWrite +
      long * rates.input * 2) /
    1_000_000
  );
}

/** What a priced usage event carries on top of its token counts. */
export type UsagePricing = {
  /** Turn cost in USD, or null when the model is unknown, unpriced, or the counts are partial. */
  cost_usd: number | null;
  /** `provider:id` of the model the turn was priced against — or the bare id, unattributed. */
  model?: string;
  /**
   * True when the template that emitted this event predates cache accounting, so the
   * token counts are missing cache reads/writes. Such a turn is left unpriced rather than
   * given a number that is wrong by an order of magnitude, and surfaces label it as such.
   *
   * The spend budget consults this via `cost_usd`, which is null for exactly these
   * turns: `SpendBudget.recordUsage` accumulates nothing for them and flags the period
   * `hasUnpricedTurns`, so a figure that is a floor is never presented as a total.
   */
  partial?: boolean;
};

/** One model's slice of a turn, as the templates emit it. */
type ModelSlice = {
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
};

/** Read `metadata.models` if it carries a usable per-model breakdown. */
function readModelSlices(value: unknown): ModelSlice[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const slices: ModelSlice[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") return undefined;
    const s = raw as Record<string, unknown>;
    if (typeof s.model !== "string") return undefined;
    slices.push({
      model: s.model,
      input_tokens: num(s.input_tokens) ?? 0,
      output_tokens: num(s.output_tokens) ?? 0,
      cache_read_input_tokens: num(s.cache_read_input_tokens) ?? 0,
      cache_creation_input_tokens: num(s.cache_creation_input_tokens) ?? 0,
    });
  }
  return slices;
}

/**
 * Sum a per-model breakdown, each slice at its own model's rates.
 *
 * All-or-nothing: one unpriceable slice takes the whole turn unpriced. A sum missing a
 * model's share is not a cheaper turn, it is a wrong number, and nothing downstream could
 * tell the two apart.
 *
 * `cacheCreation1h` is the turn's 1-hour writes. They are the main loop's (`usage` is
 * main-loop only), so they go on `main`; every other slice's writes — subagents,
 * side-calls — are priced at the 5-minute rate.
 */
function priceSlices(
  slices: ModelSlice[],
  ctx: { mind?: string; template?: string },
  main?: ModelSlice,
  cacheCreation1h = 0,
): number | null {
  let total = 0;
  for (const slice of slices) {
    const ref = parseModelRef(slice.model, ctx.template);
    const rates = ref && lookupRates(ref);
    if (!rates) {
      plog.warn(
        `no pricing for ${slice.model}${ctx.mind ? ` (${ctx.mind})` : ""} — recording the turn without cost`,
      );
      return null;
    }
    total += costOf(rates, {
      input: slice.input_tokens,
      output: slice.output_tokens,
      cacheRead: slice.cache_read_input_tokens,
      cacheCreation: slice.cache_creation_input_tokens,
      cacheCreation1h: slice === main ? cacheCreation1h : 0,
    });
  }
  return total;
}

/**
 * The slice the SDK filed the main loop under, given the key the template reported.
 *
 * Exact match first. Failing that, the one slice that is the same model by `sameModel`, in
 * either direction — a dated id against its alias, or one side carrying `[1m]`. None, or more than one, is `undefined`: guessing would put the 1-hour writes on a
 * subagent's slice.
 */
function findMainSlice(slices: ModelSlice[], mainModel: string): ModelSlice | undefined {
  const exact = slices.find((s) => s.model === mainModel);
  if (exact) return exact;
  const related = slices.filter(
    (s) => sameModel(s.model, mainModel) || sameModel(mainModel, s.model),
  );
  return related.length === 1 ? related[0] : undefined;
}

/**
 * Whether an *unmarked* breakdown — one from a template that sends no `main_model` —
 * describes *this turn*, or something larger.
 *
 * A mind runs its own copy of the template, so a breakdown can arrive from one that
 * predates the #981 fix and forwards the SDK's session-cumulative `modelUsage` as though
 * it were the turn's. Priced, that bills the whole stream over again on every turn — spend
 * grows as the sum of partial sums. On bardo it billed a $0.36 turn at $4.22 and held a
 * mind that had not reached its cap.
 *
 * The test is on the *primary* model's slice, never the slice sum: on a genuine
 * multi-model turn the top-level `usage` covers the primary model only, so a side-call's
 * tokens legitimately push the sum past the aggregate while the primary slice still
 * matches it. A primary slice claiming *more* than the turn's own usage, on the other
 * hand, cannot be describing this turn.
 *
 * Only fires on evidence: when no slice can be identified as the primary one, the
 * breakdown is trusted as before.
 *
 * Its premise fails for Task subagents: the SDK files an `inherit` subagent under the main
 * loop's key while `usage` excludes it, so every subagent turn trips this and is priced on
 * the aggregate, dropping the subagent's cost (#984). Templates that send `main_model`
 * difference the counter themselves and skip this check; minds still on an older template
 * undercount their subagents until `volute mind upgrade`.
 */
function slicesDescribeThisTurn(slices: ModelSlice[], ref: ModelRef, aggregate: UsageTokens) {
  const primary =
    slices.find((s) => s.model === ref.id) ?? (slices.length === 1 ? slices[0] : undefined);
  if (!primary) return true;
  return (
    primary.input_tokens <= aggregate.input &&
    primary.output_tokens <= aggregate.output &&
    primary.cache_read_input_tokens <= (aggregate.cacheRead ?? 0) &&
    primary.cache_creation_input_tokens <= (aggregate.cacheCreation ?? 0)
  );
}

/** Read a metadata field as a finite number, or undefined when absent/unusable. */
function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Price a usage event's metadata, returning the fields to merge into it.
 *
 * `metadata` is exactly what the mind sent. Absence is meaningful throughout: a missing
 * cache field means "this mind's template doesn't report it", not zero.
 */
export function priceUsageMetadata(
  metadata: Record<string, unknown>,
  ctx: { mind?: string; template?: string; configuredModel?: string },
): UsagePricing {
  const cacheRead = num(metadata.cache_read_input_tokens);
  const cacheCreation = num(metadata.cache_creation_input_tokens);
  const slices = readModelSlices(metadata.models);
  // A breakdown only comes from a template that reports cache, so its presence rules out
  // the legacy two-field shape even if the aggregate cache fields were somehow dropped.
  const partial = !slices && cacheRead === undefined && cacheCreation === undefined;

  const declared = typeof metadata.model === "string" ? metadata.model : undefined;
  // `parseModelRef` returns a *non-null* ref with no provider for a bare id it can't
  // attribute, so a plain `??` chain short-circuits on it and never consults the
  // candidates that would have resolved one. Rather than fall through to a different
  // model — the declared id is the ground truth of what actually ran — keep it and
  // borrow the provider from whatever else we know about this mind.
  const candidates = [
    parseModelRef(declared, ctx.template),
    parseModelRef(ctx.configuredModel, ctx.template),
    parseModelRef(ctx.template ? TEMPLATE_DEFAULT_MODEL[ctx.template] : undefined, ctx.template),
  ].filter((r): r is ModelRef => r !== null);
  let ref = candidates[0] ?? null;
  if (ref && !ref.provider) {
    const provider = candidates.find((c) => c.provider)?.provider;
    if (provider) ref = { provider, id: ref.id };
  }

  const result: UsagePricing = { cost_usd: null };
  if (partial) result.partial = true;
  if (!ref) {
    plog.warn(
      `no model for usage event${ctx.mind ? ` from ${ctx.mind}` : ""} — recording tokens without cost`,
    );
    return result;
  }
  result.model = formatModelRef(ref);

  // A partial turn keeps its resolved model (surfaces name it) but stays unpriced: cache
  // reads are most of a long-running mind's throughput, so pricing input+output alone
  // would understate the bill by orders of magnitude.
  if (partial) return result;

  const tokens: UsageTokens = {
    input: num(metadata.input_tokens) ?? 0,
    output: num(metadata.output_tokens) ?? 0,
    cacheRead,
    cacheCreation,
    cacheCreation1h: num(metadata.cache_creation_1h_input_tokens),
  };

  // Prefer the per-model breakdown: a turn spanning a main model and a cheaper side-call
  // has a true cost that no single-model attribution can express. Unless the breakdown
  // isn't this turn's, in which case the aggregate below is the ground truth we still
  // have — an undercount by whatever the side-calls used, rather than an overcount by the
  // whole stream.
  // A `main_model` marks a breakdown the template already differenced to this turn, and
  // names the slice the main loop — and so the 1-hour writes — belongs to (#984).
  const mainModel = typeof metadata.main_model === "string" ? metadata.main_model : undefined;
  let aggregateRef = ref;
  if (slices && mainModel) {
    const main = findMainSlice(slices, mainModel);
    if (main) {
      result.cost_usd = priceSlices(slices, ctx, main, tokens.cacheCreation1h);
      return result;
    }
    // The subagents can't be separated from the main loop without knowing which slice is
    // which, so price only what can be: the main loop's own aggregate, 1h split included.
    plog.warn(
      `${ctx.mind ? `${ctx.mind}: ` : ""}main_model ${mainModel} matches no per-model slice ` +
        `(${slices.map((s) => s.model).join(", ")}) — pricing the main loop's aggregate; ` +
        "this turn's subagents and side-calls go uncounted.",
    );
    // At the main loop's rates when they resolve: `model` is the dominant label, which a
    // subagent can hold. When they don't, the label is still the better guess than nothing.
    const parsed = parseModelRef(mainModel, ctx.template);
    const mainRef = parsed && (parsed.provider ? parsed : { ...parsed, provider: ref.provider });
    if (mainRef && lookupRates(mainRef)) aggregateRef = mainRef;
  } else if (slices) {
    if (slicesDescribeThisTurn(slices, ref, tokens)) {
      result.cost_usd = priceSlices(slices, ctx);
      return result;
    }
    plog.warn(
      `${ctx.mind ? `${ctx.mind}: ` : ""}per-model usage exceeds the turn's own totals — ` +
        "pricing the aggregate instead. The mind's template forwards a session-cumulative " +
        "counter as this turn's breakdown (#981); `volute mind upgrade` fixes it.",
    );
  }

  // Stamp the model the turn is actually priced against.
  result.model = formatModelRef(aggregateRef);
  const rates = lookupRates(aggregateRef);
  if (!rates) {
    plog.warn(`no pricing for ${formatModelRef(aggregateRef)} — recording tokens without cost`);
    return result;
  }
  result.cost_usd = costOf(rates, tokens);
  return result;
}

/**
 * The template and configured model for a mind, used to resolve an event that names no
 * model of its own. Read per usage event (one per turn, so a row lookup and a small file
 * read), rather than cached, so an upgrade or a model change takes effect immediately.
 */
export async function mindPricingContext(
  mind: string,
): Promise<{ mind: string; template?: string; configuredModel?: string }> {
  const entry = await findMind(mind);
  // A variant's registry row carries no template (`addVariant` doesn't write one), so
  // fall back to its parent's. Without this a variant's bare model id resolves to no
  // provider, the turn prices to null, and its spend counts zero against the
  // install-wide cap — a mind could split itself to spend past the host's budget.
  const template =
    entry?.template ?? (entry?.parent ? (await findMind(entry.parent))?.template : undefined);
  let configuredModel: string | undefined;
  try {
    // Honour the registry's `dir` — variants live in git worktrees and spirits can sit in a
    // custom setup dir, so `mindDir()` alone would miss the config and silently fall through
    // to the template default, pricing the turn against a model the mind never ran.
    const dir = entry?.dir ?? mindDir(mind);
    const raw = await readFile(resolve(dir, "home/.config/config.json"), "utf-8");
    const model: unknown = JSON.parse(raw).model;
    if (typeof model === "string") configuredModel = model;
  } catch {
    // No readable config (a variant mid-setup, a mind whose dir moved) — fall back to the
    // template default below. Not worth a warning per turn.
  }
  return { mind, template, configuredModel };
}

/** The Claude SDK's model aliases; the SDK resolves each to its newest family member. */
const SDK_ALIASES = new Set(["haiku", "sonnet", "opus", "fable"]);

/** `claude-<family>-<major>[-<minor>]` → [major, minor]; null for dated or unrelated ids. */
function familyVersion(id: string, family: string): [number, number] | null {
  const m = id.match(new RegExp(`^claude-${family}-(\\d+)(?:-(\\d{1,2}))?$`));
  return m ? [Number(m[1]), Number(m[2] ?? 0)] : null;
}

/**
 * Resolve a Claude SDK alias (`haiku`, `anthropic:opus`, …) to the newest concrete Anthropic
 * model this daemon knows — the built-in catalog plus the host's custom models — so a mind
 * configured with an alias can be priced and called like any other. Anything that isn't an
 * alias is returned unchanged.
 */
export function resolveModelAlias(ref: string): string {
  const bare = ref.startsWith("anthropic:") ? ref.slice("anthropic:".length) : ref;
  if (!SDK_ALIASES.has(bare)) return ref;
  const ids = [
    ...(getBuiltinModels("anthropic" as never) as Model<Api>[]).map((m) => m.id),
    ...getCustomModels()
      .filter((c) => c.provider === "anthropic")
      .map((c) => c.id),
  ];
  let best: { id: string; v: [number, number] } | null = null;
  for (const id of ids) {
    const v = familyVersion(id, bare);
    if (v && (!best || v[0] > best.v[0] || (v[0] === best.v[0] && v[1] > best.v[1]))) {
      best = { id, v };
    }
  }
  return best ? `anthropic:${best.id}` : ref;
}

/**
 * The model a mind thinks with, as `provider:id` (or a bare id when the provider can't be
 * told), with the SDK's `[1m]` context suffix dropped and an SDK alias resolved — the model
 * its summaries are written by. Null when neither its config nor its template names one.
 */
export async function mindModelId(mind: string): Promise<string | null> {
  const { template, configuredModel } = await mindPricingContext(mind);
  const model = configuredModel ?? (template ? TEMPLATE_DEFAULT_MODEL[template] : undefined);
  let ref = parseModelRef(model, template);
  if (!ref) return null;
  // A codex mind thinks through the host's `openai-codex` credentials (`MindManager.startMind`),
  // so when that provider is configured its bare id belongs there — asking `openai`, the pricing
  // default, finds nothing on a host without that provider (#1228). Pricing keeps `openai`: the
  // rates are the same, and its catalog carries ids the codex one doesn't.
  if (
    template === "codex" &&
    !parseModelRef(model)?.provider &&
    getAiConfig()?.providers["openai-codex"]
  ) {
    ref = { ...ref, provider: "openai-codex" };
  }
  return resolveModelAlias(formatModelRef({ ...ref, id: ref.id.replace(/\[1m\]$/i, "") }));
}
