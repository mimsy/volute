import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import {
  getAiConfig,
  needsReauth,
  REJECTED_ACCESS_COOLDOWN_MS,
  removeAiConfig,
  reportRejectedAccess,
  resolveOAuthCredentials,
  saveProviderConfig,
  setProviderRefreshHook,
} from "../packages/daemon/src/lib/ai-service.js";
import { createUser } from "../packages/daemon/src/lib/auth.js";
import { noteTurnAuthFailure } from "../packages/daemon/src/lib/daemon/credential-sync.js";
import { getDb } from "../packages/daemon/src/lib/db.js";
import { addMind, removeMind } from "../packages/daemon/src/lib/mind/registry.js";
import { users } from "../packages/daemon/src/lib/schema.js";
import { refreshApiKeyCache } from "../packages/daemon/src/web/api/system.js";
import { createSession, deleteSession } from "../packages/daemon/src/web/middleware/auth.js";

// A provider can end a sign-in while the token's own expiry is still days ahead. The
// daemon went by that expiry alone, so it called the provider healthy, never refreshed,
// and offered no way to sign in again while every codex turn failed.

const PROVIDER = "openai-codex";
const FAR = Date.now() + 5 * 24 * 60 * 60_000;
const REVOKED = JSON.stringify({ error: { code: "refresh_token_invalidated" } });
const UNAUTHORIZED = "unexpected status 401 Unauthorized: Your authentication token has expired.";

const realFetch = globalThis.fetch;
const realNow = Date.now;
let fetchCalls = 0;
let clock = realNow();

function token(id: string): string {
  const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${part({ alg: "none" })}.${part({
    id,
    "https://api.openai.com/auth": { chatgpt_account_id: "acct" },
  })}.sig`;
}

function mockFetch(respond: () => Response): void {
  fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls++;
    return respond();
  }) as typeof fetch;
}

const renewed = (id: string) => () =>
  new Response(
    JSON.stringify({ access_token: token(id), refresh_token: `r-${id}`, expires_in: 864000 }),
    { status: 200 },
  );

function signIn(id: string): void {
  saveProviderConfig(PROVIDER, {
    oauth: { access: token(id), refresh: `r-${id}`, expires: FAR, accountId: "acct" },
  });
}

const storedAccess = () => getAiConfig()?.providers[PROVIDER]?.oauth?.access;

beforeEach(() => {
  // Past the last test's cooldown.
  clock += REJECTED_ACCESS_COOLDOWN_MS + 1000;
  Date.now = () => clock;
});

afterEach(() => {
  Date.now = realNow;
  globalThis.fetch = realFetch;
  setProviderRefreshHook(undefined);
  removeAiConfig();
});

describe("reportRejectedAccess", () => {
  it("refreshes a token whose expiry is still ahead, and tells running minds", async () => {
    mockFetch(renewed("a2"));
    signIn("a1");
    const synced: string[] = [];
    setProviderRefreshHook((p) => synced.push(p));

    await resolveOAuthCredentials(PROVIDER);
    assert.equal(fetchCalls, 0, "a token nobody refused is left alone");

    await reportRejectedAccess(PROVIDER);
    assert.equal(fetchCalls, 1);
    assert.equal(storedAccess(), token("a2"));
    assert.deepEqual(synced, [PROVIDER]);

    await resolveOAuthCredentials(PROVIDER);
    assert.equal(fetchCalls, 1, "the new token is trusted");
  });

  it("doesn't rotate the grant on every turn when a new token is refused too", async () => {
    mockFetch(renewed("b2"));
    signIn("b1");
    await reportRejectedAccess(PROVIDER);
    mockFetch(renewed("b3"));
    await reportRejectedAccess(PROVIDER);
    assert.equal(fetchCalls, 0);
    clock += REJECTED_ACCESS_COOLDOWN_MS;
    await reportRejectedAccess(PROVIDER);
    assert.equal(fetchCalls, 1);
  });

  it("keeps trying after a refresh that failed for a passing reason", async () => {
    mockFetch(() => new Response("unavailable", { status: 503 }));
    signIn("c1");
    await reportRejectedAccess(PROVIDER);
    assert.equal(needsReauth(PROVIDER), false);
    mockFetch(renewed("c2"));
    await resolveOAuthCredentials(PROVIDER);
    assert.equal(storedAccess(), token("c2"));
  });
});

describe("noteTurnAuthFailure", () => {
  before(async () => {
    await addMind("rejected-codex", 4990, undefined, "codex");
    await addMind("rejected-claude", 4991, undefined, "claude");
  });

  after(async () => {
    await removeMind("rejected-codex");
    await removeMind("rejected-claude");
  });

  it("acts on a codex mind's 401, and not on a 403 or another template's", async () => {
    mockFetch(renewed("d2"));
    signIn("d1");
    await noteTurnAuthFailure("rejected-claude", UNAUTHORIZED);
    await noteTurnAuthFailure("rejected-codex", "unexpected status 403 Forbidden");
    assert.equal(fetchCalls, 0);
    await noteTurnAuthFailure("rejected-codex", UNAUTHORIZED);
    assert.equal(fetchCalls, 1);
    assert.equal(storedAccess(), token("d2"));
  });
});

describe("provider health after a refused token", () => {
  const USERNAME = "rejected-credentials-admin";
  let cookie: string;

  async function cleanupUser() {
    const db = await getDb();
    await db.delete(users).where(eq(users.username, USERNAME));
  }

  before(async () => {
    await cleanupUser();
    cookie = await createSession((await createUser(USERNAME, "pass")).id);
  });

  after(async () => {
    if (cookie) await deleteSession(cookie);
    await cleanupUser();
  });

  async function health() {
    const { default: app } = await import("../packages/daemon/src/web/app.js");
    const res = await app.request("/api/v1/system/ai/providers", {
      headers: { Cookie: `volute_session=${cookie}` },
    });
    assert.equal(res.status, 200);
    const providers = (await res.json()) as {
      id: string;
      oauthHealthy?: boolean;
      oauthError?: string;
    }[];
    return providers.find((p) => p.id === PROVIDER);
  }

  it("turns unhealthy when the sign-in is over, and healthy on a new one", async () => {
    signIn("e1");
    await refreshApiKeyCache();
    assert.equal((await health())?.oauthHealthy, true, "nothing has refused it yet");

    mockFetch(() => new Response(REVOKED, { status: 401 }));
    await reportRejectedAccess(PROVIDER);
    await refreshApiKeyCache();
    const after = await health();
    assert.equal(after?.oauthHealthy, false);
    assert.match(after?.oauthError ?? "", /sign in to openai-codex again/);
    assert.equal(needsReauth(PROVIDER), true);
    assert.equal(fetchCalls, 1, "a revoked grant isn't tried every minute");

    signIn("e2");
    // The sign-in route drops the cached key and health; stored directly, they expire.
    clock += 5 * 60_000;
    await refreshApiKeyCache();
    assert.equal((await health())?.oauthHealthy, true);
  });
});
