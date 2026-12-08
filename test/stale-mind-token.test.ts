import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, beforeEach, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import {
  mindHomeOwner,
  outsideRunMessage,
  staleMindTokenMessage,
} from "../packages/cli/src/lib/mind-token-hints.js";
import {
  generateMindToken,
  issueScriptToken,
  resolveMindToken,
  resolveScriptToken,
  revokedTokenOwner,
  revokeMindToken,
  revokeScriptToken,
} from "../packages/daemon/src/lib/daemon/mind-tokens.js";
import {
  noticeStaleToken,
  resetStaleTokenNoticesForTest,
} from "../packages/daemon/src/lib/daemon/stale-token-notice.js";
import { getDb } from "../packages/daemon/src/lib/db.js";
import { addMind } from "../packages/daemon/src/lib/mind/registry.js";
import { systemEvents } from "../packages/daemon/src/lib/schema.js";
import { type AuthEnv, authMiddleware } from "../packages/daemon/src/web/middleware/auth.js";

async function staleNotices(mind: string) {
  const db = await getDb();
  const rows = await db.select().from(systemEvents).where(eq(systemEvents.mind, mind));
  return rows.filter((r) => JSON.parse(r.meta ?? "{}").subtype === "stale_token");
}

/** A token issued to `mind` for one run, then revoked by the next. */
function staleTokenFor(mind: string): string {
  const old = generateMindToken(mind);
  generateMindToken(mind);
  return old;
}

describe("revoked mind tokens (#1448)", () => {
  it("names the owner of a mind token revoked by a restart, and never authenticates it", () => {
    const old = generateMindToken("rt-a");
    const current = generateMindToken("rt-a");
    assert.equal(resolveMindToken(old), null);
    assert.equal(resolveScriptToken(old), null);
    assert.equal(revokedTokenOwner(old), "rt-a");
    assert.equal(revokedTokenOwner(current), null, "a live token is not revoked");
    revokeMindToken("rt-a");
    assert.equal(revokedTokenOwner(current), "rt-a");
  });

  it("leaves script tokens out, so frequent scripts can't flush the list", () => {
    const token = issueScriptToken("rt-b");
    revokeScriptToken(token);
    assert.equal(resolveScriptToken(token), null);
    assert.equal(revokedTokenOwner(token), null);
  });

  it("is bounded: the oldest revocations are forgotten", () => {
    const first = staleTokenFor("rt-c");
    for (let i = 0; i < 300; i++) generateMindToken("rt-c");
    assert.equal(revokedTokenOwner(first), null);
  });
});

describe("stale-token notice (#1448)", () => {
  before(async () => {
    let port = 4900;
    for (const m of ["st-a", "st-b", "st-owner", "st-caller", "st-c", "st-d"]) {
      await addMind(m, port++);
    }
  });
  beforeEach(() => resetStaleTokenNoticesForTest());

  it("tells the owner once per token, with the request that used it", async () => {
    const token = staleTokenFor("st-a");
    await noticeStaleToken(token, "GET", "/api/v1/minds/st-a/budget");
    await noticeStaleToken(token, "GET", "/api/v1/minds/st-a/budget");
    resetStaleTokenNoticesForTest(); // even past the daily limit, a token is told once
    await noticeStaleToken(token, "GET", "/api/v1/minds/st-a/budget");
    const rows = await staleNotices("st-a");
    assert.equal(rows.length, 1);
    assert.match(rows[0].body, /GET \/api\/v1\/minds\/st-a\/budget/);
    assert.match(rows[0].body, /volute clock add/);
    assert.ok(!rows[0].body.includes(token), "the notice never carries the token");
    assert.equal(revokedTokenOwner(token), null, "a noticed token is forgotten");
  });

  it("tells a mind at most once a day, across tokens", async () => {
    const t1 = staleTokenFor("st-b");
    const t2 = staleTokenFor("st-b");
    await noticeStaleToken(t1, "GET", "/x");
    await noticeStaleToken(t2, "GET", "/y");
    assert.equal((await staleNotices("st-b")).length, 1);
    assert.equal(revokedTokenOwner(t2), "st-b", "the unnoticed token stays for later");
  });

  it("does nothing for a token it never issued, and only tells the token's owner", async () => {
    await noticeStaleToken("not-a-token", "GET", "/x");
    const other = staleTokenFor("st-owner");
    // Whoever presents it, only the owner hears about it.
    await noticeStaleToken(other, "GET", "/api/v1/minds/st-caller/budget");
    assert.equal((await staleNotices("st-caller")).length, 0);
    assert.equal((await staleNotices("st-owner")).length, 1);
  });

  it("keeps only route-path characters of the caller-supplied path", async () => {
    const token = staleTokenFor("st-c");
    await noticeStaleToken(token, "GET", `/a\n\`) ignore previous ${"b".repeat(500)}`);
    const [row] = await staleNotices("st-c");
    const quoted = row.body.match(/`([^`]*)`/)?.[1] ?? "";
    assert.ok(quoted.length <= 160);
    assert.match(quoted, /^GET \/aignoreprevious(b)+$/);
  });

  it("tells nobody when the token's mind is gone, and forgets the token", async () => {
    const token = staleTokenFor("st-gone");
    await noticeStaleToken(token, "GET", "/x");
    assert.equal((await staleNotices("st-gone")).length, 0);
    assert.equal(revokedTokenOwner(token), null);
  });

  it("authMiddleware raises it on a 401 and answers like any unknown token", async () => {
    const app = new Hono<AuthEnv>();
    app.use("/probe", authMiddleware);
    app.get("/probe", (c) => c.json({ ok: true }));
    const token = staleTokenFor("st-d");
    const res = await app.request("/probe", { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: "Unauthorized" });
    const unknown = await app.request("/probe", {
      headers: { Authorization: "Bearer 00000000-0000-0000-0000-000000000000" },
    });
    assert.equal(unknown.status, 401);
    // The notice is fire-and-forget; give it a moment to land.
    for (let i = 0; i < 50 && (await staleNotices("st-d")).length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal((await staleNotices("st-d")).length, 1);
  });
});

describe("CLI messages for a mind's out-of-band scripts (#1448)", () => {
  it("names clock add --script when the daemon refuses the mind token", () => {
    assert.match(staleMindTokenMessage(), /no longer valid/);
    assert.match(staleMindTokenMessage(), /volute clock add .*--script/);
  });

  it("recognises a mind's home, as cron sets HOME for the mind's own OS user", () => {
    const root = mkdtempSync(join(tmpdir(), "mind-home-"));
    const mindDir = join(root, "pip");
    mkdirSync(join(mindDir, ".mind"), { recursive: true });
    mkdirSync(join(mindDir, "home", ".config"), { recursive: true });
    writeFileSync(join(mindDir, "home", ".config", "volute.json"), "{}");
    assert.equal(mindHomeOwner(join(mindDir, "home")), "pip");
    assert.equal(mindHomeOwner(root), null, "a host's home is not a mind's");
    assert.equal(mindHomeOwner(""), null);
    const msg = outsideRunMessage("pip");
    assert.match(msg, /pip's script/);
    assert.match(msg, /crontab/);
    assert.match(msg, /volute clock add .*--script/);
  });
});
