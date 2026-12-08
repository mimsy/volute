import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  getAntigravityModels,
  isAgyAvailable,
} from "../packages/daemon/src/lib/antigravity-catalog.js";
import { mindEnvPath, writeEnv } from "../packages/daemon/src/lib/config/env.js";
import { readGlobalConfig, writeGlobalConfig } from "../packages/daemon/src/lib/config/setup.js";
import {
  closeAllAntigravityCompletions,
  completeWithAntigravity,
} from "../packages/daemon/src/lib/daemon/antigravity-complete.js";
import { antigravityApiKey } from "../packages/daemon/src/lib/daemon/consolidation.js";
import { composeTemplate, MECHANICS_DOCS } from "../packages/daemon/src/lib/template/template.js";

/**
 * The antigravity harness driven against a fake `agy` on PATH: a script that speaks just
 * enough ACP over stdio, logs every request it receives (with its pid and argv), and takes
 * its behaviour from a `mode` file read per request — `ok`, `auth` (session/new answers
 * authentication-required) or `hang` (session/prompt never answers).
 */
const FAKE_AGY = `#!/usr/bin/env node
const fs = require("node:fs");
const dir = process.env.VOLUTE_FAKE_AGY_DIR;
const log = (entry) =>
  fs.appendFileSync(dir + "/log.jsonl", JSON.stringify({ pid: process.pid, argv: process.argv.slice(2), ...entry }) + "\\n");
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
