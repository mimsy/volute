<script lang="ts">
import type { MindConfig } from "@volute/api";
import { ErrorMessage, Input, Modal, Select, SettingRow, Toggle } from "@volute/ui";
import { onMount } from "svelte";
import {
  type AiModel,
  fetchAiModels,
  fetchMindAuthStatus,
  fetchMindConfig,
  type MindAuthStatus,
  pollAiOAuthStatus,
  startAiOAuth,
  submitAiOAuthCode,
  updateMindConfig,
} from "../../lib/client";
import { parsePositiveInt } from "../../lib/spend-format";
import SpendCapInput from "../SpendCapInput.svelte";

let {
  name,
  template,
  hideBudget = false,
}: { name: string; template?: string; hideBudget?: boolean } = $props();

let config: MindConfig | null = $state(null);
let models: AiModel[] = $state([]);
let editModel = $state("");
let thinkingIndex = $state(0);
let editBudget: number | null = $state(null);
let editPeriod: number | null = $state(null);
// A number input's bind:value is a number once typed, so this is read through
// parsePositiveInt rather than as a string.
let editCompaction: string | number = $state("");
let unescapeNewlines = $state(false);
let error = $state("");
let saving: string | null = $state(null);

// Antigravity per-mind auth state
let authStatus: MindAuthStatus | null = $state(null);
let showAuthModal = $state(false);
let authFlowId = $state("");
let authUrl = $state("");
let authPolling = $state(false);
let authStarting = $state(false);
let authCodeInput = $state("");
let authCodeSubmitting = $state(false);
let authError = $state("");

function resetAuthModal() {
  showAuthModal = false;
  authFlowId = "";
  authUrl = "";
  authPolling = false;
  authStarting = false;
  authCodeInput = "";
  authCodeSubmitting = false;
  authError = "";
}

async function startMindAuth() {
  resetAuthModal();
  showAuthModal = true;
  authStarting = true;
  try {
    const result = await startAiOAuth("antigravity", { mind: name });
    authFlowId = result.flowId;
    authPolling = true;
    if (result.url) {
      authUrl = result.url;
      window.open(result.url, "_blank");
    }
    pollMindAuth();
  } catch (err) {
    authError = err instanceof Error ? err.message : "Authentication failed";
  }
  authStarting = false;
}

async function pollMindAuth() {
  let errors = 0;
  while (authPolling) {
    await new Promise((r) => setTimeout(r, 2500));
    if (!authPolling) return;
    try {
      const status = await pollAiOAuthStatus(authFlowId);
      errors = 0;
      if (status.url && !authUrl) {
        authUrl = status.url;
      }
      if (status.status === "complete") {
        resetAuthModal();
        authStatus = await fetchMindAuthStatus(name).catch(() => authStatus);
        return;
      }
      if (status.status === "error") {
        authPolling = false;
        authCodeSubmitting = false;
        authError = status.error ?? "Authentication failed";
        return;
      }
    } catch {
      errors++;
      if (errors >= 5) {
        authPolling = false;
        authCodeSubmitting = false;
        authError = "Lost connection while waiting for authentication";
        return;
      }
    }
  }
}

async function submitMindAuthCode() {
  if (!authCodeInput.trim() || !authFlowId) return;
  authError = "";
  authCodeSubmitting = true;
  try {
    await submitAiOAuthCode(authFlowId, authCodeInput.trim());
    authCodeInput = "";
  } catch (err) {
    authError = err instanceof Error ? err.message : "Failed to submit code";
    authCodeSubmitting = false;
  }
}

function handleMindAuthCodeInput() {
  const val = authCodeInput.trim();
  if (val && /^https?:\/\//.test(val)) {
    submitMindAuthCode();
  }
}

function authStatusLabel(status: MindAuthStatus): string {
  if (status.source === "mind") return "Signed in (mind)";
  if (status.source === "system") return "Signed in (system)";
  if (status.source === "api_key") return "API key";
  return "Not signed in";
}

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;

// Map template → compatible providers
const TEMPLATE_PROVIDERS: Record<string, string[]> = {
  claude: ["anthropic"],
  codex: ["openai-codex"],
  antigravity: ["antigravity"],
  pi: [], // pi supports all pi-ai providers — empty means no filter
};

let compatibleProviders = $derived(template ? (TEMPLATE_PROVIDERS[template] ?? []) : []);

let enabledModels = $derived(
  models
    .filter((m) => m.enabled)
    .filter((m) =>
      template === "pi"
        ? m.provider !== "antigravity"
        : compatibleProviders.length === 0 || compatibleProviders.includes(m.provider),
    ),
);

/** Find the matching model ID from the enabled list, handling partial matches */
function resolveModelId(raw: string): string {
  if (!raw) return "";
  if (enabledModels.some((m) => m.id === raw)) return raw;
  const match = enabledModels.find((m) => m.id.startsWith(raw) || raw.startsWith(m.id));
  return match?.id ?? raw;
}

// Once models load, resolve editModel to match an enabled model's exact ID
$effect(() => {
  if (enabledModels.length > 0 && editModel) {
    const resolved = resolveModelId(editModel);
    if (resolved !== editModel) {
      editModel = resolved;
    }
  }
});

let isOtherModel = $derived(editModel !== "" && !enabledModels.some((m) => m.id === editModel));
let thinkingLabel = $derived(THINKING_LEVELS[thinkingIndex]);

function loadEditFields(c: MindConfig) {
  editModel = c.config.model ?? "";
  const level = c.config.thinkingLevel ?? "off";
  thinkingIndex = Math.max(0, THINKING_LEVELS.indexOf(level as (typeof THINKING_LEVELS)[number]));
  editBudget = c.config.spendCap ?? null;
  editPeriod = c.config.spendCapPeriodMinutes ?? null;
  editCompaction =
    c.config.compaction?.maxContextTokens != null
      ? String(c.config.compaction.maxContextTokens)
      : "";
  unescapeNewlines = c.config.unescapeNewlines ?? false;
}

async function saveField(field: string, fn: () => Promise<void>) {
  saving = field;
  error = "";
  try {
    await fn();
    const c = await fetchMindConfig(name);
    config = c;
    loadEditFields(c);
  } catch (e) {
    error = e instanceof Error ? e.message : "Save failed";
  }
  saving = null;
}

function saveModel(value: string) {
  editModel = value;
  if (!value) return;
  saveField("model", () => updateMindConfig(name, { model: value }));
}

function saveThinking() {
  saveField("thinking", () =>
    updateMindConfig(name, { thinkingLevel: THINKING_LEVELS[thinkingIndex] }),
  );
}

function saveBudget(spendCap: number | null, spendCapPeriodMinutes: number | null) {
  saveField("budget", () => updateMindConfig(name, { spendCap, spendCapPeriodMinutes }));
}

function saveCompaction() {
  saveField("compaction", () =>
    updateMindConfig(name, {
      compaction: { maxContextTokens: parsePositiveInt(editCompaction) },
    }),
  );
}

function toggleUnescapeNewlines() {
  unescapeNewlines = !unescapeNewlines;
  saveField("unescapeNewlines", () => updateMindConfig(name, { unescapeNewlines }));
}

function handleModelSelect(e: Event) {
  const value = (e.target as HTMLSelectElement).value;
  if (value === "__other__") {
    editModel = "";
  } else {
    saveModel(value);
  }
}

function handleSliderChange(e: Event) {
  thinkingIndex = parseInt((e.target as HTMLInputElement).value, 10);
  saveThinking();
}

onMount(async () => {
  try {
    const [c, m, a] = await Promise.all([
      fetchMindConfig(name),
      fetchAiModels(),
      template === "antigravity"
        ? fetchMindAuthStatus(name).catch(() => null)
        : Promise.resolve(null),
    ]);
    config = c;
    models = m;
    authStatus = a;
    loadEditFields(c);
  } catch (e) {
    error = e instanceof Error ? e.message : "Failed to load config";
  }
});
</script>

{#if config}
  {#if template}
    <SettingRow label="Template">
      <span class="template-badge">{template}</span>
    </SettingRow>
  {/if}

  {#if template === "antigravity" && authStatus?.supported}
    <SettingRow label="Auth">
      <div class="auth-row">
        <span class="auth-status" class:unauthed={!authStatus.authenticated}>
          {authStatusLabel(authStatus)}
        </span>
        <button
          type="button"
          class="auth-btn"
          onclick={startMindAuth}
          disabled={!authStatus.agyAvailable}
          title={authStatus.agyAvailable ? undefined : "Install the agy CLI on the host first"}
        >
          {authStatus.authenticated ? "Re-authenticate" : "Sign in"}
        </button>
      </div>
    </SettingRow>
  {/if}

  <SettingRow label="Model">
    {#if isOtherModel}
      <Input
        type="text"
        bind:value={editModel}
        onblur={() => saveModel(editModel)}
        placeholder="Model ID"
      />
      <button
        class="setting-hint-btn"
        onclick={() => {
          editModel = enabledModels[0]?.id ?? "";
          if (editModel) saveModel(editModel);
        }}>back</button
      >
    {:else}
      <Select value={editModel} onchange={handleModelSelect}>
        <option value="">--</option>
        {#each enabledModels as model (model.id)}
          <option value={model.id}>{model.name}</option>
        {/each}
        <option value="__other__">other...</option>
      </Select>
    {/if}
  </SettingRow>

  <SettingRow label="Thinking">
    <div class="slider-control">
      <input
        type="range"
        class="thinking-slider"
        min="0"
        max="5"
        step="1"
        value={thinkingIndex}
        onchange={handleSliderChange}
      />
      <span class="slider-label" class:off={thinkingIndex === 0}>{thinkingLabel}</span>
    </div>
  </SettingRow>

  {#if !hideBudget}
    <SettingRow label="Spend cap">
      <SpendCapInput amount={editBudget} periodMinutes={editPeriod} onsave={saveBudget} />
    </SettingRow>
    <div class="cap-hint">
      Deliveries are held once the cap is reached, and released when the period resets.
      Turns that can't be priced count nothing against it.
    </div>

    <SettingRow label="Context">
      <Input
        type="number"
        width="80px"
        bind:value={editCompaction}
        onblur={saveCompaction}
        placeholder="150000"
      />
      <span class="setting-hint">tokens</span>
    </SettingRow>
  {/if}

  <SettingRow label="Fix newlines">
    <Toggle checked={unescapeNewlines} onchange={toggleUnescapeNewlines} label="Unescape \\n in messages" />
  </SettingRow>

  <ErrorMessage message={error} />
{/if}

{#if showAuthModal}
  <Modal onClose={resetAuthModal} size="420px" title="Sign in with Antigravity — {name}">
    <div class="auth-modal-body">
      {#if authCodeSubmitting}
        <span class="auth-dim">Verifying...</span>
      {:else if authUrl}
        <div class="oauth-steps">
          <div class="oauth-step"><span class="step-num">1</span> Authorize in the opened window</div>
          <a href={authUrl} target="_blank" rel="noopener" class="oauth-link">{authUrl}</a>
          <div class="oauth-step"><span class="step-num">2</span> Copy the code or redirect URL and paste below</div>
        </div>
        <form class="auth-code-form" onsubmit={(e) => { e.preventDefault(); submitMindAuthCode(); }}>
          <input
            type="text"
            bind:value={authCodeInput}
            oninput={handleMindAuthCodeInput}
            placeholder="Paste the code or redirect URL here"
            class="auth-text-input"
          />
          <button type="submit" class="auth-submit-btn" disabled={!authCodeInput.trim()}>Submit</button>
        </form>
      {:else if authStarting || authPolling}
        <span class="auth-dim">Starting Antigravity sign-in...</span>
      {/if}
      {#if authError}
        <ErrorMessage message={authError} />
      {/if}
    </div>
  </Modal>
{/if}

<style>
  .cap-hint {
    font-size: 11px;
    color: var(--text-2);
    line-height: 1.5;
    padding: 2px 0 6px 100px;
  }

  .setting-hint {
    font-size: 13px;
    color: var(--text-2);
    white-space: nowrap;
  }

  .setting-hint-btn {
    font-size: 13px;
    color: var(--text-2);
    background: none;
    border: none;
    cursor: pointer;
    padding: 4px 8px;
    text-decoration: underline;
  }

  .template-badge {
    font-size: 13px;
    color: var(--text-1);
    background: var(--bg-3);
    padding: 2px 8px;
    border-radius: var(--radius);
  }

  .auth-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .auth-status {
    font-size: 12px;
    color: var(--text-1);
    background: var(--bg-3);
    padding: 2px 8px;
    border-radius: var(--radius);
  }

  .auth-status.unauthed {
    color: var(--red);
  }

  .auth-btn {
    font-family: inherit;
    font-size: 12px;
    padding: 3px 10px;
    background: var(--accent-dim);
    color: var(--accent);
    border: 1px solid var(--accent-border);
    border-radius: var(--radius);
    cursor: pointer;
  }

  .auth-btn:hover:not(:disabled) { border-color: var(--accent); }
  .auth-btn:disabled { opacity: 0.4; cursor: not-allowed; }

  .auth-modal-body {
    padding: 16px 20px 20px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .auth-dim {
    font-size: 12px;
    color: var(--text-2);
  }

  .oauth-steps {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .oauth-step {
    font-size: 13px;
    color: var(--text-1);
    display: flex;
    align-items: baseline;
    gap: 8px;
  }

  .step-num {
    font-size: 11px;
    font-weight: 600;
    width: 18px;
    height: 18px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    background: var(--bg-3);
    color: var(--text-2);
    flex-shrink: 0;
  }

  .oauth-link {
    color: var(--accent);
    font-size: 13px;
    word-break: break-all;
  }

  .auth-code-form {
    display: flex;
    gap: 6px;
  }

  .auth-text-input {
    flex: 1;
    padding: 8px 10px;
    background: var(--bg-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    color: var(--text-0);
    font-size: 13px;
    font-family: inherit;
    outline: none;
    box-sizing: border-box;
  }

  .auth-text-input:focus { border-color: var(--border-bright); }

  .auth-submit-btn {
    padding: 8px 16px;
    background: var(--accent-dim);
    color: var(--accent);
    border: 1px solid var(--accent-border);
    border-radius: var(--radius);
    font-size: 13px;
    font-family: inherit;
    cursor: pointer;
    white-space: nowrap;
  }

  .auth-submit-btn:disabled { opacity: 0.4; cursor: default; }

  /* Thinking slider */
  .slider-control {
    flex: 1;
    display: flex;
    align-items: center;
    gap: 10px;
  }

  .thinking-slider {
    flex: 1;
    height: 4px;
    -webkit-appearance: none;
    appearance: none;
    background: var(--border);
    border-radius: 2px;
    outline: none;
    cursor: pointer;
  }

  .thinking-slider::-webkit-slider-thumb {
    -webkit-appearance: none;
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: var(--accent);
    border: none;
    cursor: pointer;
  }

  .thinking-slider::-moz-range-thumb {
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: var(--accent);
    border: none;
    cursor: pointer;
  }

  .slider-label {
    font-size: 13px;
    color: var(--text-1);
    min-width: 50px;
    text-align: right;
  }

  .slider-label.off {
    color: var(--text-2);
  }
</style>
