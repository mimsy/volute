import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import {
  DEAD_GRANT_RECHECK_MS,
  isInvalidGrant,
  needsReauth,
  OAuthRefreshError,
  removeAiConfig,
  resolveApiKey,
  resolveOAuthCredentials,
  saveProviderConfig,
} from "../packages/daemon/src/lib/ai-service.js";
import { createUser } from "../packages/daemon/src/lib/auth.js";
import { getDb } from "../packages/daemon/src/lib/db.js";
import { users } from "../packages/daemon/src/lib/schema.js";
import { refreshApiKeyCache } from "../packages/daemon/src/web/api/system.js";
import { createSession, deleteSession } from "../packages/daemon/src/web/middleware/auth.js";

// What Anthropic's token endpoint answered on bardo for 42 hours (#725).
const DEAD_GRANT_BODY = JSON.stringify({
  error: "invalid_grant",
  error_description: "Refresh token expired",
});

const realFetch = globalThis.fetch;
let fetchCalls = 0;

/** Route every fetch to `respond`, counting the calls. */
function mockFetch(respond: () => Response | Promise<Response>): void {
  fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls++;
    return respond();
  }) as typeof fetch;
}

function storeExpired(refresh: string): void {
  saveProviderConfig("anthropic", { oauth: { access: "stale", refresh, expires: 0 } });
}

afterEach(() => {
  globalThis.fetch = realFetch;
  removeAiConfig();
});

describe("isInvalidGrant", () => {
  it("finds invalid_grant in the message or anywhere down the cause chain", () => {
    assert.equal(isInvalidGrant(new Error(`HTTP 400; body=${DEAD_GRANT_BODY}`)), true);
    assert.equal(
      isInvalidGrant(new Error("wrapped", { cause: new Error("error: invalid_grant") })),
      true,
    );
    assert.equal(isInvalidGrant(new Error('(401): {"code":"refresh_token_invalidated"}')), true);
    assert.equal(isInvalidGrant(new TypeError("fetch failed")), false);
    assert.equal(isInvalidGrant(new Error("HTTP 503; body=upstream unavailable")), false);
  });
});

describe("resolveOAuthCredentials with a rejected refresh token", () => {
  it("throws a re-auth error that says the host must sign in again, not 'try again'", async () => {
    mockFetch(() => new Response(DEAD_GRANT_BODY, { status: 400 }));
    storeExpired("dead-1");
    await assert.rejects(resolveOAuthCredentials("anthropic"), (err: unknown) => {
      assert.ok(err instanceof OAuthRefreshError);
      assert.equal(err.reauthRequired, true);
      assert.match(err.message, /sign in to anthropic again/);
      assert.match(err.message, /Settings → Providers/);
      assert.doesNotMatch(err.message, /try again shortly/);
      return true;
    });
    assert.equal(needsReauth("anthropic"), true);
  });

  it("does not hit the token endpoint again with a token it already rejected", async () => {
    mockFetch(() => new Response(DEAD_GRANT_BODY, { status: 400 }));
    storeExpired("dead-2");
    for (let i = 0; i < 5; i++) {
      await assert.rejects(
        resolveOAuthCredentials("anthropic"),
        (err: unknown) => err instanceof OAuthRefreshError && err.reauthRequired,
      );
    }
    assert.equal(fetchCalls, 1, "a dead refresh token is tried once, not every minute");
    // resolveApiKey (the summarizer/spawn path) rides the same short-circuit.
    assert.equal(await resolveApiKey("anthropic"), undefined);
    assert.equal(fetchCalls, 1);
  });

  it("tries again — and recovers — once the host signs in with a new token", async () => {
    mockFetch(() => new Response(DEAD_GRANT_BODY, { status: 400 }));
    storeExpired("dead-3");
    await assert.rejects(resolveOAuthCredentials("anthropic"));
    assert.equal(needsReauth("anthropic"), true);

    // The host signs in again: a new refresh token lands in config.
    storeExpired("fresh-3");
    assert.equal(needsReauth("anthropic"), false, "a new stored token is not presumed dead");
    mockFetch(
      () =>
        new Response(
          JSON.stringify({ access_token: "new-access", refresh_token: "r2", expires_in: 3600 }),
          { status: 200 },
        ),
    );
    const creds = await resolveOAuthCredentials("anthropic");
    assert.equal(creds?.access, "new-access");
    assert.equal(fetchCalls, 1);
  });

  it("tries a rejected token once more after the re-check window, so a one-off can't stick", async () => {
    mockFetch(() => new Response(DEAD_GRANT_BODY, { status: 400 }));
    storeExpired("dead-7");
    await assert.rejects(resolveOAuthCredentials("anthropic"));
    await assert.rejects(resolveOAuthCredentials("anthropic"));
    assert.equal(fetchCalls, 1);

    const realNow = Date.now;
    const later = realNow() + DEAD_GRANT_RECHECK_MS + 1000;
    Date.now = () => later;
    try {
      mockFetch(
        () =>
          new Response(
            JSON.stringify({ access_token: "back", refresh_token: "r7", expires_in: 3600 }),
            { status: 200 },
          ),
      );
      const creds = await resolveOAuthCredentials("anthropic");
      assert.equal(creds?.access, "back");
      assert.equal(fetchCalls, 1);
      assert.equal(needsReauth("anthropic"), false);
    } finally {
      Date.now = realNow;
    }
  });

  it("concurrent callers share one refresh, so a rotating token never races itself", async () => {
    // A second refresh of the same token would be answered invalid_grant by a server
    // that rotates refresh tokens — and read as a revoked sign-in.
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    mockFetch(async () => {
      if (fetchCalls > 1) return new Response(DEAD_GRANT_BODY, { status: 400 });
      await gate;
      return new Response(
        JSON.stringify({ access_token: "rotated", refresh_token: "r8", expires_in: 3600 }),
        { status: 200 },
      );
    });
    storeExpired("live-8");
    const both = Promise.all([
      resolveOAuthCredentials("anthropic"),
      resolveOAuthCredentials("anthropic"),
    ]);
    release();
    const [a, b] = await both;
    assert.equal(a?.access, "rotated");
    assert.equal(b?.access, "rotated");
    assert.equal(fetchCalls, 1);
    assert.equal(needsReauth("anthropic"), false);
  });

  it("keeps retrying a transient failure, worded as transient", async () => {
    mockFetch(() => new Response("upstream unavailable", { status: 503 }));
    storeExpired("blip-4");
    for (let i = 0; i < 2; i++) {
      await assert.rejects(resolveOAuthCredentials("anthropic"), (err: unknown) => {
        assert.ok(err instanceof OAuthRefreshError);
        assert.equal(err.reauthRequired, false);
        assert.match(err.message, /temporarily unavailable/);
        return true;
      });
    }
    assert.equal(fetchCalls, 2, "a blip is retried every time");
    assert.equal(needsReauth("anthropic"), false);
  });
});

describe("OAuth health check", () => {
  const USERNAME = "oauth-invalid-grant-admin";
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

  async function anthropicHealth() {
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
    return providers.find((p) => p.id === "anthropic");
  }

  it("reports the typed re-auth message, not a generic 'Failed to resolve credentials'", async () => {
    mockFetch(() => new Response(DEAD_GRANT_BODY, { status: 400 }));
    storeExpired("dead-5");
    await refreshApiKeyCache();
    const health = await anthropicHealth();
    assert.equal(health?.oauthHealthy, false);
    assert.match(health?.oauthError ?? "", /sign in to anthropic again/);
  });

  it("reports a transient failure as transient", async () => {
    mockFetch(() => new Response("upstream unavailable", { status: 503 }));
    storeExpired("blip-6");
    await refreshApiKeyCache();
    const health = await anthropicHealth();
    assert.equal(health?.oauthHealthy, false);
    assert.match(health?.oauthError ?? "", /temporarily unavailable/);
  });
});
