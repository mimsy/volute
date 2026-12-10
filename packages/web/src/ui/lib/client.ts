// Typed API client using plain fetch against /api/v1/ endpoints.
// No Hono RPC dependency — same interface works against daemon or Worker proxy.
// In remote mode, the service worker intercepts and proxies these requests.

import type {
  AvailableUser,
  ChannelInfo,
  ChannelSettings,
  Conversation,
  ConversationWithParticipants,
  FeedDigest,
  FeedResponse,
  HistoryMessage,
  HistorySession,
  Message,
  Mind,
  MindConfig,
  MindEnv,
  MindSkillInfo,
  Participant,
  Prompt,
  SharedSkill,
  SummaryRow,
  TurnRow,
  UpdateResult,
  Variant,
} from "@volute/api";
import { createClient, type VoluteClient } from "@volute/api/client";
import type { CursorResponse } from "@volute/api/pagination";
import type { ExtensionManagementInfo } from "./extensions";

// Singleton client instance — uses relative paths (service worker handles remote proxying)
let _client: VoluteClient = createClient();

/** Reconfigure the API client (e.g., when switching between local and remote mode) */
export function configureClient(opts: { baseUrl?: string; token?: string }): void {
  _client = createClient(opts);
}

const V1 = "/api/v1";

function get<T>(path: string): Promise<T> {
  return _client.get<T>(path);
}
function post<T>(path: string, body?: unknown): Promise<T> {
  return _client.post<T>(path, body);
}
function put(path: string, body?: unknown): Promise<void> {
  return _client.put(path, body);
}
function del(path: string): Promise<void> {
  return _client.del(path);
}

// --- Minds ---

export function fetchMinds(): Promise<Mind[]> {
  return get(`${V1}/minds`);
}

export function fetchMind(name: string): Promise<Mind> {
  return get(`${V1}/minds/${enc(name)}`);
}

export type ContextBreakdown = {
  systemPrompt: number;
  sdkInstructions: number;
  skillDescriptions: number;
  conversation: {
    userText: number;
    assistantText: number;
    thinking: number;
    toolUse: number;
    toolResult: number;
  };
};

export type ContextInfo = {
  sessions: Array<{
    name: string;
    contextTokens: number;
    contextWindow?: number;
    breakdown?: ContextBreakdown;
  }>;
  systemPrompt: number;
};

export function fetchMindContext(name: string): Promise<ContextInfo> {
  return get(`${V1}/minds/${enc(name)}/context`);
}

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

export function fetchMindContextMessages(name: string): Promise<ContextMessages> {
  return get(`${V1}/minds/${enc(name)}/context/messages`);
}

export function startMind(name: string): Promise<void> {
  return post(`${V1}/minds/${enc(name)}/start`);
}

export function stopMind(name: string): Promise<void> {
  return post(`${V1}/minds/${enc(name)}/stop`);
}

export function deleteMind(name: string, force = false): Promise<void> {
  return del(`${V1}/minds/${enc(name)}${force ? "?force=true" : ""}`);
}

export function createSeedMind(
  name: string,
  opts?: {
    description?: string;
    template?: string;
    model?: string;
    seedSoul?: string;
    skills?: string[];
  },
): Promise<{ name: string; port: number }> {
  return post(`${V1}/minds`, { name, stage: "seed", ...opts });
}

// --- Mind conversations (all channels) ---

export function fetchMindConversations(name: string): Promise<ConversationWithParticipants[]> {
  return get(`${V1}/minds/${enc(name)}/conversations`);
}

export function fetchMindConversationMessages(
  mindName: string,
  conversationId: string,
  opts?: { before?: number; limit?: number },
): Promise<CursorResponse<Message>> {
  const params = new URLSearchParams();
  if (opts?.before != null) params.set("before", String(opts.before));
  if (opts?.limit != null) params.set("limit", String(opts.limit));
  const qs = params.toString();
  return get(
    `${V1}/minds/${enc(mindName)}/conversations/${enc(conversationId)}/messages${qs ? `?${qs}` : ""}`,
  );
}

// --- Conversations ---

export function fetchConversations(): Promise<ConversationWithParticipants[]> {
  return get(`${V1}/conversations`);
}

export function fetchConversationMessages(
  conversationId: string,
  opts?: { before?: number; limit?: number },
): Promise<CursorResponse<Message>> {
  const params = new URLSearchParams();
  if (opts?.before != null) params.set("before", String(opts.before));
  if (opts?.limit != null) params.set("limit", String(opts.limit));
  const qs = params.toString();
  return get(`${V1}/conversations/${enc(conversationId)}/messages${qs ? `?${qs}` : ""}`);
}

export function fetchConversationParticipants(conversationId: string): Promise<Participant[]> {
  return get(`${V1}/conversations/${enc(conversationId)}/participants`);
}

export function deleteConversation(conversationId: string): Promise<void> {
  return del(`${V1}/conversations/${enc(conversationId)}`);
}

export function markAsRead(conversationId: string): Promise<void> {
  return post(`${V1}/conversations/${enc(conversationId)}/read`);
}

export function setConversationPrivate(id: string, isPrivate: boolean): Promise<void> {
  return put(`${V1}/conversations/${enc(id)}/private`, { private: isPrivate });
}

// --- Chat ---

export type SpiritStatus = "running" | "sleeping" | "waking" | "unavailable";

export function sendChat(opts: {
  message: string;
  conversationId?: string;
  targetMind?: string;
  images?: Array<{ media_type: string; data: string }>;
  files?: Array<{ filename: string; data: string }>;
}): Promise<{
  ok: boolean;
  conversationId: string;
  spirit?: SpiritStatus;
  spiritName?: string;
}> {
  return post(`${V1}/chat`, {
    message: opts.message || undefined,
    conversationId: opts.conversationId,
    targetMind: opts.targetMind,
    images: opts.images && opts.images.length > 0 ? opts.images : undefined,
    files: opts.files && opts.files.length > 0 ? opts.files : undefined,
  });
}

// --- Typing ---

export function reportTyping(
  mindName: string,
  channel: string,
  sender: string,
  active: boolean,
): void {
  _client
    .fetch(`${V1}/minds/${enc(mindName)}/typing`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ channel, sender, active }),
    })
    .catch(() => {});
}

// --- History ---

export function fetchHistory(
  name: string,
  opts?: {
    channel?: string;
    session?: string;
    preset?: "summary" | "conversation" | "detailed" | "all";
    limit?: number;
    offset?: number;
  },
): Promise<HistoryMessage[]> {
  const params = new URLSearchParams();
  if (opts?.channel) params.set("channel", opts.channel);
  if (opts?.session) params.set("session", opts.session);
  if (opts?.preset) params.set("preset", opts.preset);
  if (opts?.limit !== undefined) params.set("limit", String(opts.limit));
  if (opts?.offset !== undefined) params.set("offset", String(opts.offset));
  const qs = params.toString();
  return get(`${V1}/minds/${enc(name)}/history${qs ? `?${qs}` : ""}`);
}

export function fetchTurnEvents(
  name: string,
  opts: { turnId: string; detail?: boolean },
): Promise<HistoryMessage[]> {
  const params = new URLSearchParams();
  params.set("turn_id", opts.turnId);
  if (opts.detail) params.set("detail", "1");
  return get(`${V1}/minds/${enc(name)}/history/turn?${params}`);
}

export function fetchHistorySessions(name: string): Promise<HistorySession[]> {
  return get(`${V1}/minds/${enc(name)}/history/sessions`);
}

export function fetchHistoryChannels(name: string): Promise<string[]> {
  return get(`${V1}/minds/${enc(name)}/history/channels`);
}

export function fetchTurns(opts?: {
  mind?: string;
  limit?: number;
  offset?: number;
  turnId?: string;
  turnIds?: string[];
}): Promise<TurnRow[]> {
  const params = new URLSearchParams();
  if (opts?.mind) params.set("mind", opts.mind);
  if (opts?.limit !== undefined) params.set("limit", String(opts.limit));
  if (opts?.offset !== undefined) params.set("offset", String(opts.offset));
  if (opts?.turnId) params.set("turnId", opts.turnId);
  if (opts?.turnIds?.length) params.set("turnIds", opts.turnIds.join(","));
  const qs = params.toString();
  return get(`${V1}/history/turns${qs ? `?${qs}` : ""}`);
}

export function fetchSummaries(opts: {
  mind?: string;
  period: string;
  from?: string;
  to?: string;
  limit?: number;
  icons?: boolean;
}): Promise<SummaryRow[]> {
  const params = new URLSearchParams();
  if (opts.mind) params.set("mind", opts.mind);
  params.set("period", opts.period);
  if (opts.from) params.set("from", opts.from);
  if (opts.to) params.set("to", opts.to);
  if (opts.limit !== undefined) params.set("limit", String(opts.limit));
  if (opts.icons) params.set("include", "icons");
  return get(`${V1}/history/summaries?${params}`);
}

export function fetchSummaryByIds(ids: number[]): Promise<SummaryRow[]> {
  if (ids.length === 0) return Promise.resolve([]);
  return get(`${V1}/history/summaries?ids=${ids.join(",")}`);
}

// --- Feed ---

/** Fetch the home feed: conversation-burst events + lifecycle rows, newest first. */
export function fetchFeed(): Promise<FeedResponse> {
  return get(`${V1}/feed`);
}

/** Fetch the AI daily digest header for the home feed. */
export function fetchFeedDigest(): Promise<FeedDigest> {
  return get(`${V1}/feed/digest`);
}

// --- Variants ---

export function fetchVariants(name: string): Promise<Variant[]> {
  return get(`${V1}/minds/${enc(name)}/variants`);
}

// --- System events ---

export type MindEvent = {
  id: number;
  type: string;
  label: string;
  body: string;
  meta?: Record<string, unknown>;
  delivery: "immediate" | "next-turn";
  reflection: string | null;
  created_at: string;
  delivered_at: string | null;
};

export function fetchMindEvents(name: string, limit?: number): Promise<{ events: MindEvent[] }> {
  return get(
    `${V1}/minds/${enc(name)}/system-events${limit !== undefined ? `?limit=${limit}` : ""}`,
  );
}

export function createVariant(
  name: string,
  body: { name: string; soul?: string },
): Promise<{ ok: boolean; variant: { name: string; branch: string; path: string; port: number } }> {
  return post(`${V1}/minds/${enc(name)}/variants`, body);
}

export function joinVariant(
  name: string,
  variant: string,
  body?: { summary?: string; justification?: string; memory?: string },
): Promise<{ ok: boolean; warning?: string }> {
  return post(`${V1}/minds/${enc(name)}/variants/${enc(variant)}/merge`, body ?? {});
}

export function deleteVariant(name: string, variant: string): Promise<void> {
  return del(`${V1}/minds/${enc(name)}/variants/${enc(variant)}`);
}

// --- Config ---

export function fetchMindConfig(name: string): Promise<MindConfig> {
  return get(`${V1}/minds/${enc(name)}/config`);
}

export function updateMindConfig(
  name: string,
  updates: {
    model?: string;
    thinkingLevel?: string;
    spendCap?: number | null;
    spendCapPeriodMinutes?: number | null;
    compaction?: { maxContextTokens?: number | null } | null;
    unescapeNewlines?: boolean;
  },
): Promise<void> {
  return put(`${V1}/minds/${enc(name)}/config`, updates);
}

// --- Env ---

export function fetchMindEnv(name: string): Promise<MindEnv> {
  return get(`${V1}/minds/${enc(name)}/env`);
}

export function setMindEnvVar(name: string, key: string, value: string): Promise<void> {
  return put(`${V1}/minds/${enc(name)}/env/${enc(key)}`, { value });
}

export function deleteMindEnvVar(name: string, key: string): Promise<void> {
  return del(`${V1}/minds/${enc(name)}/env/${enc(key)}`);
}

export function deleteSharedEnvVar(key: string): Promise<void> {
  return del(`${V1}/env/${enc(key)}`);
}

// --- Channels ---

export function fetchChannels(): Promise<ChannelInfo[]> {
  return get(`${V1}/channels`);
}

export function createVoluteChannel(
  name: string,
): Promise<Conversation & { channel_name: string }> {
  return post(`${V1}/channels`, { name });
}

export function joinVoluteChannel(name: string): Promise<{ conversationId: string }> {
  return post(`${V1}/channels/${enc(name)}/join`);
}

export function leaveVoluteChannel(name: string): Promise<void> {
  return post(`${V1}/channels/${enc(name)}/leave`);
}

export function inviteToChannel(channelName: string, username: string): Promise<void> {
  return post(`${V1}/channels/${enc(channelName)}/invite`, { username });
}

export function fetchChannelMembers(channelName: string): Promise<Participant[]> {
  return get(`${V1}/channels/${enc(channelName)}/members`);
}

export function fetchChannelSettings(name: string): Promise<
  Conversation & {
    channel_name: string;
    participants: Participant[];
    settings: ChannelSettings | null;
  }
> {
  return get(`${V1}/channels/${enc(name)}`);
}

export async function updateChannelSettings(
  name: string,
  settings: {
    description?: string | null;
    rules?: string | null;
    charLimit?: number | null;
    /** Send with rateWindow, or both null to clear — the server rejects a half-set pair. */
    rateLimit?: number | null;
    rateWindow?: number | null;
    private?: boolean;
  },
): Promise<ChannelSettings> {
  const res = await _client.fetch(`${V1}/channels/${enc(name)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(settings),
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: unknown };
    const message =
      typeof data.error === "string"
        ? data.error
        : `Failed to update channel settings (${res.status})`;
    throw new Error(message);
  }
  // Return the server's canonical settings so the UI reflects any normalization.
  const body = (await res.json()) as { settings: ChannelSettings };
  return body.settings;
}

// --- Skills ---

export function fetchSharedSkills(): Promise<SharedSkill[]> {
  return get(`${V1}/skills`);
}

export function fetchMindSkills(mindName: string): Promise<MindSkillInfo[]> {
  return get(`${V1}/minds/${enc(mindName)}/skills`);
}

export function installMindSkill(mindName: string, skillId: string): Promise<void> {
  return post(`${V1}/minds/${enc(mindName)}/skills/install`, { skillId });
}

export function updateMindSkill(mindName: string, skillId: string): Promise<UpdateResult> {
  return post(`${V1}/minds/${enc(mindName)}/skills/update`, { skillId });
}

export function publishMindSkill(mindName: string, skillId: string): Promise<void> {
  return post(`${V1}/minds/${enc(mindName)}/skills/publish`, { skillId });
}

export function uninstallMindSkill(mindName: string, skillId: string): Promise<void> {
  return del(`${V1}/minds/${enc(mindName)}/skills/${enc(skillId)}`);
}

export function removeSharedSkill(id: string): Promise<void> {
  return del(`${V1}/skills/${enc(id)}`);
}

export function fetchDefaultSkills(): Promise<string[]> {
  return get<{ skills: string[] }>(`${V1}/skills/defaults/list`).then((r) => r.skills);
}

export function addDefaultSkill(skill: string): Promise<string[]> {
  return post<{ skills: string[] }>(`${V1}/skills/defaults/list`, { skill }).then((r) => r.skills);
}

export async function removeDefaultSkill(skill: string): Promise<string[]> {
  const res = await _client.fetch(`${V1}/skills/defaults/list/${enc(skill)}`, { method: "DELETE" });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || `Request failed: ${res.status}`);
  }
  const body = (await res.json()) as { skills: string[] };
  return body.skills;
}

export function fetchAutoUpdateSkills(): Promise<boolean> {
  return get<{ enabled: boolean }>(`${V1}/skills/auto-update`).then((r) => r.enabled);
}

export function setAutoUpdateSkills(enabled: boolean): Promise<void> {
  return put(`${V1}/skills/auto-update`, { enabled });
}

// --- Prompts ---

export function fetchPrompts(): Promise<Prompt[]> {
  return get(`${V1}/prompts`);
}

export function updatePrompt(key: string, content: string): Promise<void> {
  return put(`${V1}/prompts/${enc(key)}`, { content });
}

export function resetPrompt(key: string): Promise<void> {
  return del(`${V1}/prompts/${enc(key)}`);
}

// --- System ---

export function restartDaemon(): Promise<void> {
  return post(`${V1}/system/restart`);
}

export async function fetchSystemInfo(): Promise<{
  system: string | null;
  name: string | null;
  spiritName: string | null;
  timezone: string | null;
}> {
  try {
    return await get<{
      system: string | null;
      name: string | null;
      spiritName: string | null;
      timezone: string | null;
    }>(`${V1}/system/info`);
  } catch {
    return { system: null, name: null, spiritName: null, timezone: null };
  }
}

export async function updateSystemName(name: string): Promise<void> {
  await put(`${V1}/system/info`, { name });
}

export type MaxMinds = { maxMinds: number | null; count: number };

export function fetchMaxMinds(): Promise<MaxMinds> {
  return get(`${V1}/system/max-minds`);
}

export async function saveMaxMinds(maxMinds: number | null): Promise<MaxMinds> {
  await put(`${V1}/system/max-minds`, { maxMinds });
  return fetchMaxMinds();
}

// --- Usage & spend ---
// Two different clocks live here and must not be shown as one number:
//   - UsageReport is a wall-clock window (last 24h / 7d / 30d) aggregated from history.
//   - MindBudget is the spend cap's own period, which starts whenever it last reset.

export type UsageWindow = "24h" | "7d" | "30d";

export type MindUsage = {
  mind: string;
  costUsd: number;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  /** 0..1 — cache reads over every token that came in. */
  cacheHitRatio: number;
  /** Turns carrying no price. Where this is > 0, costUsd is a floor, not a total. */
  unpricedTurns: number;
  /** The subset of unpricedTurns from a template that predates cache accounting. */
  preUpgradeTurns: number;
  /** This mind's own spend per bucket, zero-filled, oldest first. */
  series: UsageBucket[];
};

/** A mind's numbers without its identity or its series — the shape of a total. */
export type UsageTotals = Omit<MindUsage, "mind" | "series">;

export type UsageBucket = {
  /** ISO 8601 UTC instant the bucket starts at. */
  start: string;
  costUsd: number;
  turns: number;
  unpricedTurns: number;
};

export type UsageReport = {
  window: UsageWindow;
  since: string;
  until: string;
  bucketMinutes: number;
  total: UsageTotals;
  minds: MindUsage[];
  series: UsageBucket[];
};

/** The install-wide spend bucket, when a system cap is configured. */
export type SystemSpend = {
  spentUsd: number;
  capUsd: number;
  periodStart: number;
  resetAt: number;
  hasUnpricedTurns: boolean;
  percentUsed: number;
};

export type SystemUsageReport = UsageReport & {
  system: SystemSpend | null;
  /** USD each mind's summaries cost in the window — never counted against the mind's own cap. */
  background: Record<string, number>;
};

export function fetchUsage(window: UsageWindow = "24h"): Promise<SystemUsageReport> {
  return get(`${V1}/usage?window=${window}`);
}

export function fetchMindUsage(name: string, window: UsageWindow = "24h"): Promise<UsageReport> {
  return get(`${V1}/minds/${enc(name)}/usage?window=${window}`);
}

/**
 * A mind's cap period. The per-mind fields are absent when the mind has no cap of its
 * own — it can still be `held` by the install-wide cap, which is why the route answers
 * at all in that case.
 */
export type MindBudget = {
  spentUsd?: number;
  capUsd?: number;
  periodMinutes?: number;
  periodStart?: number;
  /** Epoch ms the period resets at — a cap whose end can't be seen is a trapdoor. */
  resetAt?: number;
  hasUnpricedTurns?: boolean;
  percentUsed?: number;
  system: SystemSpend | null;
  held: { count: number; scope: "mind" | "system" | null; releasesAt: number | null };
};

/**
 * A mind's budget, or null when it has no cap and nothing is held — the route 404s in
 * that case, which is an answer ("no cap"), not a failure.
 *
 * The 404 arrives as a thrown Error like every other status (the API client doesn't
 * carry one through), so this can't tell it apart from a real outage and reads both as
 * "no cap". That is safe only because callers pair it with `fetchMindUsage`, which is
 * not swallowed: if the daemon is unreachable, the spend figure surfaces the error
 * rather than the cap silently disappearing on its own.
 */
export async function fetchMindBudget(name: string): Promise<MindBudget | null> {
  try {
    return await get<MindBudget>(`${V1}/minds/${enc(name)}/budget`);
  } catch {
    return null;
  }
}

export type SystemLimits = { systemSpendCapPerDay: number | null };

export function fetchSystemLimits(): Promise<SystemLimits> {
  return get(`${V1}/system/limits`);
}

export async function saveSystemLimits(limits: SystemLimits): Promise<SystemLimits> {
  await put(`${V1}/system/limits`, limits);
  return fetchSystemLimits();
}

export function systemRegister(name: string): Promise<{ system: string }> {
  return post(`${V1}/system/register`, { name });
}

export function systemLogin(key: string): Promise<{ system: string }> {
  return post(`${V1}/system/login`, { key });
}

export function systemLogout(): Promise<void> {
  return post(`${V1}/system/logout`);
}

// --- AI Service ---

export type AiProvider = {
  id: string;
  oauth: boolean;
  oauthName?: string;
  configured: boolean;
  authMethod: "api_key" | "oauth" | "env_var" | "cli" | null;
  oauthHealthy?: boolean;
  oauthError?: string;
  cli?: boolean;
  cliAvailable?: boolean;
};

export type AiModel = {
  id: string;
  /** Provider-qualified id ("provider:model") — the canonical selection/enable key. */
  qualifiedId: string;
  name: string;
  provider: string;
  contextWindow: number;
  maxTokens: number;
  /** Token rates. 0 means unknown (custom models carry no catalog pricing), not free. */
  inputCost: number;
  outputCost: number;
  enabled: boolean;
  custom?: boolean;
};

export function fetchAiProviders(): Promise<AiProvider[]> {
  return get(`${V1}/system/ai/providers`);
}

export function fetchAiModels(): Promise<AiModel[]> {
  return get(`${V1}/system/ai/models`);
}

export function saveProviderConfig(providerId: string, apiKey: string): Promise<void> {
  return put(`${V1}/system/ai/providers/${enc(providerId)}`, { apiKey });
}

export function removeProviderConfig(providerId: string): Promise<void> {
  return del(`${V1}/system/ai/providers/${enc(providerId)}`);
}

export function startAiOAuth(
  provider: string,
  opts?: { mind?: string },
): Promise<{ flowId: string; url?: string; instructions?: string; needsManualCode?: boolean }> {
  return post(`${V1}/system/ai/oauth/start`, {
    provider,
    ...(opts?.mind ? { mind: opts.mind } : {}),
  });
}

export type MindAuthStatus = {
  supported: boolean;
  authenticated: boolean;
  source: "mind" | "system" | "api_key" | "none";
  agyAvailable: boolean;
};

export function fetchMindAuthStatus(name: string): Promise<MindAuthStatus> {
  return get(`${V1}/minds/${enc(name)}/auth`);
}

export function pollAiOAuthStatus(flowId: string): Promise<{
  status: "pending" | "complete" | "error";
  error?: string;
  waitingForCode?: boolean;
  url?: string;
  instructions?: string;
}> {
  return get(`${V1}/system/ai/oauth/status/${enc(flowId)}`);
}

export function submitAiOAuthCode(flowId: string, code: string): Promise<void> {
  return post(`${V1}/system/ai/oauth/code/${enc(flowId)}`, { code });
}

export function saveEnabledModels(models: string[]): Promise<void> {
  return put(`${V1}/system/ai/models`, { models });
}

export function addCustomModel(provider: string, id: string, name?: string): Promise<void> {
  return post(`${V1}/system/ai/models/custom`, { provider, id, ...(name ? { name } : {}) });
}

export function deleteCustomModel(provider: string, id: string): Promise<void> {
  return del(`${V1}/system/ai/models/custom?provider=${enc(provider)}&id=${enc(id)}`);
}

export type AiDefaults = { spiritModel: string | null };

export function fetchAiDefaults(): Promise<AiDefaults> {
  return get(`${V1}/system/ai/defaults`);
}

export function saveAiDefaults(defaults: AiDefaults): Promise<void> {
  return put(`${V1}/system/ai/defaults`, defaults);
}

// --- Mind Defaults ---
// Mirrors MindDefaultsCognition from config/setup.ts
export type MindDefaultsCognition = {
  model?: string;
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
  spendCap?: number;
  spendCapPeriodMinutes?: number;
  compaction?: { maxContextTokens?: number };
};

// UI-relevant subset of ScheduleEntry (omits deprecated channel, fireAt timers)
export type MindDefaultsSchedule = Pick<
  ScheduleEntry,
  "id" | "cron" | "message" | "messages" | "script" | "thread" | "enabled"
> & {
  whileSleeping?: "skip" | "queue" | "trigger-wake";
};

export type MindDefaults = {
  cognition?: MindDefaultsCognition;
  sleep?: SleepConfig;
  schedules?: MindDefaultsSchedule[];
};

export function fetchMindDefaults(): Promise<MindDefaults> {
  return get(`${V1}/system/mind-defaults`);
}

export function saveMindDefaults(defaults: MindDefaults): Promise<void> {
  return put(`${V1}/system/mind-defaults`, defaults);
}

// --- Imagegen ---

export type ImagegenEntitlement =
  | { state: "entitled"; checkedAt: number }
  | { state: "not_entitled"; reason: string; checkedAt: number };

export type ImagegenProvider = {
  id: string;
  configured: boolean;
  authMethod: "api_key" | "oauth" | "env_var" | null;
  entitlement?: ImagegenEntitlement;
};

export type ImagegenModelSearchResult = {
  id: string;
  name: string;
  description?: string;
  owner: string;
};

export function fetchImagegenProviders(): Promise<ImagegenProvider[]> {
  return get(`${V1}/system/imagegen/providers`);
}

export function saveImagegenProviderConfig(id: string, apiKey: string): Promise<void> {
  return put(`${V1}/system/imagegen/providers/${enc(id)}`, { apiKey });
}

export function removeImagegenProviderConfig(id: string): Promise<void> {
  return del(`${V1}/system/imagegen/providers/${enc(id)}`);
}

export function probeImagegenEntitlement(id: string): Promise<ImagegenEntitlement> {
  return post(`${V1}/system/imagegen/providers/${enc(id)}/probe`, {});
}

export function fetchImagegenModels(): Promise<{ models: string[]; defaultModel: string | null }> {
  return get(`${V1}/system/imagegen/models`);
}

export function saveEnabledImagegenModels(
  models: string[],
  defaultModel?: string | null,
): Promise<void> {
  return put(`${V1}/system/imagegen/models`, { models, defaultModel });
}

export function searchImagegenModels(
  query: string,
  provider?: string,
): Promise<ImagegenModelSearchResult[]> {
  const params = new URLSearchParams({ q: query });
  if (provider) params.set("provider", provider);
  return get(`${V1}/system/imagegen/models/search?${params}`);
}

// --- Backup ---

export type BackupKeep = { daily?: number; weekly?: number; monthly?: number };

/** Server-redacted view: secrets appear only as hasPassword / env key names. */
export type RedactedBackupConfig = {
  repository?: string;
  schedule?: string;
  enabled?: boolean;
  keep?: BackupKeep;
  includeSessions?: boolean;
  hasPassword: boolean;
  envKeys: string[];
};

export type BackupState = {
  /** Last successful run */
  lastRun?: string;
  lastSnapshotId?: string;
  lastDurationMs?: number;
  /** Last failed attempt */
  lastAttempt?: string;
  lastError?: string;
  /** Snapshot succeeded but retention pruning failed */
  pruneError?: string;
};

export type BackupStatus = {
  resticInstalled: boolean;
  resticVersion: string | null;
  installHint: string | null;
  config: RedactedBackupConfig;
  state: BackupState;
};

export type BackupConfigUpdate = {
  repository?: string;
  schedule?: string;
  enabled?: boolean;
  keep?: BackupKeep;
  includeSessions?: boolean;
  password?: string;
  env?: Record<string, string>;
};

export type BackupRunSummary = {
  snapshotId: string;
  filesNew: number;
  filesChanged: number;
  dataAdded: number;
  totalFilesProcessed: number;
  durationMs: number;
};

export type BackupSnapshot = {
  id: string;
  short_id: string;
  time: string;
  hostname: string;
  paths: string[];
};

export function fetchBackupStatus(): Promise<BackupStatus> {
  return get("/api/v1/backup/status");
}

export function saveBackupConfig(config: BackupConfigUpdate): Promise<void> {
  return put("/api/v1/backup/config", config);
}

export function initBackupRepo(): Promise<{ ok: true; password: string | null }> {
  return post("/api/v1/backup/init");
}

export function runBackupNow(): Promise<BackupRunSummary> {
  return post("/api/v1/backup/run");
}

export function listBackupSnapshots(): Promise<BackupSnapshot[]> {
  return get("/api/v1/backup/snapshots");
}

// --- Auth ---

export function fetchAvailableUsers(type?: string): Promise<AvailableUser[]> {
  const qs = type ? `?type=${enc(type)}` : "";
  return get(`/api/v1/auth/users${qs}`);
}

// --- Upload ---

export async function uploadSkillZip(file: File): Promise<SharedSkill> {
  const form = new FormData();
  form.append("file", file);
  const res = await _client.fetch(`${V1}/skills/upload`, { method: "POST", body: form });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || "Failed to upload skill");
  }
  return res.json();
}

// --- Clock ---

export interface ClockStatus {
  sleep: {
    sleeping: boolean;
    sleepingSince: string | null;
    scheduledWakeAt: string | null;
    wokenByTrigger: boolean;
    voluntaryWakeAt: string | null;
    queuedMessageCount: number;
  } | null;
  sleepConfig: {
    enabled?: boolean;
    schedule?: { sleep: string; wake: string };
  } | null;
  schedules: {
    id: string;
    cron?: string;
    fireAt?: string;
    message?: string;
    script?: string;
    enabled: boolean;
    whileSleeping?: string;
    channel?: string;
  }[];
  upcoming: {
    id: string;
    at: string;
    type: "cron" | "timer";
    willSkip?: boolean;
    willQueue?: boolean;
  }[];
  previous: { id: string; at: string }[];
  /** Daemon host IANA timezone — cron wall times are interpreted in it. */
  timezone: string | null;
}

export function fetchClockStatus(name: string): Promise<ClockStatus> {
  return get(`${V1}/minds/${enc(name)}/clock/status`);
}

// --- Sleep & Schedules ---

export type SleepConfig = {
  enabled?: boolean;
  schedule?: { sleep: string; wake: string };
  wakeTriggers?: {
    mentions?: boolean;
    dms?: boolean;
    channels?: string[];
    senders?: string[];
  };
};

/**
 * Effective defaults for wake triggers when unset. Mirrors the daemon's
 * WAKE_TRIGGER_DEFAULTS (mind/volute-config.ts) so the settings UI reflects
 * actual runtime behavior — mentions and DMs wake a sleeping mind by default.
 */
export const WAKE_TRIGGER_DEFAULTS: { mentions: boolean; dms: boolean } = {
  mentions: true,
  dms: true,
};

export type ScheduleEntry = {
  id: string;
  cron?: string;
  fireAt?: string;
  message?: string;
  messages?: string[];
  script?: string;
  enabled: boolean;
  whileSleeping?: string;
  thread?: string;
};

export function fetchSleepConfig(name: string): Promise<SleepConfig> {
  return get(`${V1}/minds/${enc(name)}/sleep/config`);
}

export function updateSleepConfig(name: string, config: Partial<SleepConfig>): Promise<void> {
  return put(`${V1}/minds/${enc(name)}/sleep/config`, config);
}

export function fetchSchedules(name: string): Promise<ScheduleEntry[]> {
  return get(`${V1}/minds/${enc(name)}/schedules`);
}

export function addSchedule(name: string, schedule: Partial<ScheduleEntry>): Promise<void> {
  return post(`${V1}/minds/${enc(name)}/schedules`, schedule);
}

export function updateSchedule(
  name: string,
  id: string,
  updates: Partial<ScheduleEntry>,
): Promise<void> {
  return put(`${V1}/minds/${enc(name)}/schedules/${enc(id)}`, updates);
}

export function deleteSchedule(name: string, id: string): Promise<void> {
  return del(`${V1}/minds/${enc(name)}/schedules/${enc(id)}`);
}

// --- Pending incoming files ---
// Guarded by requireSelf. Read-only by design: accepting or rejecting a file
// is the mind's decision,
// made via its own tools (volute chat accept/reject) — the web UI only
// provides visibility into the queue.

export type PendingFile = {
  id: string;
  sender: string;
  filename: string;
  originalPath: string;
  size: number;
  createdAt: string;
};

export function fetchPendingFiles(mind: string): Promise<PendingFile[]> {
  return get(`/api/v1/minds/${enc(mind)}/files/pending`);
}

// --- Profile ---

export async function updateMindProfile(
  name: string,
  updates: { displayName?: string; description?: string },
): Promise<void> {
  const res = await _client.fetch(`${V1}/minds/${enc(name)}/profile`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(updates),
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || "Failed to update profile");
  }
}

export async function uploadMindAvatar(name: string, file: File): Promise<void> {
  const form = new FormData();
  form.append("file", file);
  const res = await _client.fetch(`${V1}/minds/${enc(name)}/avatar`, {
    method: "POST",
    body: form,
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || "Failed to upload avatar");
  }
}

// --- Extensions management ---

export function fetchAllExtensions(): Promise<ExtensionManagementInfo[]> {
  return get("/api/v1/extensions/all");
}

export async function setExtensionEnabled(id: string, enabled: boolean): Promise<void> {
  await put(`/api/v1/extensions/${enc(id)}/enabled`, { enabled });
}

export async function installExtension(pkg: string): Promise<void> {
  await post("/api/v1/extensions/install", { package: pkg });
}

export async function uninstallExtension(pkg: string): Promise<void> {
  await del(`/api/v1/extensions/uninstall/${enc(pkg)}`);
}

// --- Helpers ---

function enc(s: string): string {
  return encodeURIComponent(s);
}
