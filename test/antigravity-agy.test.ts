import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import {
  getAntigravityModels,
  hasAntigravityOAuthFile,
  hasSystemAntigravityAuth,
  isAgyAvailable,
  systemAntigravityAuthDir,
} from "../packages/daemon/src/lib/antigravity-catalog.js";
import { createUser } from "../packages/daemon/src/lib/auth.js";
import { mindEnvPath, writeEnv } from "../packages/daemon/src/lib/config/env.js";
import { readGlobalConfig, writeGlobalConfig } from "../packages/daemon/src/lib/config/setup.js";
import {
  clearSystemAntigravityAuth,
  closeAllAntigravityLogins,
  getMindAntigravityAuthStatus,
  startAntigravityLogin,
  syncSystemAntigravityAuthToMind,
} from "../packages/daemon/src/lib/daemon/antigravity-auth.js";
import {
  closeAllAntigravityCompletions,
  completeWithAntigravity,
} from "../packages/daemon/src/lib/daemon/antigravity-complete.js";
import { antigravityApiKey } from "../packages/daemon/src/lib/daemon/consolidation.js";
import { getDb } from "../packages/daemon/src/lib/db.js";
import { addMind, mindDir, removeMind } from "../packages/daemon/src/lib/mind/registry.js";
import { users } from "../packages/daemon/src/lib/schema.js";
import { composeTemplate, MECHANICS_DOCS } from "../packages/daemon/src/lib/template/template.js";
import { createSession, deleteSession } from "../packages/daemon/src/web/middleware/auth.js";

/**
 * The antigravity harness driven against a fake `agy` on PATH: a script that speaks just
 * enough ACP over stdio, logs every request it receives (with its pid and argv), and takes
 * its behaviour from a `mode` file read per request — `ok`, `auth` (session/new answers
 * authentication-required) or `hang` (session/prompt never answers).
 */
const FAKE_AGY = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const dir = process.env.VOLUTE_FAKE_AGY_DIR;
const log = (entry) =>
  fs.appendFileSync(dir + "/log.jsonl", JSON.stringify({ pid: process.pid, argv: process.argv.slice(2), ...entry }) + "\\n");

// Handle \`agy acp --login --gemini-dir <dir>\`
const args = process.argv.slice(2);
if (args.includes("--login")) {
  log({ method: "login", noBrowser: process.env.NO_BROWSER });
  const gdIdx = args.indexOf("--gemini-dir");
  const geminiDir = gdIdx >= 0 ? args[gdIdx + 1] : null;
  process.stdout.write(
    "Open this link in a browser to log in with Google:\\n\\n" +
      "  https://accounts.google.com/o/oauth2/auth?client_id=fake&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback\\n\\n" +
      "Then paste the authorization code, or the full URL of the page you land on, and press Enter:\\n"
  );
  let input = "";
  process.stdin.on("data", (chunk) => {
    input += chunk.toString();
    const nl = input.indexOf("\\n");
    if (nl < 0) return;
    const code = input.slice(0, nl).trim();
    if (!code || code.includes("bad-code")) {
      process.stdout.write("\\ncouldn't log in: token exchange failed: invalid_grant\\n");
      process.exit(1);
    }
    if (geminiDir) {
      const appDir = path.join(geminiDir, "antigravity-cli");
      fs.mkdirSync(path.join(appDir, "log"), { recursive: true });
      fs.writeFileSync(path.join(appDir, "oauth_creds.json"), JSON.stringify({ code }));
      fs.writeFileSync(path.join(appDir, "conversation_summaries.db"), "sqlite");
      fs.writeFileSync(path.join(appDir, "log", "login.log"), "debug");
    }
    process.stdout.write("\\nLogged in!\\n");
    process.exit(0);
  });
  return;
}

const mode = () => fs.readFileSync(dir + "/mode", "utf-8").trim();
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
let sessions = 0;
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (line.trim()) handle(JSON.parse(line));
  }
});
process.stdin.on("end", () => process.exit(0));
function handle(msg) {
  log({ method: msg.method, params: msg.params });
  if (msg.id === undefined) return;
  const ok = (result) => send({ id: msg.id, result });
  switch (msg.method) {
    case "initialize":
      return ok({ protocolVersion: msg.params.protocolVersion, agentCapabilities: {} });
    case "session/new":
      if (mode() === "auth") {
        return send({ id: msg.id, error: { code: -32000, message: "Authentication required" } });
      }
      return ok({
        sessionId: "s" + process.pid + "-" + ++sessions,
        configOptions: [
          {
            id: "model",
            name: "Model",
            type: "select",
            currentValue: "gemini-4-neon",
            options: [{ value: "gemini-9-test", name: "Gemini 9 Test" }],
          },
        ],
      });
    case "session/prompt":
      if (mode() === "hang") return;
      send({
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "fake reply" } },
        },
      });
      return ok({ stopReason: "end_turn" });
    default:
      return ok({});
  }
}
`;

type Logged = { pid: number; argv: string[]; method: string; params: any };

let fakeDir: string;
let savedPath: string | undefined;

function setMode(mode: "ok" | "auth" | "hang") {
  writeFileSync(resolve(fakeDir, "mode"), mode);
}

function logged(): Logged[] {
  const path = resolve(fakeDir, "log.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf-8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function clearLog() {
  rmSync(resolve(fakeDir, "log.jsonl"), { force: true });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(cond: () => boolean, ms = 5000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return cond();
}

before(() => {
  fakeDir = mkdtempSync(resolve(tmpdir(), "volute-fake-agy-"));
  mkdirSync(resolve(fakeDir, "bin"));
  writeFileSync(resolve(fakeDir, "bin/agy"), FAKE_AGY);
  chmodSync(resolve(fakeDir, "bin/agy"), 0o755);
  setMode("ok");
  savedPath = process.env.PATH;
  process.env.PATH = `${resolve(fakeDir, "bin")}:${savedPath}`;
  process.env.VOLUTE_FAKE_AGY_DIR = fakeDir;
});

after(async () => {
  closeAllAntigravityLogins();
  clearSystemAntigravityAuth();
  await closeAllAntigravityCompletions();
  process.env.PATH = savedPath;
  delete process.env.VOLUTE_FAKE_AGY_DIR;
  rmSync(fakeDir, { recursive: true, force: true });
});

describe("agy availability", () => {
  it("finds agy on PATH, and notices when PATH no longer holds it", async () => {
    assert.equal(await isAgyAvailable(), true);
    const withAgy = process.env.PATH;
    process.env.PATH = resolve(fakeDir, "nowhere");
    try {
      assert.equal(await isAgyAvailable(), false);
    } finally {
      process.env.PATH = withAgy;
    }
  });
});

describe("antigravity summarizer", () => {
  it("completes through agy and merges the account's models into the catalog", async () => {
    setMode("ok");
    const res = await completeWithAntigravity("agy-sum-a", "sys", "user", "antigravity:x");
    assert.deepEqual(res, { status: "ok", text: "fake reply" });
    const ids = getAntigravityModels().map((m) => m.id);
    assert.ok(ids.includes("gemini-9-test"), "discovered model is added");
    // Another mind's account may be the one that offers these: a report never removes.
    assert.ok(ids.includes("gemini-4-neon"), "models this account did not report are kept");
  });

  it("gives up on a hung agy, kills it, and serves the next summary", async () => {
    setMode("hang");
    clearLog();
    const started = Date.now();
    const hung = await completeWithAntigravity("agy-sum-b", "sys", "user", "m", undefined, 300);
    assert.deepEqual(hung, { status: "failed" });
    assert.ok(Date.now() - started < 5000);
    const hungPid = logged()[0].pid;
    assert.ok(await waitFor(() => !alive(hungPid)), "the hung agy process is gone");

    setMode("ok");
    const next = await completeWithAntigravity("agy-sum-b", "sys", "user", "m", undefined, 5000);
    assert.deepEqual(next, { status: "ok", text: "fake reply" });
  });

  it("runs agy under its own sandbox when the install is in sandbox mode", async () => {
    setMode("ok");
    const config = readGlobalConfig();
    writeGlobalConfig({ ...config, setup: { ...config.setup, isolation: "sandbox" } as any });
    try {
      clearLog();
      await completeWithAntigravity("agy-sum-c", "sys", "user", "m");
      assert.ok(logged()[0].argv.includes("--sandbox"));
    } finally {
      writeGlobalConfig(config);
    }
  });

  it("falls back to the mind's own GEMINI_API_KEY", async () => {
    const saved = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    try {
      assert.equal(await antigravityApiKey("agy-key-mind"), undefined);
      mkdirSync(resolve(mindEnvPath("agy-key-mind"), ".."), { recursive: true });
      writeEnv(mindEnvPath("agy-key-mind"), { GEMINI_API_KEY: "mind-key" });
      assert.equal(await antigravityApiKey("agy-key-mind"), "mind-key");
    } finally {
      if (saved !== undefined) process.env.GEMINI_API_KEY = saved;
    }
  });
});

describe("antigravity template sessions", () => {
  let composedDir: string;
  let mindDir: string;
  let createMind: (options: any) => {
    resolve: (name: string) => {
      handle: (content: unknown[], meta: any, listener?: (e: any) => void) => () => void;
    };
    reapAllSessions: () => Promise<void>;
  };
  let seq = 0;

  function mindWith(prompt: string) {
    return createMind({
      loadSystemPrompt: () => prompt,
      cwd: resolve(mindDir, "home"),
      mindDir,
      sessionsDir: resolve(mindDir, ".mind/sessions"),
      recollection: false,
    });
  }

  function send(mind: ReturnType<typeof mindWith>, session = "main") {
    return new Promise<void>((done) => {
      mind
        .resolve(session)
        .handle([{ type: "text", text: "hello" }], { messageId: `m${++seq}` }, (e) => {
          if (e.type === "done") done();
        });
    });
  }

  before(async () => {
    const repo = resolve(fileURLToPath(import.meta.url), "../..");
    composedDir = composeTemplate(resolve(repo, "templates"), "antigravity").composedDir;
    symlinkSync(resolve(repo, "node_modules"), resolve(composedDir, "node_modules"));
    mindDir = mkdtempSync(resolve(tmpdir(), "agy-agent-mind-"));
    mkdirSync(resolve(mindDir, "home"), { recursive: true });
    ({ createMind } = await import(resolve(composedDir, "src/agent.ts")));
  });

  after(() => {
    rmSync(composedDir, { recursive: true, force: true });
    rmSync(mindDir, { recursive: true, force: true });
  });

  it("leaves no agy process behind when a session cannot start", async () => {
    setMode("auth");
    clearLog();
    const mind = mindWith("P1");
    await send(mind, "unauthed");
    await send(mind, "unauthed");
    const pids = [...new Set(logged().map((l) => l.pid))];
    assert.equal(pids.length, 2, "each attempt spawned its own agy");
    assert.ok(await waitFor(() => pids.every((pid) => !alive(pid))), "none is still running");
  });

  it("resumes across a restart, unless the identity changed since the session began", async () => {
    setMode("ok");
    clearLog();
    const first = mindWith("P1");
    await send(first);
    await first.reapAllSessions();
    const created = logged().filter((l) => l.method === "session/new");
    assert.equal(created.length, 1);
    assert.equal(created[0].params._meta.antigravity.systemPrompt.append, "P1");

    // A restart with the same identity picks the session back up.
    clearLog();
    const same = mindWith("P1");
    await send(same);
    await same.reapAllSessions();
    assert.equal(logged().filter((l) => l.method === "session/new").length, 0);
    assert.equal(logged().filter((l) => l.method === "session/resume").length, 1);

    // A restart after an identity edit starts a session that holds the new prompt.
    clearLog();
    const edited = mindWith("P2");
    await send(edited);
    await edited.reapAllSessions();
    const fresh = logged().filter((l) => l.method === "session/new");
    assert.equal(logged().filter((l) => l.method === "session/resume").length, 0);
    assert.equal(fresh.length, 1);
    assert.equal(fresh[0].params._meta.antigravity.systemPrompt.append, "P2");
  });
});

describe("mechanics docs", () => {
  it("are tracked in a mind's repo for every template", () => {
    const repo = resolve(fileURLToPath(import.meta.url), "../..");
    const gitignore = readFileSync(resolve(repo, "templates/_base/gitignore"), "utf-8").split("\n");
    for (const doc of Object.values(MECHANICS_DOCS)) {
      assert.ok(gitignore.includes(`!home/${doc}`), `home/${doc} is un-ignored`);
    }
  });
});

describe("antigravity UI login and credential sync", () => {
  const ADMIN_USER = "agy-ui-auth-admin";
  const MIND_NAME = "agy-ui-auth-mind";
  let cookie: string;
  let testMindDir: string;

  before(async () => {
    clearSystemAntigravityAuth();
    const db = await getDb();
    await db.delete(users).where(eq(users.username, ADMIN_USER));
    const user = await createUser(ADMIN_USER, "pass");
    cookie = await createSession(user.id);

    testMindDir = mindDir(MIND_NAME);
    mkdirSync(resolve(testMindDir, "home"), { recursive: true });
    await removeMind(MIND_NAME).catch(() => {});
    await addMind(MIND_NAME, 49999, "sprouted", "antigravity");
  });

  after(async () => {
    closeAllAntigravityLogins();
    clearSystemAntigravityAuth();
    if (cookie) await deleteSession(cookie);
    const db = await getDb();
    await db.delete(users).where(eq(users.username, ADMIN_USER));
    await removeMind(MIND_NAME).catch(() => {});
    rmSync(testMindDir, { recursive: true, force: true });
  });

  it("extracts Google OAuth URL, accepts code via stdin, and rejects on bad code", async () => {
    clearSystemAntigravityAuth();
    let seenUrl = "";
    const okSession = await startAntigravityLogin({
      onUrl: (u) => {
        seenUrl = u;
      },
    });
    assert.ok(await waitFor(() => seenUrl.startsWith("https://accounts.google.com/")));
    okSession.submitCode("good-auth-code");
    await okSession.done;
    assert.equal(hasSystemAntigravityAuth(), true);

    // Bad code surfaces the agy error message
    let seenErrUrl = "";
    const badSession = await startAntigravityLogin({
      onUrl: (u) => {
        seenErrUrl = u;
      },
    });
    assert.ok(await waitFor(() => seenErrUrl.startsWith("https://accounts.google.com/")));
    badSession.submitCode("bad-code");
    await assert.rejects(badSession.done, /invalid_grant/);
  });

  it("kills the agy login subprocess cleanly on abort", async () => {
    clearLog();
    const ac = new AbortController();
    let gotUrl = false;
    const session = await startAntigravityLogin({
      signal: ac.signal,
      onUrl: () => {
        gotUrl = true;
      },
    });
    assert.ok(await waitFor(() => gotUrl));
    const loginPid = logged().find((l) => l.method === "login")?.pid;
    assert.ok(loginPid);
    ac.abort();
    await assert.rejects(session.done, /cancelled/i);
    assert.ok(await waitFor(() => !alive(loginPid)), "aborted login agy process is reaped");
  });

  it("syncs system auth to a mind (skipping logs/dbs) and respects newer per-mind tokens", async () => {
    // Ensure system auth exists from a fresh login
    clearSystemAntigravityAuth();
    let gotUrl = false;
    const session = await startAntigravityLogin({
      onUrl: () => {
        gotUrl = true;
      },
    });
    assert.ok(await waitFor(() => gotUrl));
    session.submitCode("sys-token-1");
    await session.done;

    const mind = mkdtempSync(resolve(tmpdir(), "agy-sync-mind-"));
    try {
      const synced = await syncSystemAntigravityAuthToMind(mind, "sync-test");
      assert.equal(synced, true);
      const tokenPath = resolve(mind, ".mind/gemini/antigravity-cli/oauth_creds.json");
      assert.equal(JSON.parse(readFileSync(tokenPath, "utf-8")).code, "sys-token-1");
      assert.equal(
        existsSync(resolve(mind, ".mind/gemini/antigravity-cli/conversation_summaries.db")),
        false,
        "SQLite db is not copied",
      );
      assert.equal(
        existsSync(resolve(mind, ".mind/gemini/antigravity-cli/log/login.log")),
        false,
        "logs are not copied",
      );

      // A newer per-mind token is preserved across restarts
      writeFileSync(tokenPath, JSON.stringify({ code: "mind-own-token" }));
      const future = new Date(Date.now() + 60_000);
      utimesSync(tokenPath, future, future);
      assert.equal(await syncSystemAntigravityAuthToMind(mind, "sync-test"), false);
      assert.equal(JSON.parse(readFileSync(tokenPath, "utf-8")).code, "mind-own-token");

      // Re-authenticating system auth with an even newer mtime pushes the update
      const sysTokenPath = resolve(systemAntigravityAuthDir(), "antigravity-cli/oauth_creds.json");
      writeFileSync(sysTokenPath, JSON.stringify({ code: "sys-token-2" }));
      const evenLater = new Date(Date.now() + 120_000);
      utimesSync(sysTokenPath, evenLater, evenLater);
      assert.equal(await syncSystemAntigravityAuthToMind(mind, "sync-test"), true);
      assert.equal(JSON.parse(readFileSync(tokenPath, "utf-8")).code, "sys-token-2");
    } finally {
      rmSync(mind, { recursive: true, force: true });
    }
  });

  it("authenticates Antigravity system-wide and per-mind through the web API", async () => {
    clearSystemAntigravityAuth();
    const { default: app } = await import("../packages/daemon/src/web/app.js");
    const headers = {
      Cookie: `volute_session=${cookie}`,
      Origin: "http://localhost",
      "Content-Type": "application/json",
    };

    // 1. System-level Antigravity OAuth through /api/v1/system/ai/oauth/*
    const started = await app.request("/api/v1/system/ai/oauth/start", {
      method: "POST",
      headers,
      body: JSON.stringify({ provider: "antigravity" }),
    });
    assert.equal(started.status, 200);
    const startBody = (await started.json()) as {
      flowId: string;
      url?: string;
      needsManualCode?: boolean;
    };
    assert.ok(startBody.flowId);
    assert.match(startBody.url ?? "", /^https:\/\/accounts\.google\.com\//);
    assert.equal(startBody.needsManualCode, true);

    const submitted = await app.request(`/api/v1/system/ai/oauth/code/${startBody.flowId}`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        code: "https://antigravity.google/oauth-callback?code=web-sys-code",
      }),
    });
    assert.equal(submitted.status, 200);

    let statusBody: { status: string } = { status: "pending" };
    for (let i = 0; i < 40; i++) {
      const res = await app.request(`/api/v1/system/ai/oauth/status/${startBody.flowId}`, {
        headers,
      });
      statusBody = (await res.json()) as { status: string };
      if (statusBody.status !== "pending") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(
      statusBody.status,
      "complete",
      `expected complete, got ${JSON.stringify(statusBody)}`,
    );

    const provRes = await app.request("/api/v1/system/ai/providers", { headers });
    assert.equal(provRes.status, 200);
    const providers = (await provRes.json()) as Array<{
      id: string;
      oauth: boolean;
      configured: boolean;
      authMethod: string | null;
    }>;
    const agy = providers.find((p) => p.id === "antigravity");
    assert.ok(agy);
    assert.equal(agy.oauth, true);
    assert.equal(agy.configured, true);
    assert.equal(agy.authMethod, "oauth");

    // Mind sees system auth before having its own token
    const mindAuthSys = await app.request(`/api/v1/minds/${MIND_NAME}/auth`, { headers });
    assert.equal(mindAuthSys.status, 200);
    assert.deepEqual(await mindAuthSys.json(), {
      supported: true,
      authenticated: true,
      source: "system",
      agyAvailable: true,
    });

    // 2. Per-mind Antigravity OAuth through /api/v1/system/ai/oauth/start with { mind }
    const mindStart = await app.request("/api/v1/system/ai/oauth/start", {
      method: "POST",
      headers,
      body: JSON.stringify({ provider: "antigravity", mind: MIND_NAME }),
    });
    assert.equal(mindStart.status, 200);
    const mindStartBody = (await mindStart.json()) as { flowId: string; url?: string };
    assert.match(mindStartBody.url ?? "", /^https:\/\/accounts\.google\.com\//);

    const mindCode = await app.request(`/api/v1/system/ai/oauth/code/${mindStartBody.flowId}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ code: "mind-specific-code" }),
    });
    assert.equal(mindCode.status, 200);

    let mindFlowStatus = "pending";
    for (let i = 0; i < 30; i++) {
      const res = await app.request(`/api/v1/system/ai/oauth/status/${mindStartBody.flowId}`, {
        headers,
      });
      mindFlowStatus = ((await res.json()) as { status: string }).status;
      if (mindFlowStatus !== "pending") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(mindFlowStatus, "complete");
    assert.equal(await hasAntigravityOAuthFile(MIND_NAME), true);

    const mindAuthDirect = await getMindAntigravityAuthStatus(MIND_NAME);
    assert.equal(mindAuthDirect.source, "mind");

    // 3. Removing the provider clears stored system Antigravity auth
    const delRes = await app.request("/api/v1/system/ai/providers/antigravity", {
      method: "DELETE",
      headers,
    });
    assert.equal(delRes.status, 200);
    assert.equal(hasSystemAntigravityAuth(), false);
  });
});
