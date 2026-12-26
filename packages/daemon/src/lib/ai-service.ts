import {
  type Api,
  type CredentialStore,
  defaultProviderAuthContext,
  type Model,
  type OAuthAuth,
  type OAuthCredential,
} from "@earendil-works/pi-ai";
import {
  builtinModels,
  builtinProviders,
  getBuiltinModel,
  getBuiltinModels,
  getBuiltinProviders,
} from "@earendil-works/pi-ai/providers/all";
import {
  ANTIGRAVITY_PROVIDER_ID,
  findAntigravityModel,
  getAntigravityModels,
  hasAntigravityOAuthFile,
  hasSystemAntigravityAuth,
  isAgyAvailable,
} from "./antigravity-catalog.js";
import {
  type AiConfig,
  type AiProviderConfig,
  type CustomModel,
  readGlobalConfig,
  writeGlobalConfig,
} from "./config/setup.js";
import log from "./util/logger.js";

export type { AiConfig, AiProviderConfig, CustomModel } from "./config/setup.js";

const aiLog = log.child("ai-service");

/**
 * pi-ai takes a passed `apiKey` only for providers with an API-key method; an OAuth-only provider
 * (openai-codex) is resolved from the credential store alone, so without this a completion on it
 * fails "Provider is not configured" whatever we pass (#1228). The store serves Volute's own
 * stored OAuth credentials and never writes: Volute is the single refresh authority
 * (`resolveOAuthCredentials`, run before every completion), and a refresh pi-ai started here would
 * rotate the refresh token into a store nothing persists.
 */
const voluteCredentials: CredentialStore = {
  async read(providerId) {
    const oauth = getAiConfig()?.providers[providerId]?.oauth;
    return oauth && { ...oauth, type: "oauth" };
  },
  async list() {
    return [];
  },
  async modify(providerId) {
    return voluteCredentials.read(providerId);
  },
  async delete() {},
};

// One Models collection with every built-in provider registered. Used for
// completion (auth resolved from the apiKey we pass in options, or for an
// OAuth-only provider from `voluteCredentials`) and for provider auth
// introspection. Catalog reads go through the static getBuiltin* helpers so
// they stay synchronous.
const models = builtinModels({ credentials: voluteCredentials });
const authContext = defaultProviderAuthContext();

/**
 * Resolve a provider's API key from an optional stored config key merged with
 * ambient sources (env vars, AWS profiles, ADC files) via the provider's own
 * auth. Replaces the old getEnvApiKey/config lookups. Returns configKey as a
 * fallback when the provider or a representative model is unavailable.
 */
export async function resolveProviderKey(
  providerId: string,
  configKey?: string,
): Promise<string | undefined> {
  const provider = models.getProvider(providerId);
  if (provider?.auth.apiKey) {
    try {
      const credential = configKey ? { type: "api_key" as const, key: configKey } : undefined;
      // Resolution is provider-scoped in pi-ai's auth API — it needs no model, only
      // the provider's own auth and the ambient context. `signal` is required by the
      // interface; we never cancel, so hand it one that is never aborted.
      const res = await provider.auth.apiKey.resolve({
        ctx: authContext,
        credential,
        signal: new AbortController().signal,
      });
      if (res?.auth.apiKey) return res.auth.apiKey;
    } catch (err) {
      aiLog.debug(`api key resolution failed for ${providerId}`, log.errorData(err));
    }
  }
  return configKey;
}

/** The catalog's OAuth implementation for a provider, or undefined if it has none. */
export function providerOAuth(providerId: string): OAuthAuth | undefined {
  return builtinProviders().find((p) => p.id === providerId)?.auth?.oauth;
}

/**
 * Whether an OAuth token needs refreshing (expired, or under 15 minutes left).
 *
 * Lives here rather than beside its web-route callers so `resolveOAuthCredentials`
 * can use it without importing the web layer: pi-ai used to make this decision
 * inside `getOAuthApiKey`, and since 0.80.8 the refresh call is ours to schedule.
 */
export function needsRefresh(oauth: { expires?: number }, now: number = Date.now()): boolean {
  const expires = oauth.expires;
  if (!expires || now >= expires) return true;
  return expires - now < 15 * 60 * 1000;
}

/**
 * Optional hook fired whenever a provider's OAuth credentials are rotated and
 * persisted. The daemon registers this to fan the fresh token out to running
 * minds (see credential-sync.ts), making the daemon the single refresh
 * authority. Registered via setProviderRefreshHook to avoid an import cycle.
 */
type ProviderRefreshHook = (providerId: string) => void;
let providerRefreshHook: ProviderRefreshHook | undefined;

export function setProviderRefreshHook(hook: ProviderRefreshHook | undefined): void {
  providerRefreshHook = hook;
}

/** Fire the registered refresh hook, swallowing/logging any error. */
export function fireProviderRefreshHook(providerId: string): void {
  try {
    providerRefreshHook?.(providerId);
  } catch (err) {
    aiLog.warn(`provider refresh hook failed for ${providerId}`, log.errorData(err));
  }
}

export function getAiConfig(): AiConfig | null {
  const config = readGlobalConfig();
  return config.ai ?? null;
}

export function saveProviderConfig(providerId: string, providerConfig: AiProviderConfig): void {
  const ai = getAiConfig() ?? { providers: {} };
  ai.providers[providerId] = providerConfig;
  const config = readGlobalConfig();
  writeGlobalConfig({ ...config, ai });
}

export function removeProviderConfig(providerId: string): void {
  const ai = getAiConfig();
  if (!ai) return;
  delete ai.providers[providerId];
  const config = readGlobalConfig();
  if (Object.keys(ai.providers).length === 0) {
    delete config.ai;
  } else {
    config.ai = ai;
  }
  writeGlobalConfig(config);
}

export function removeAiConfig(): void {
  const config = readGlobalConfig();
  delete config.ai;
  writeGlobalConfig(config);
}

/** Returns provider IDs that have credentials (config or ambient/env). */
export async function getConfiguredProviders(): Promise<string[]> {
  const ai = getAiConfig();
  const configured = new Set<string>();

  // Providers with explicit config
  if (ai) {
    for (const id of Object.keys(ai.providers)) {
      const p = ai.providers[id];
      if (p.apiKey || p.oauth || p.cli) configured.add(id);
    }
  }

  // Providers with ambient/env credentials
  for (const id of getBuiltinProviders()) {
    if (!configured.has(id) && (await resolveProviderKey(id))) {
      configured.add(id);
    }
  }

  return [...configured];
}

export function isAiConfigured(): boolean {
  return getEnabledModels().length > 0;
}

/**
 * Why a background completion produced no text.
 *
 * The distinction matters to any caller holding a *retry budget*: a `failed` call is a transient
 * condition (outage, 401, rate limit) worth retrying, while `unconfigured` is a steady state.
 * Spending an outage-sized budget on a steady state exhausts it and scars the record permanently
 * — see the provisional week/month retries in summarizer.ts.
 */
export type CompletionOutcome =
  { status: "ok"; text: string } | { status: "unconfigured" } | { status: "failed" };

/**
 * Why this daemon may not call `modelId` for background work, or null when it may — the checks
 * {@link aiCompleteModelOutcome} makes before it resolves credentials. No I/O, so a caller can ask
 * before gathering a prompt it may not be able to send.
 */
export function modelUnusableReason(modelId: string): string | null {
  const model = findModel(modelId);
  if (!model) return "it isn't in the model catalog or registered as a custom model";
  if (!getAiConfig()?.providers[model.provider]) {
    return `its provider (${model.provider}) isn't configured in Settings → AI`;
  }
  if (!callableModel(model)) return `its provider (${model.provider}) needs an OAuth login`;
  const qualified = `${model.provider}:${model.id}`;
  if (!getEnabledModels().some((id) => qualifyModelId(id) === qualified)) {
    return "it isn't enabled in Settings → AI";
  }
  return null;
}

/**
 * Complete with one named model, reporting `unconfigured` — without calling it, and without the
 * per-call "model not found" warning — when this daemon can't reach it: the catalog doesn't know
 * the model, its provider isn't configured in Settings → AI Providers, or that provider yields no
 * credentials — or the host hasn't enabled it. For a mind's own model that is a steady state (a
 * mind may run on credentials only it holds, or on a model newer than the catalog), so callers
 * write their deterministic fallback rather than treating it as an outage.
 *
 * The enabled-models allowlist and a configured provider are both required, because the model id
 * usually comes from mind-writable config: background spend goes only to models the host chose,
 * through providers the host set up here — never to whatever a mind names (#1078).
 */
export async function aiCompleteModelOutcome(
  systemPrompt: string,
  userMessage: string,
  modelId: string,
  opts?: CompletionOptions,
): Promise<CompletionOutcome> {
  if (modelUnusableReason(modelId)) return { status: "unconfigured" };
  const model = findModel(modelId)!;
  const qualified = `${model.provider}:${model.id}`;
  try {
    if (!(await resolveApiKey(model.provider))) return { status: "unconfigured" };
  } catch (err) {
    aiLog.warn(`could not resolve credentials for ${model.provider}`, log.errorData(err));
    return { status: "failed" };
  }
  const text = await aiComplete(systemPrompt, userMessage, qualified, {
    timeoutMs: BACKGROUND_COMPLETION_TIMEOUT_MS,
    ...opts,
  });
  return text === null ? { status: "failed" } : { status: "ok", text };
}

/**
 * Completion for a **one-shot operation the host explicitly invoked** (`volute mind import`),
 * auto-selecting the first enabled model. Background work never comes here: every summary is
 * written by its owner's model (see `completeAsMind`), and this exists only because a host who
 * typed the command chose to spend, and refusing would land an imported mind with no MEMORY.md.
 *
 * Do not reach for this from a background, scheduled, or per-turn path — auto-select usually
 * picks a flagship, and background spend nobody chose is what #381 fixed.
 */
export async function aiCompleteUserInvoked(
  systemPrompt: string,
  userMessage: string,
): Promise<string | null> {
  // Name the model rather than falling back mutely: the host is about to be billed for it.
  const auto = autoSelectModel();
  if (auto) aiLog.info(`host-invoked operation will use ${auto.provider}:${auto.id}`);
  return aiComplete(systemPrompt, userMessage);
}

/** Map a provider ID to its native template. */
function templateForProvider(provider: string): string {
  if (provider === "anthropic") return "claude";
  if (provider === "openai-codex") return "codex";
  if (provider === ANTIGRAVITY_PROVIDER_ID) return "antigravity";
  return "pi";
}

/**
 * Whether a mind on `template` can call a model from `provider`. pi is the
 * multi-provider runtime and runs any pi-ai provider (not antigravity, which is
 * harness-backed via `agy`); claude, codex, and antigravity each run only their own.
 */
export function templateCanRun(template: string, provider: string | undefined): boolean {
  if (template === "pi") return provider !== ANTIGRAVITY_PROVIDER_ID;
  return provider !== undefined && templateForProvider(provider) === template;
}

/** Env var each provider's key is injected under (mirrors mind-manager injection). */
const PROVIDER_ENV_VAR: Record<string, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  "openai-codex": "OPENAI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  openai: "OPENAI_API_KEY",
  google: "GEMINI_API_KEY",
  groq: "GROQ_API_KEY",
  cerebras: "CEREBRAS_API_KEY",
  xai: "XAI_API_KEY",
  mistral: "MISTRAL_API_KEY",
  zai: "ZAI_API_KEY",
};

/**
 * The provider whose credentials a mind of this template needs at spawn. Mirrors
 * the credential injection in `MindManager.startMind`: claude → anthropic, codex →
 * openai-codex, pi → the provider prefix of its `provider:model` id. Returns
 * undefined when the provider can't be determined (a pi mind whose model we don't
 * have) — callers treat that as "can't verify, don't warn".
 */
export function providerForMindTemplate(
  template: string | undefined,
  model?: string,
): string | undefined {
  if (!template || template === "claude") return "anthropic";
  if (template === "codex") return "openai-codex";
  if (template === "antigravity") return ANTIGRAVITY_PROVIDER_ID;
  if (model?.includes(":")) return model.split(":")[0];
  return undefined;
}

/**
 * If a mind of this template/model would spawn without usable model credentials,
 * return a host-actionable warning explaining it will stay silent and how to
 * fix it; otherwise null. Checks the same sources the mind's spawn env is built
 * from: provider OAuth/stored key/ambient env (what the daemon injects), plus the
 * shared and per-mind env.json — which survive into the mind env, and which the
 * warning's own remediation (`volute env set`) writes to, so the recommended fix
 * clears the alarm. Non-blocking by design: creation still proceeds, the mind just
 * can't reply yet.
 */
export async function missingCredentialWarning(
  template: string | undefined,
  model: string | undefined,
  mindName: string,
): Promise<string | null> {
  const provider = providerForMindTemplate(template, model);
  if (!provider) return null; // provider undeterminable — don't warn on the unverifiable
  if (provider === ANTIGRAVITY_PROVIDER_ID) {
    if (!(await isAgyAvailable())) {
      return (
        `The \`agy\` (Antigravity) CLI was not found on PATH, so ${mindName} cannot run until ` +
        `Antigravity CLI is installed.`
      );
    }
    if (await hasAntigravityOAuthFile(mindName)) return null;
    if (hasSystemAntigravityAuth()) return null;
    if (await resolveApiKey("google")) return null;
    if (process.env.GEMINI_API_KEY) return null;
    const { loadMergedEnv } = await import("./config/env.js");
    if (loadMergedEnv(mindName).GEMINI_API_KEY) return null;
    return (
      `Antigravity is not authenticated for ${mindName}, so it will start but stay silent ` +
      `until you sign in under Settings → AI (or Mind Settings, \`volute mind auth ${mindName}\`, or GEMINI_API_KEY).`
    );
  }
  const envVar =
    PROVIDER_ENV_VAR[provider] ?? `${provider.toUpperCase().replace(/-/g, "_")}_API_KEY`;
  if (await resolveApiKey(provider)) return null;
  // Codex also honors an ambient OPENAI_API_KEY that resolveApiKey may not surface.
  if (provider === "openai-codex" && process.env.OPENAI_API_KEY) return null;
  // A key set via `volute env set` (shared or per-mind env.json) is spread into the
  // mind's spawn env and works without a configured provider. Safe pre-create too:
  // a missing per-mind env.json reads as empty and the shared env still applies.
  const { loadMergedEnv } = await import("./config/env.js");
  if (loadMergedEnv(mindName)[envVar]) return null;

  // No usable key. If the provider HAS OAuth configured, resolveApiKey couldn't
  // derive a token from it right now (it swallows a transient OAuthRefreshError
  // and falls through) — a temporary auth-server/refresh failure, not a missing
  // configuration. Never advise reconfiguring a correctly-configured provider (#701).
  if (getAiConfig()?.providers[provider]?.oauth) {
    return (
      `${provider} authentication is temporarily unavailable, so ${mindName} will start but ` +
      `may stay silent until it recovers (OAuth token refresh is failing — usually transient). ` +
      `If it persists, re-check the ${provider} provider in the web dashboard (Settings → Providers).`
    );
  }
  return (
    `No ${provider} credentials are configured, so ${mindName} will start but stay silent ` +
    `until a key is available. Set one with \`volute env set ${envVar} <key> --mind ${mindName}\`, ` +
    `or configure the ${provider} provider in the web dashboard (Settings → Providers).`
  );
}

/**
 * Resolve the best template for a given model ID.
 * Anthropic models → "claude", OpenAI Codex models → "codex", everything else → "pi".
 */
export async function resolveTemplate(modelId?: string): Promise<string> {
  if (!modelId) {
    // Check first enabled model's provider
    const enabled = getEnabledModels();
    if (enabled.length > 0) {
      const model = findModel(enabled[0]);
      if (model) return templateForProvider(model.provider);
    }
    // Check configured providers
    const providers = await getConfiguredProviders();
    if (providers.length === 1) return templateForProvider(providers[0]);
    if (providers.length > 0 && !providers.includes("anthropic")) {
      return templateForProvider(providers[0]);
    }
    return "claude"; // default
  }
  // Parse provider from model ID (pi format: "provider:model-name")
  if (modelId.includes(":")) {
    const provider = modelId.split(":")[0];
    return templateForProvider(provider);
  }
  // Try to resolve the model to determine its provider
  const model = findModel(modelId);
  if (model) return templateForProvider(model.provider);
  // Unknown model without colon — default to claude
  return "claude";
}

/**
 * Match a caller-named model against the admin-enabled list, for a mind on `template`
 * (#1078). A typo, a disabled model, or a model from a provider the template's runtime
 * can't call would all be written into config.json and leave the mind unable to think,
 * so each is refused here with the ids that would work. A bare id matches an enabled
 * `provider:id` entry; the matched entry is returned so the caller writes the model
 * that was actually enabled.
 */
export function matchEnabledModel(
  modelId: string,
  template: string,
): { ok: true; model: string } | { ok: false; error: string } {
  const enabled = getEnabledModels();
  const forTemplate = enabled.filter((id) => {
    const provider = id.includes(":") ? id.slice(0, id.indexOf(":")) : findModel(id)?.provider;
    return templateCanRun(template, provider);
  });
  const named = (id: string) => id === modelId || unqualifyModelId(id) === modelId;

  const match = forTemplate.find(named);
  if (match) return { ok: true, model: match };

  const valid =
    forTemplate.length > 0
      ? `Models enabled for the ${template} template: ${forTemplate.join(", ")}.`
      : `No enabled model runs on the ${template} template — enable one in Settings, or choose another template.`;
  if (enabled.some(named)) {
    return {
      ok: false,
      error: `Model "${modelId}" can't run on the ${template} template. ${valid}`,
    };
  }
  return { ok: false, error: `Unknown or disabled model "${modelId}". ${valid}` };
}

/** Get the admin-configured list of enabled model IDs. */
export function getEnabledModels(): string[] {
  const ai = getAiConfig();
  return ai?.models ?? [];
}

/** Set the list of enabled model IDs. */
export function setEnabledModels(modelIds: string[]): void {
  const ai = getAiConfig() ?? { providers: {} };
  ai.models = modelIds.length > 0 ? modelIds : undefined;
  const config = readGlobalConfig();
  writeGlobalConfig({ ...config, ai });
}

/** Get the admin-defined custom models (not in pi-ai's built-in catalog). */
export function getCustomModels(): CustomModel[] {
  return getAiConfig()?.customModels ?? [];
}

/** Register a custom model for a provider (no-op if it already exists). */
export function addCustomModel(provider: string, id: string, name?: string): void {
  const ai = getAiConfig() ?? { providers: {} };
  const customModels = ai.customModels ?? [];
  if (!customModels.some((m) => m.provider === provider && m.id === id)) {
    customModels.push({ provider, id, ...(name ? { name } : {}) });
  }
  ai.customModels = customModels;
  const config = readGlobalConfig();
  writeGlobalConfig({ ...config, ai });
}

/** Remove a custom model and drop it from the enabled list. */
export function removeCustomModel(provider: string, id: string): void {
  const ai = getAiConfig();
  if (!ai) return;
  const customModels = (ai.customModels ?? []).filter(
    (m) => !(m.provider === provider && m.id === id),
  );
  ai.customModels = customModels.length > 0 ? customModels : undefined;
  if (!ai.customModels) delete ai.customModels;
  if (ai.models) {
    // Enabled ids are provider-qualified ("provider:model").
    const qualified = `${provider}:${id}`;
    ai.models = ai.models.filter((mid) => mid !== qualified);
    if (ai.models.length === 0) delete ai.models;
  }
  const config = readGlobalConfig();
  writeGlobalConfig({ ...config, ai });
}

/** Length of the shared leading prefix of two strings. */
function sharedPrefixLength(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

/**
 * Pick the built-in model of `provider` that best represents a custom model
 * `id`: the sibling sharing the longest id prefix (assumed same family, so
 * likely matching api/compat/caps), breaking ties toward the largest context
 * window. When no family overlaps, this selects the largest-context sibling.
 * Returns undefined when the provider has no built-in models.
 *
 * NOTE: the pi template has its own copy of this heuristic in
 * templates/pi/src/lib/resolve-model.ts (the template can't import daemon code);
 * keep the two in sync.
 */
function pickSibling(provider: string, id: string): Model<Api> | undefined {
  const siblings =
    provider === ANTIGRAVITY_PROVIDER_ID
      ? getAntigravityModels()
      : (getBuiltinModels(provider as never) as Model<Api>[]);
  if (siblings.length === 0) return undefined;
  let best = siblings[0];
  let bestPrefix = -1;
  for (const s of siblings) {
    const prefix = sharedPrefixLength(s.id, id);
    if (prefix > bestPrefix || (prefix === bestPrefix && s.contextWindow > best.contextWindow)) {
      bestPrefix = prefix;
      best = s;
    }
  }
  return best;
}

/**
 * Build a usable Model for a custom id by cloning a sibling built-in model of
 * the same provider (inherits api/baseUrl/compat/caps and its rates) and
 * overriding id/name. The rates are the sibling's, not the custom model's own,
 * which the catalog doesn't know: an approximate price keeps the turn metered,
 * where a zero would leave it outside every spend cap. Returns undefined when
 * the provider has no built-in template.
 */
export function buildCustomModel(
  provider: string,
  id: string,
  name?: string,
): Model<Api> | undefined {
  const sibling = pickSibling(provider, id);
  if (!sibling) return undefined;
  return { ...sibling, id, name: name ?? id };
}

/**
 * Drop any custom models that pi-ai has since added to its built-in catalog
 * (built-in always wins). Writes only when something is pruned. Returns the
 * remaining custom models.
 */
function pruneAbsorbedCustomModels(): CustomModel[] {
  const ai = getAiConfig();
  const custom = ai?.customModels ?? [];
  if (custom.length === 0 || !ai) return custom;
  const kept = custom.filter((cm) => !getBuiltinModel(cm.provider as never, cm.id as never));
  if (kept.length !== custom.length) {
    ai.customModels = kept.length > 0 ? kept : undefined;
    if (!ai.customModels) delete ai.customModels;
    const config = readGlobalConfig();
    writeGlobalConfig({ ...config, ai });
  }
  return kept;
}

/** Returns all models from configured providers, including custom models. */
export async function getAvailableModels(): Promise<Model<Api>[]> {
  const providers = await getConfiguredProviders();
  const configured = new Set(providers);
  const result: Model<Api>[] = [];
  const seen = new Set<string>();
  for (const provider of providers) {
    const providerModels =
      provider === ANTIGRAVITY_PROVIDER_ID
        ? getAntigravityModels()
        : (getBuiltinModels(provider as never) as Model<Api>[]);
    for (const m of providerModels) {
      result.push(m);
      seen.add(m.id);
    }
  }
  // Custom models for configured providers, skipping ids the catalog now covers.
  for (const cm of pruneAbsorbedCustomModels()) {
    if (!configured.has(cm.provider) || seen.has(cm.id)) continue;
    const built = buildCustomModel(cm.provider, cm.id, cm.name);
    if (built) {
      result.push(built);
      seen.add(cm.id);
    } else {
      aiLog.warn(`custom model ${cm.provider}:${cm.id} has no sibling to clone from; skipping`);
    }
  }
  return result;
}

/**
 * Thrown when a provider *has* OAuth configured but resolving/refreshing it
 * failed. This is deliberately distinct from "no OAuth configured" (which returns
 * `undefined`): for subscription-only providers (openai-codex, xai) OAuth is the
 * only credential path, so collapsing a refresh failure into `undefined` makes
 * callers report a correctly-configured provider as "not configured". Callers
 * that have no other credential should surface this error's message.
 *
 * Two classes, worded differently because they need different people to act:
 * - transient (network timeout to the token endpoint, a 5xx, clock skew) —
 *   retrying is the fix, and the message says so;
 * - `reauthRequired` — the auth server rejected the refresh token itself
 *   (`invalid_grant`: expired or revoked). That never recovers on its own; only
 *   the host signing in again does, and the message says that instead of
 *   "try again shortly" (bardo, Nov 2026: 42h of minds told to wait).
 */
export class OAuthRefreshError extends Error {
  constructor(
    readonly providerId: string,
    override readonly cause: unknown,
    readonly reauthRequired = false,
  ) {
    super(
      reauthRequired
        ? `${providerId} sign-in has expired or been revoked (the OAuth refresh token was ` +
            `rejected). This will not recover on its own — the host needs to sign in to ` +
            `${providerId} again in Settings → Providers.`
        : `${providerId} authentication is temporarily unavailable (OAuth token refresh failed). ` +
            `This is usually transient — try again shortly. If it keeps failing, ask your admin to ` +
            `re-check the ${providerId} provider.`,
    );
    this.name = "OAuthRefreshError";
  }
}

/**
 * Whether a refresh failure is the auth server declaring the refresh token dead.
 * `invalid_grant` is the RFC 6749 §5.2 error for an expired or revoked grant; OpenAI
 * answers with codes of its own (`refresh_token_expired`, `_reused`, `_invalidated`).
 * pi-ai's OAuth providers put the token endpoint's response body into their error
 * message (kimi-coding is an exception: it rewrites it as "unauthorized"), so the
 * code is matched there and down the `cause` chain.
 */
export function isInvalidGrant(err: unknown): boolean {
  for (let e = err, depth = 0; e != null && depth < 5; depth++) {
    const message = e instanceof Error ? e.message : String(e);
    if (/invalid_grant|refresh_token_(expired|reused|invalidated)/i.test(message)) return true;
    e = e instanceof Error ? e.cause : undefined;
  }
  return false;
}

/** How long a rejected refresh token is left alone before it is tried once more. */
export const DEAD_GRANT_RECHECK_MS = 30 * 60_000;

/**
 * Refresh tokens the auth server has rejected with `invalid_grant`, per provider,
 * with the error it gave and when. Retrying the same dead token can only fail
 * again, so for {@link DEAD_GRANT_RECHECK_MS} `resolveOAuthCredentials` answers
 * from here without a network call or a log line — on bardo the once-a-minute
 * health check alone logged 5,000 identical errors. After that it tries once more,
 * so a one-off rejection can't keep a live grant out of use for good. Keyed on the
 * token itself: when the host signs in again the stored refresh token changes,
 * the entry stops matching, and the next call tries the new one at once.
 */
const deadGrants = new Map<string, { refresh: string; error: unknown; at: number }>();

/**
 * True while `providerId`'s stored refresh token is one the auth server has
 * rejected — the outage only a host sign-in can end.
 */
export function needsReauth(providerId: string): boolean {
  const refresh = getAiConfig()?.providers[providerId]?.oauth?.refresh;
  return !!refresh && deadGrants.get(providerId)?.refresh === refresh;
}

type StoredOAuth = NonNullable<AiProviderConfig["oauth"]>;

/**
 * Access tokens a provider has refused although their expiry is still ahead, per
 * provider. A sign-in can be ended early on the provider's side, and the stored
 * `expires` never says so. Keyed on the token itself, like {@link deadGrants}: a
 * refresh or a new sign-in replaces it and the entry stops matching.
 */
const rejectedAccess = new Map<string, string>();

/** Whether a stored credential can't be used as it is: near its expiry, or refused. */
export function mustRefresh(providerId: string, oauth: StoredOAuth): boolean {
  return needsRefresh(oauth) || rejectedAccess.get(providerId) === oauth.access;
}

/** How soon after one refused token another refusal may force a refresh again. */
export const REJECTED_ACCESS_COOLDOWN_MS = 5 * 60_000;
const lastRejectedAt = new Map<string, number>();

/**
 * A provider answered a mind's turn with an auth error: stop trusting the stored
 * token's expiry and refresh it now. A refresh that works reaches running minds
 * through the refresh hook; one that fails leaves the provider unhealthy, which is
 * what offers the host a way to sign in again. The cooldown keeps an error that a new
 * token doesn't cure from rotating the grant on every turn.
 */
export async function reportRejectedAccess(providerId: string): Promise<void> {
  const oauth = getAiConfig()?.providers[providerId]?.oauth;
  if (!oauth || rejectedAccess.get(providerId) === oauth.access) return;
  const last = lastRejectedAt.get(providerId);
  if (last !== undefined && Date.now() - last < REJECTED_ACCESS_COOLDOWN_MS) return;
  lastRejectedAt.set(providerId, Date.now());
  rejectedAccess.set(providerId, oauth.access);
  aiLog.warn(`${providerId} refused its stored access token before it expired — refreshing it`);
  try {
    await resolveOAuthCredentials(providerId);
  } catch (err) {
    // Already logged where it failed; the health check retries it and reports it.
    if (!(err instanceof OAuthRefreshError)) throw err;
  }
}

/**
 * One refresh per provider at a time. Refresh tokens rotate, so two callers
 * refreshing the same expired token race: the loser presents a token the winner
 * just spent, gets `invalid_grant`, and would report a healthy sign-in as revoked.
 */
const inflight = new Map<string, Promise<StoredOAuth>>();

/**
 * Resolve and refresh a provider's stored OAuth credential object (not just the
 * derived API key). Some providers need more than a bearer token to authenticate
 * correctly — GitHub Copilot's session tokens are proxy-affinitized, and only the
 * full OAuth credential shape lets pi-ai derive the matching baseUrl at request
 * time (a bare API key falls back to the provider's generic default baseUrl,
 * which the token may not be valid against, producing 421 Misdirected Request).
 * Returns undefined when the provider has no OAuth credentials configured;
 * throws {@link OAuthRefreshError} when OAuth *is* configured but the
 * resolve/refresh failed (so a transient auth outage isn't misread as
 * "not configured") — with `reauthRequired` set when the refresh token was
 * rejected outright.
 */
export async function resolveOAuthCredentials(
  providerId: string,
): Promise<StoredOAuth | undefined> {
  const providerConfig = getAiConfig()?.providers[providerId];
  if (!providerConfig?.oauth) return undefined;

  const dead = deadGrants.get(providerId);
  if (
    dead &&
    dead.refresh === providerConfig.oauth.refresh &&
    Date.now() - dead.at < DEAD_GRANT_RECHECK_MS &&
    mustRefresh(providerId, providerConfig.oauth)
  ) {
    // Already logged when it was rejected; see deadGrants.
    throw new OAuthRefreshError(providerId, dead.error, true);
  }

  const pending = inflight.get(providerId);
  if (pending) return pending;
  const run = refreshOAuth(providerId, providerConfig, providerConfig.oauth).finally(() =>
    inflight.delete(providerId),
  );
  inflight.set(providerId, run);
  return run;
}

async function refreshOAuth(
  providerId: string,
  providerConfig: AiProviderConfig,
  stored: StoredOAuth,
): Promise<StoredOAuth> {
  try {
    const oauth = providerOAuth(providerId);
    if (!oauth) throw new Error(`OAuth resolution returned no credential for ${providerId}`);

    // pi-ai's stored credential is type-tagged; Volute's config predates the tag,
    // so add it on the way in. We keep persisting the untagged shape so an existing
    // secrets.json stays readable by an older build.
    const credential: OAuthCredential = { ...stored, type: "oauth" };
    // Since 0.80.8 pi-ai no longer decides when to refresh — it exposes `refresh`
    // and leaves the schedule to the app. Refresh only when the token is spent, close
    // to it or refused, so a healthy credential costs no network call.
    const fresh = mustRefresh(providerId, stored)
      ? await oauth.refresh(credential, new AbortController().signal)
      : credential;

    const { type: _type, ...next } = fresh;
    // Persist refreshed credentials
    if (next.access !== stored.access) {
      saveProviderConfig(providerId, { ...providerConfig, oauth: next });
      // Fan the rotated token out to running minds (single refresh authority).
      fireProviderRefreshHook(providerId);
    }
    deadGrants.delete(providerId);
    return next;
  } catch (err) {
    // A subscription mind losing its only credential path is a defect, not
    // benign noise — log at error, and throw so callers can tell this apart
    // from an unconfigured provider.
    if (isInvalidGrant(err)) {
      const known = deadGrants.get(providerId)?.refresh === stored.refresh;
      deadGrants.set(providerId, { refresh: stored.refresh, error: err, at: Date.now() });
      if (known) {
        aiLog.debug(`${providerId} OAuth refresh token still rejected on re-check`);
      } else {
        aiLog.error(
          `${providerId} OAuth refresh token was rejected (invalid_grant) — the host must sign ` +
            `in to ${providerId} again in Settings → Providers; re-checking every ` +
            `${DEAD_GRANT_RECHECK_MS / 60_000} minutes until they do`,
          log.errorData(err),
        );
      }
      throw new OAuthRefreshError(providerId, err, true);
    }
    aiLog.error(`OAuth credential resolution failed for ${providerId}`, log.errorData(err));
    throw new OAuthRefreshError(providerId, err);
  }
}

/**
 * Resolve API key for a provider, checking OAuth → config → env var. A transient
 * OAuth refresh failure ({@link OAuthRefreshError}) must not mask a configured
 * API key or env-var fallback, and callers here (health checks, mind spawn,
 * completion) expect `undefined` for "no usable key" — so it falls through to
 * those fallbacks rather than propagating. The imagegen path calls
 * resolveOAuthCredentials directly and surfaces the transient error itself.
 */
export async function resolveApiKey(providerId: string): Promise<string | undefined> {
  const ai = getAiConfig();
  const providerConfig = ai?.providers[providerId];

  try {
    const oauthCreds = await resolveOAuthCredentials(providerId);
    if (oauthCreds) return oauthCreds.access;
  } catch (err) {
    if (!(err instanceof OAuthRefreshError)) throw err;
  }

  return resolveProviderKey(providerId, providerConfig?.apiKey);
}

/** Resolve a model ID to the full provider:model format needed by the pi template. */
export function qualifyModelId(modelId: string): string {
  if (modelId.includes(":")) return modelId;
  const model = findModel(modelId);
  if (model) return `${model.provider}:${model.id}`;
  return modelId;
}

/** Strip provider prefix from a qualified model ID (e.g. "openai-codex:gpt-5.4" → "gpt-5.4"). */
export function unqualifyModelId(modelId: string): string {
  const idx = modelId.indexOf(":");
  return idx >= 0 ? modelId.slice(idx + 1) : modelId;
}

export function findModel(modelId: string): Model<Api> | undefined {
  // Provider-qualified id ("provider:model") resolves within that provider only,
  // so the same bare id under different providers stays unambiguous.
  const colon = modelId.indexOf(":");
  if (colon >= 0) {
    const provider = modelId.slice(0, colon);
    const bareId = modelId.slice(colon + 1);
    if (provider === ANTIGRAVITY_PROVIDER_ID) {
      const agyModel = findAntigravityModel(bareId);
      if (agyModel) return agyModel;
    } else {
      const built = getBuiltinModel(provider as never, bareId as never);
      if (built) return built as Model<Api>;
    }
    for (const cm of getCustomModels()) {
      if (cm.provider === provider && cm.id === bareId) {
        const model = buildCustomModel(cm.provider, cm.id, cm.name);
        if (model) return model;
      }
    }
    return undefined;
  }
  // Bare id: several providers can serve the same one, so a provider the host set up
  // comes before the catalog's order, which would pick one with no credentials.
  const providers = getAiConfig()?.providers ?? {};
  for (const provider of [...getBuiltinProviders(), ANTIGRAVITY_PROVIDER_ID]) {
    const model = provider in providers ? findModel(`${provider}:${modelId}`) : undefined;
    if (model) return model;
  }
  // Otherwise an exact built-in match against the catalog (built-in always wins).
  for (const provider of getBuiltinProviders()) {
    const model = getBuiltinModel(provider as never, modelId as never);
    if (model) return model as Model<Api>;
  }
  const agyBare = findAntigravityModel(modelId);
  if (agyBare) return agyBare;
  // Admin-defined custom models
  for (const cm of getCustomModels()) {
    if (cm.id === modelId) {
      const built = buildCustomModel(cm.provider, cm.id, cm.name);
      if (built) return built;
    }
  }
  // Prefix match fallback
  for (const provider of getBuiltinProviders()) {
    const found = getBuiltinModels(provider as never).find((m) => m.id.startsWith(modelId));
    if (found) return found as Model<Api>;
  }
  return undefined;
}

/** Pick from admin-enabled models. Uses first enabled model. */
function autoSelectModel(): Model<Api> | undefined {
  const enabled = getEnabledModels();
  if (enabled.length === 0) return undefined;
  for (const id of enabled) {
    const model = findModel(id);
    if (model) return model;
  }
  return undefined;
}

/**
 * Deadline for background completions (summaries, rollups, consolidation). They run serially on
 * the summarizer tick, so without one a single hung request would stall all of them.
 */
export const BACKGROUND_COMPLETION_TIMEOUT_MS = 90_000;

/**
 * Settle with `promise`, or reject once `ms` have passed. The timer is unref'd, so a pending
 * deadline never holds the process open.
 */
export function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

export type CompletionOptions = {
  /** Abort the request after this long; the completion then counts as failed. */
  timeoutMs?: number;
  /**
   * Called with a successful completion's cost in USD, from the catalog's rates (a host-added
   * custom model's are those of the catalog model it was cloned from) — null when the model is
   * unpriced in the catalog itself.
   */
  onCost?: (costUsd: number | null) => void;
};

/**
 * The model a completion actually calls, or undefined when there is none. An `openai-codex` API
 * key is an OpenAI platform key — the codex CLI spends it against api.openai.com
 * (`MindManager.startMind` injects it as OPENAI_API_KEY) — while pi-ai's codex API accepts only a
 * ChatGPT OAuth token. So without OAuth a codex model is called as the platform model of the same
 * id, with the codex provider's key (#1228).
 */
function callableModel(model: Model<Api>): Model<Api> | undefined {
  if (model.provider !== "openai-codex" || getAiConfig()?.providers["openai-codex"]?.oauth) {
    return model;
  }
  return getBuiltinModel("openai" as never, model.id as never) as Model<Api> | undefined;
}

export async function aiComplete(
  systemPrompt: string,
  userMessage: string,
  modelId?: string,
  opts?: CompletionOptions,
): Promise<string | null> {
  const found = modelId ? findModel(modelId) : autoSelectModel();
  if (!found) {
    if (modelId) aiLog.warn(`model not found: ${modelId}`);
    else aiLog.debug("no enabled model available for auto-selection");
    return null;
  }
  const model = callableModel(found);
  if (!model) {
    aiLog.warn(`${found.provider}:${found.id} needs OAuth, or a platform model of the same id`);
    return null;
  }

  try {
    // The credential is the configured provider's, even when the call goes to its platform twin.
    const apiKey = await resolveApiKey(found.provider);
    // The rejected sign-in was logged once, when it was rejected; a call made now
    // would only fail and log it again for every summary until the host signs in.
    if (!apiKey && needsReauth(found.provider)) return null;

    const signal = opts?.timeoutMs ? AbortSignal.timeout(opts.timeoutMs) : undefined;
    const request = models.complete(
      model,
      {
        systemPrompt,
        messages: [{ role: "user", content: userMessage, timestamp: Date.now() }],
      },
      apiKey || signal ? { ...(apiKey && { apiKey }), ...(signal && { signal }) } : undefined,
    );
    // The signal cancels the request; the race holds the deadline even for a provider adapter that
    // ignores it, so one hung request can't stall the caller forever.
    const response = opts?.timeoutMs ? await withDeadline(request, opts.timeoutMs) : await request;

    const text = response.content
      .filter((c): c is { type: "text"; text: string } => c.type === "text")
      .map((c) => c.text)
      .join("");

    if (text && opts?.onCost) {
      const unpriced = model.cost.input === 0 && model.cost.output === 0;
      opts.onCost(unpriced ? null : (response.usage?.cost?.total ?? null));
    }
    return text || null;
  } catch (err) {
    aiLog.error(`completion failed (${found.provider}:${model.id})`, log.errorData(err));
    return null;
  }
}
