import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { and, eq } from "drizzle-orm";
import {
  approveUser,
  createUser,
  getOrCreateMindUser,
  getUserByUsername,
} from "../packages/daemon/src/lib/auth.js";
import { readEnv, sharedEnvPath, writeEnv } from "../packages/daemon/src/lib/config/env.js";
import { getDb } from "../packages/daemon/src/lib/db.js";
import {
  findMind,
  mindDir,
  readAllMinds,
  removeMind,
  voluteSystemDir,
} from "../packages/daemon/src/lib/mind/registry.js";
import {
  readVoluteConfig,
  writeVoluteConfig,
} from "../packages/daemon/src/lib/mind/volute-config.js";
import {
  activity,
  deliveryQueue,
  mindHistory,
  minds,
  summaries,
  systemEvents,
  turns,
} from "../packages/daemon/src/lib/schema.js";
import { createSession } from "../packages/daemon/src/web/middleware/auth.js";

// Strip GIT_* env vars that hook runners (e.g. pre-push) inject, so that
// spawned processes (like `volute create` which runs `git init`) don't
// accidentally operate on the parent repo.
const MIND_BASE_PORT = 15100 + Math.floor(Math.random() * 800);
const cleanEnv: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) {
  if (!k.startsWith("GIT_") && v !== undefined) cleanEnv[k] = v;
}
cleanEnv.VOLUTE_BASE_PORT = String(MIND_BASE_PORT);
// Give the daemon an anthropic key so the claude test mind is treated as
// credentialed. Otherwise startMindFull records a `no_credentials` startup
// notice (#573) for the keyless mind, which is a mind-level notice that bleeds
// into every session drain and pollutes the notice-count assertions below. These
// tests model transient turn errors on an otherwise-configured mind, not a mute
// keyless one. Deterministic across hosts regardless of ambient env.
if (!cleanEnv.ANTHROPIC_API_KEY) cleanEnv.ANTHROPIC_API_KEY = "sk-ant-e2e-dummy-key";

const TEST_MIND = "e2e-test-mind";
const PORT = 14200 + Math.floor(Math.random() * 800);
const TOKEN = `e2e-test-token-${Date.now()}`;
const BASE_URL = `http://127.0.0.1:${PORT}`;

function daemonRequest(path: string, options?: RequestInit): Promise<Response> {
  const headers = new Headers(options?.headers);
  headers.set("Authorization", `Bearer ${TOKEN}`);
  headers.set("Origin", BASE_URL);
  return fetch(`${BASE_URL}${path}`, { ...options, headers });
}

async function waitForHealth(timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE_URL}/api/health`);
      if (res.ok) return;
    } catch {
      // not ready yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Daemon did not become healthy within ${timeoutMs}ms`);
}

describe("daemon e2e", { timeout: 420000 }, () => {
  let daemon: ChildProcess;

  before(async () => {
    // Clean up any leftover test mind
    await cleanupMind();

    // Doomed turns must fail fast. These tests run minds on a fake key (see
    // ANTHROPIC_API_KEY above) and assume the resulting turn errors out in
    // seconds — sleep/wake in particular only completes once the wake-summary
    // turn goes idle. The Agent SDK now retries `401 authentication_failed`
    // like a transient error (10 attempts, exponential backoff), which turns an
    // instantly-fatal bad key into minutes of stalling and blows every
    // turn-timing window in this file. That behavior arrived without any
    // dependency change: 0.3.217 — published 2026-07-21, weeks before this file
    // last passed CI, and the version our lockfile pins — retries today. Same
    // bytes, new behavior, so pinning can't restore it; cap the retries instead.
    // Shared env, so every mind the suite spawns (incl. the spirit) inherits it.
    writeEnv(sharedEnvPath(), { ...readEnv(sharedEnvPath()), CLAUDE_CODE_MAX_RETRIES: "0" });

    // Ensure setup config exists so CLI commands don't fail with "not set up"
    writeFileSync(
      resolve(voluteSystemDir(), "config.json"),
      JSON.stringify({
        setup: { type: "local", isolation: "none" },
        // Enable a model so isAiConfigured() is true — mind creation is refused
        // on a providerless system (#606), and these tests create real minds.
        ai: { models: ["anthropic:claude-sonnet-4-5"] },
      }),
    );

    // Start daemon
    daemon = spawn(
      "npx",
      ["tsx", "packages/daemon/src/daemon.ts", "--port", String(PORT), "--foreground"],
      {
        cwd: process.cwd(),
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...cleanEnv, VOLUTE_DAEMON_TOKEN: TOKEN, VOLUTE_BASE_PORT: String(MIND_BASE_PORT) },
      },
    );

    // Collect stderr for debugging
    daemon.stderr?.on("data", (data: Buffer) => {
      process.stderr.write(`[daemon] ${data}`);
    });

    daemon.on("error", (err) => {
      console.error("[daemon] process error:", err);
    });

    await waitForHealth();
  });

  after(async () => {
    // Clean up test mind
    await cleanupMind();

    // Stop every mind the daemon still runs — the spirit it auto-started included —
    // while it is up to do it. Mind servers are spawned detached, so a daemon that
    // dies without its own shutdown leaves them running as orphans, and those break
    // later runs machine-wide (#1363).
    for (const entry of await readAllMinds()) {
      await daemonRequest(`/api/v1/minds/${entry.name}/stop`, { method: "POST" }).catch(() => {});
    }

    // Kill daemon
    if (daemon && !daemon.killed) {
      daemon.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        daemon.on("exit", () => resolve());
        setTimeout(() => {
          try {
            daemon.kill("SIGKILL");
          } catch {}
          resolve();
        }, 5000);
      });
    }

    // The signal may not have reached the tsx-spawned daemon itself (see
    // waitForPortFree); reap it. Then reap any mind server of this run's that still
    // listens — only those whose cwd is inside this run's VOLUTE_HOME.
    await waitForPortFree(PORT, 5000).catch((err) => process.stderr.write(`[test] ${err}\n`));
    // lsof reports the resolved path (/private/tmp on macOS).
    const home = realpathSync(process.env.VOLUTE_HOME!);
    for (const entry of await readAllMinds()) {
      for (const pid of listeningPids(entry.port)) {
        if (!processCwd(pid)?.startsWith(`${home}/`)) continue;
        process.stderr.write(`[test] reaping ${entry.name} server (pid ${pid}) left running\n`);
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
  });

  function processCwd(pid: number): string | undefined {
    try {
      const out = execFileSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], {
        encoding: "utf-8",
      });
      return out
        .split("\n")
        .find((l) => l.startsWith("n"))
        ?.slice(1);
    } catch {
      return undefined;
    }
  }

  async function cleanupMind() {
    try {
      const entry = await findMind(TEST_MIND);
      if (entry) {
        // Kill any orphan process on the mind's port from a previous crashed run
        try {
          const pids = execFileSync("lsof", ["-ti", `:${entry.port}`, "-sTCP:LISTEN"], {
            encoding: "utf-8",
          }).trim();
          for (const pid of pids.split("\n").filter(Boolean)) {
            try {
              process.kill(parseInt(pid, 10), "SIGTERM");
            } catch {}
          }
        } catch {}
        await removeMind(TEST_MIND);
      }
      const dir = mindDir(TEST_MIND);
      if (existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true });
      }
    } catch {}
  }

  /** Poll `lsof` until a process (optionally different from `notPid`) listens on `port`. */
  async function waitForListeningPid(
    port: number,
    timeoutMs: number,
    notPid?: number,
  ): Promise<number> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const out = execFileSync("lsof", ["-ti", `:${port}`, "-sTCP:LISTEN"], {
          encoding: "utf-8",
        }).trim();
        const pid = out
          .split("\n")
          .filter(Boolean)
          .map((p) => parseInt(p, 10))
          .find((p) => p !== notPid);
        if (pid) return pid;
      } catch {
        // lsof exits non-zero when nothing is listening — keep polling
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(
      `No${notPid ? " new" : ""} process listening on :${port} within ${timeoutMs}ms`,
    );
  }

  function listeningPids(port: number): number[] {
    try {
      const out = execFileSync("lsof", ["-ti", `:${port}`, "-sTCP:LISTEN"], {
        encoding: "utf-8",
      }).trim();
      return out
        .split("\n")
        .filter(Boolean)
        .map((p) => parseInt(p, 10));
    } catch {
      // lsof exits non-zero when nothing is listening
      return [];
    }
  }

  /**
   * Wait for `port` to have no listener, reaping a lingering one if it outlasts
   * a grace period. `npx tsx daemon.ts` hands off to a distinct `tsx`-spawned
   * `node` grandchild that runs the actual daemon (confirmed via `ps` — this is
   * how tsx enables its loader hooks, which must be set at process start); a
   * SIGTERM to the outer process this test spawned does not reliably reach that
   * grandchild, so `daemon.on("exit")` firing doesn't guarantee the port is
   * released. Left unreaped, the orphan fails the next daemon's own bind
   * ("port already in use") and then out-survives the test file itself.
   */
  async function waitForPortFree(port: number, graceMs: number): Promise<void> {
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline) {
      if (listeningPids(port).length === 0) return;
      await new Promise((r) => setTimeout(r, 500));
    }
    for (const pid of listeningPids(port)) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 1000));
    for (const pid of listeningPids(port)) {
      process.stderr.write(
        `[test] port ${port} still held by pid ${pid} after SIGTERM — SIGKILL\n`,
      );
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 500));
    const remaining = listeningPids(port);
    if (remaining.length > 0) {
      throw new Error(`port ${port} still has listener(s) ${remaining.join(",")} after SIGKILL`);
    }
  }

  /** Poll the daemon API until the test mind reports status "running". */
  async function waitForMindRunning(timeoutMs = 30000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = await daemonRequest(`/api/v1/minds/${TEST_MIND}`);
      const s = (await res.json()) as { status: string };
      if (s.status === "running") return;
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`Mind did not reach running within ${timeoutMs}ms`);
  }

  it("health endpoint returns ok", async () => {
    const res = await fetch(`${BASE_URL}/api/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
  });

  it("dropped bare /api/<module> aliases 404 on the real surface (#333)", async () => {
    // The canonical prefix is /api/v1; the bare /api aliases were removed. One
    // representative route per former mount group, requested WITH the admin token
    // so a 404 means "not mounted" (not merely "unauthorized"). /api/health above
    // and /api/ext/* are the only bare routes that survive.
    const barePaths = [
      "/api/setup/status",
      "/api/auth/me",
      "/api/config/models",
      "/api/backup/status",
      "/api/bridges",
      `/api/minds/${TEST_MIND}`,
      "/api/keys/deadbeef",
      "/api/extensions/all",
    ];
    for (const path of barePaths) {
      const res = await daemonRequest(path);
      assert.equal(res.status, 404, `expected 404 for dropped bare path ${path}`);
    }
    // The v1 counterpart of one of them is reachable — proving the surface moved,
    // not vanished.
    const v1 = await daemonRequest("/api/v1/bridges");
    assert.notEqual(v1.status, 404);
  });

  it("daemon.json is host-readable (0644) and the admin token is owner-only (0600)", () => {
    // daemon.json (port/hostname) must be readable by a non-root host CLI on a
    // system install; the token lives in a separate 0600 file.
    const daemonJson = resolve(voluteSystemDir(), "daemon.json");
    assert.ok(existsSync(daemonJson), "daemon.json should exist");
    assert.equal(statSync(daemonJson).mode & 0o777, 0o644, "daemon.json should be 0644");
    assert.ok(
      !readFileSync(daemonJson, "utf-8").includes("token"),
      "daemon.json must not hold the token",
    );

    const tokenFile = resolve(voluteSystemDir(), "daemon-token");
    assert.ok(existsSync(tokenFile), "daemon-token should exist");
    assert.equal(statSync(tokenFile).mode & 0o777, 0o600, "daemon-token should be 0600");
  });

  it("unauthenticated request returns 401", async () => {
    const res = await fetch(`${BASE_URL}/api/v1/minds`);
    assert.equal(res.status, 401);
  });

  it("GET /api/v1/minds returns empty array initially", async () => {
    const res = await daemonRequest("/api/v1/minds");
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(Array.isArray(body));
  });

  it("the removed bare /api alias 404s — only /api/v1 serves moved routes (#333)", async () => {
    // The minds module moved to /api/v1; its old bare /api mount is gone, so these
    // fall through to the app's notFound handler ("Not found"), not a route handler.
    const bareList = await daemonRequest("/api/minds");
    assert.equal(bareList.status, 404);
    assert.equal((await bareList.json()).error, "Not found");
    const bareStart = await daemonRequest("/api/minds/anything/start", { method: "POST" });
    assert.equal(bareStart.status, 404);
    assert.equal((await bareStart.json()).error, "Not found");
    // The canonical v1 route still resolves — its 404 is the handler saying the mind
    // doesn't exist ("Mind not found"), proving the route itself is mounted.
    const v1Start = await daemonRequest("/api/v1/minds/no-such-mind-xyz/start", { method: "POST" });
    assert.equal(v1Start.status, 404);
    assert.equal((await v1Start.json()).error, "Mind not found");
  });

  it("GET /api/v1/extensions/mind-docs lists pages with a mindDoc and commands", async () => {
    const res = await daemonRequest("/api/v1/extensions/mind-docs");
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      id: string;
      name: string;
      mindDoc: string;
      commands: string[];
    }[];
    assert.ok(Array.isArray(body));
    const pages = body.find((e) => e.id === "pages");
    assert.ok(pages, "pages extension should be present in mind-docs");
    assert.ok(pages.mindDoc.length > 0, "pages should expose a mindDoc");
    assert.ok(pages.commands.includes("write"), "pages commands should include write");
    assert.ok(
      !body.some((e) => e.id === "notes"),
      "the notes extension was merged into pages and must no longer be advertised to minds",
    );
  });

  it("unauthenticated mind-docs request returns 401", async () => {
    const res = await fetch(`${BASE_URL}/api/v1/extensions/mind-docs`);
    assert.equal(res.status, 401);
  });

  it("mind lifecycle: create, start, status, stop", async () => {
    // Create mind via daemon API
    const createRes = await daemonRequest("/api/v1/minds", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: TEST_MIND }),
    });
    assert.ok(
      createRes.status === 200 || createRes.status === 201,
      `Create mind: ${createRes.status} ${await createRes.text()}`,
    );

    // Mind creation defaults `sleep.enabled` to true with a 00:00/08:00 UTC
    // schedule (packages/daemon/src/web/api/v1/minds.ts). If this suite runs inside
    // that window, the daemon's SleepManager would put the shared test mind to
    // sleep mid-run and derail unrelated assertions (running-status checks,
    // history/notice counts). Disable the *schedule* here so the mind never
    // auto-sleeps; tests that exercise sleep do so explicitly (POST .../sleep),
    // which is unaffected since manual sleep doesn't check `sleep.enabled`.
    {
      const testMindDir = mindDir(TEST_MIND);
      const config = readVoluteConfig(testMindDir);
      assert.ok(config, "volute.json should exist after mind create");
      config.sleep = { ...config.sleep, enabled: false };
      await writeVoluteConfig(testMindDir, config, null);
      assert.equal(
        readVoluteConfig(testMindDir)?.sleep?.enabled,
        false,
        "scheduled sleep should be disabled for the shared e2e test mind",
      );
    }

    // Install mind dependencies
    const dir = mindDir(TEST_MIND);
    assert.ok(existsSync(dir), "Mind directory should exist after create");
    execFileSync("npm", ["install"], {
      cwd: dir,
      stdio: "pipe",
      timeout: 60000,
      env: cleanEnv,
    });

    // Re-establish connection after long sync block (keep-alive connections
    // may have been closed by the server while the event loop was blocked)
    await waitForHealth();

    // Verify mind appears in listing
    const listRes = await daemonRequest("/api/v1/minds");
    assert.equal(listRes.status, 200);
    const minds = (await listRes.json()) as Array<{ name: string; status: string }>;
    const testEntry = minds.find((a) => a.name === TEST_MIND);
    assert.ok(testEntry, "Test mind should appear in mind list");
    assert.equal(testEntry.status, "stopped");

    // Start mind
    const startRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/start`, { method: "POST" });
    assert.equal(startRes.status, 200, `Start failed: ${await startRes.text()}`);

    // Status should show running
    const statusRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}`);
    assert.equal(statusRes.status, 200);
    const mindStatus = (await statusRes.json()) as { name: string; status: string };
    assert.equal(mindStatus.name, TEST_MIND);
    assert.ok(
      mindStatus.status === "running" || mindStatus.status === "starting",
      `Expected running or starting, got ${mindStatus.status}`,
    );

    // Stop mind
    const stopRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/stop`, { method: "POST" });
    assert.equal(stopRes.status, 200);

    // Status should show stopped
    const stoppedRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}`);
    assert.equal(stoppedRes.status, 200);
    const stoppedStatus = (await stoppedRes.json()) as { status: string };
    assert.equal(stoppedStatus.status, "stopped");
  });

  it("avatar upload: resized to webp, served with ETag, revalidates with 304", async () => {
    const sharp = (await import("sharp")).default;
    const bigPng = await sharp({
      create: { width: 512, height: 512, channels: 3, background: { r: 40, g: 40, b: 200 } },
    })
      .png()
      .toBuffer();

    const form = new FormData();
    form.append("file", new File([new Uint8Array(bigPng)], "big.png", { type: "image/png" }));
    const uploadRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/avatar`, {
      method: "POST",
      body: form,
    });
    const uploadText = await uploadRes.text();
    assert.equal(uploadRes.status, 200, `Upload failed: ${uploadText}`);
    const uploaded = JSON.parse(uploadText) as { avatar: string };
    assert.equal(uploaded.avatar, "avatar.webp");

    const getRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/avatar`);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get("content-type"), "image/webp");
    const etag = getRes.headers.get("etag");
    assert.ok(etag, "avatar response should carry an ETag");
    const body = new Uint8Array(await getRes.arrayBuffer());
    const meta = await sharp(Buffer.from(body)).metadata();
    assert.equal(meta.format, "webp");
    assert.equal(meta.width, 256);
    assert.equal(meta.height, 256);

    const revalidateRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/avatar`, {
      headers: { "If-None-Match": etag },
    });
    assert.equal(revalidateRes.status, 304);

    // By username — what `volute chat avatar` asks — follows through to the same image.
    const byName = await daemonRequest(`/api/v1/auth/users/${TEST_MIND}/avatar`);
    assert.equal(byName.status, 200);
    assert.equal(byName.headers.get("content-type"), "image/webp");
    assert.deepEqual(new Uint8Array(await byName.arrayBuffer()), body);
  });

  it("GET /:name/delivery/pending previews gated messages and clears once released", async () => {
    const db = await getDb();
    // The daemon and this test share volute.db, so directly seeding gated rows is a
    // deterministic way to exercise the pending-preview API without a real gating race.
    await db.insert(deliveryQueue).values([
      {
        mind: TEST_MIND,
        thread: "main",
        channel: "slack:random",
        sender: "zoe",
        status: "gated",
        payload: JSON.stringify({
          channel: "slack:random",
          sender: "zoe",
          content: "first held message",
        }),
      },
      {
        mind: TEST_MIND,
        thread: "main",
        channel: "slack:random",
        sender: "amp",
        status: "gated",
        payload: JSON.stringify({
          channel: "slack:random",
          sender: "amp",
          content: "second held message",
        }),
      },
    ]);

    const res = await daemonRequest(`/api/v1/minds/${TEST_MIND}/delivery/pending`);
    assert.equal(res.status, 200);
    const pending = (await res.json()) as Array<{
      channel: string;
      count: number;
      preview: string;
    }>;
    const entry = pending.find((p) => p.channel === "slack:random");
    assert.ok(entry, "gated channel should appear in pending preview");
    assert.equal(entry.count, 2);
    assert.match(entry.preview, /held message/);

    // Releasing (delivering) the gated rows clears them from the preview.
    await db.delete(deliveryQueue).where(eq(deliveryQueue.mind, TEST_MIND));
    const res2 = await daemonRequest(`/api/v1/minds/${TEST_MIND}/delivery/pending`);
    const pending2 = (await res2.json()) as Array<{ channel: string }>;
    assert.ok(
      !pending2.find((p) => p.channel === "slack:random"),
      "released messages should no longer be pending",
    );
  });

  it("minds persist running state across daemon restart", async () => {
    // Start mind
    const startRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/start`, { method: "POST" });
    assert.ok(
      startRes.status === 200 || startRes.status === 409,
      `Start: expected 200 or 409, got ${startRes.status}`,
    );

    // Verify running
    const statusRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}`);
    const status = (await statusRes.json()) as { status: string };
    assert.ok(
      status.status === "running" || status.status === "starting",
      `Expected running/starting, got ${status.status}`,
    );

    // Kill daemon via SIGTERM (simulates `volute down`)
    daemon.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      daemon.on("exit", () => resolve());
      setTimeout(() => {
        try {
          daemon.kill("SIGKILL");
        } catch {}
        resolve();
      }, 5000);
    });

    // Registry should still show running: true
    const entry = await findMind(TEST_MIND);
    assert.ok(entry, "Mind should still be in registry");
    assert.equal(entry.running, true, "Mind should still be marked as running in registry");

    // Start a new daemon
    daemon = spawn(
      "npx",
      ["tsx", "packages/daemon/src/daemon.ts", "--port", String(PORT), "--foreground"],
      {
        cwd: process.cwd(),
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...cleanEnv, VOLUTE_DAEMON_TOKEN: TOKEN, VOLUTE_BASE_PORT: String(MIND_BASE_PORT) },
      },
    );
    daemon.stderr?.on("data", (data: Buffer) => {
      process.stderr.write(`[daemon] ${data}`);
    });

    await waitForHealth();

    // Mind should be auto-restored by the new daemon
    const deadline = Date.now() + 30000;
    let restored = false;
    while (Date.now() < deadline) {
      const res = await daemonRequest(`/api/v1/minds/${TEST_MIND}`);
      const s = (await res.json()) as { status: string };
      if (s.status === "running") {
        restored = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.ok(restored, "Mind should be auto-restored after daemon restart");

    // Stop mind for subsequent tests
    await daemonRequest(`/api/v1/minds/${TEST_MIND}/stop`, { method: "POST" });
  });

  it("stopped minds stay stopped across daemon restart", async () => {
    // Mind should be stopped from the previous test — verify
    const statusRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}`);
    const status = (await statusRes.json()) as { status: string };
    assert.equal(status.status, "stopped", "Mind should be stopped before this test");

    // Verify registry shows running: false
    const entryBefore = await findMind(TEST_MIND);
    assert.ok(entryBefore, "Mind should be in registry");
    assert.equal(entryBefore.running, false, "Mind should be marked as not running in registry");

    // Kill daemon via SIGTERM
    daemon.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      daemon.on("exit", () => resolve());
      setTimeout(() => {
        try {
          daemon.kill("SIGKILL");
        } catch {}
        resolve();
      }, 5000);
    });

    // Registry should still show running: false
    const entryAfter = await findMind(TEST_MIND);
    assert.ok(entryAfter, "Mind should still be in registry");
    assert.equal(entryAfter.running, false, "Stopped mind should remain not running in registry");

    // Start a new daemon
    daemon = spawn(
      "npx",
      ["tsx", "packages/daemon/src/daemon.ts", "--port", String(PORT), "--foreground"],
      {
        cwd: process.cwd(),
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...cleanEnv, VOLUTE_DAEMON_TOKEN: TOKEN, VOLUTE_BASE_PORT: String(MIND_BASE_PORT) },
      },
    );
    daemon.stderr?.on("data", (data: Buffer) => {
      process.stderr.write(`[daemon] ${data}`);
    });

    await waitForHealth();

    // Mind should still be stopped — not auto-started
    const restoredRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}`);
    const restoredStatus = (await restoredRes.json()) as { status: string };
    assert.equal(
      restoredStatus.status,
      "stopped",
      "Stopped mind should not be auto-started after daemon restart",
    );
  });

  it("durable API tokens still authenticate across a daemon restart", async () => {
    // The in-memory native-mind token map is empty after a restart, so only a
    // DB-backed api_tokens credential can survive this. This is the load-bearing
    // assertion for durable tokens.
    const mindUser = await getUserByUsername(TEST_MIND);
    assert.ok(mindUser, "test mind should have a user record");

    const issueRes = await daemonRequest(`/api/v1/auth/users/${mindUser.id}/tokens`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ label: "e2e-restart" }),
    });
    assert.equal(issueRes.status, 201, `issue: ${await issueRes.clone().text()}`);
    const { id: tokenId, token } = (await issueRes.json()) as { id: number; token: string };
    assert.ok(token.startsWith("vmt_"), `expected vmt_ prefix, got ${token.slice(0, 8)}...`);

    const tokenRequest = (path: string, options?: RequestInit) =>
      fetch(`${BASE_URL}${path}`, {
        ...options,
        headers: { ...options?.headers, Authorization: `Bearer ${token}`, Origin: BASE_URL },
      });

    // Authenticates before the restart (requireSelf route, as the mind itself).
    const before = await tokenRequest(`/api/v1/minds/${TEST_MIND}/sleep`);
    assert.equal(before.status, 200, `before restart: ${await before.clone().text()}`);

    // Restart the daemon (SIGTERM, as `volute down` does), then bring it back.
    daemon.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      daemon.on("exit", () => resolve());
      setTimeout(() => {
        try {
          daemon.kill("SIGKILL");
        } catch {}
        resolve();
      }, 5000);
    });

    daemon = spawn(
      "npx",
      ["tsx", "packages/daemon/src/daemon.ts", "--port", String(PORT), "--foreground"],
      {
        cwd: process.cwd(),
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...cleanEnv, VOLUTE_DAEMON_TOKEN: TOKEN, VOLUTE_BASE_PORT: String(MIND_BASE_PORT) },
      },
    );
    daemon.stderr?.on("data", (data: Buffer) => {
      process.stderr.write(`[daemon] ${data}`);
    });
    await waitForHealth();

    // The whole point: the same token still authenticates against a fresh process.
    const after = await tokenRequest(`/api/v1/minds/${TEST_MIND}/sleep`);
    assert.equal(after.status, 200, `after restart: ${await after.clone().text()}`);

    // And revocation still takes effect against the new daemon.
    const del = await daemonRequest(`/api/v1/auth/users/${mindUser.id}/tokens/${tokenId}`, {
      method: "DELETE",
    });
    assert.equal(del.status, 200, `revoke: ${await del.clone().text()}`);
    const revoked = await tokenRequest(`/api/v1/minds/${TEST_MIND}/sleep`);
    assert.equal(revoked.status, 401, "revoked token must not authenticate");
  });

  it("crash recovery: daemon restarts a mind whose process dies", { timeout: 60000 }, async () => {
    const entry = await findMind(TEST_MIND);
    assert.ok(entry, "test mind should be registered");

    const startRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/start`, { method: "POST" });
    assert.ok(
      startRes.status === 200 || startRes.status === 409,
      `Start: expected 200 or 409, got ${startRes.status} ${await startRes.clone().text()}`,
    );
    await waitForMindRunning();

    // Kill the mind's server process out from under the daemon.
    const oldPid = await waitForListeningPid(entry.port, 15000);
    process.kill(oldPid, "SIGKILL");

    // Crash recovery has a 3s first-attempt backoff, then respawns via tsx.
    const newPid = await waitForListeningPid(entry.port, 30000, oldPid);
    assert.notEqual(newPid, oldPid, "a new process should be listening after crash recovery");

    await waitForMindRunning();

    await daemonRequest(`/api/v1/minds/${TEST_MIND}/stop`, { method: "POST" });
  });

  it("variants: split creates a worktree variant, merge folds it back into the parent", {
    timeout: 300000,
  }, async () => {
    await ensureTestMind();
    const parentDir = mindDir(TEST_MIND);

    // Split: create the variant without starting its server.
    const createRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/variants`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "e2e-var", noStart: true }),
    });
    assert.equal(createRes.status, 200, `Split: ${await createRes.clone().text()}`);
    const created = (await createRes.json()) as {
      ok: boolean;
      variant: { name: string; branch: string; path: string; port: number };
    };
    assert.equal(created.ok, true);
    assert.ok(existsSync(created.variant.path), "variant worktree should exist");

    // Variant is registered with the parent.
    const listRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/variants`);
    assert.equal(listRes.status, 200);
    const variants = (await listRes.json()) as { name: string }[];
    assert.ok(
      variants.some((v) => v.name === "e2e-var"),
      `expected e2e-var in ${JSON.stringify(variants)}`,
    );

    // The variant does some work: a new tracked file in src/.
    // (Merge auto-commits uncommitted worktree changes; src/ is always tracked.)
    writeFileSync(
      resolve(created.variant.path, "src", "e2e-merge-marker.ts"),
      'export const marker = "e2e";\n',
    );

    // Both minds diverge their living memory. On a plain merge these conflict;
    // the join must instead keep the parent's copy and narrate the variant's
    // (#440). The endpoint auto-commits both worktrees before merging.
    writeFileSync(resolve(parentDir, "home", "MEMORY.md"), "parent's own memory\n");
    writeFileSync(
      resolve(created.variant.path, "home", "MEMORY.md"),
      "variant's divergent memory\n",
    );

    // The variant leaves a parting note. The server isn't running (noStart), so
    // the join can't run a live farewell turn — but a note already on disk is
    // still surfaced into the merge context the parent receives.
    const farewellText = "e2e-farewell: I explored the margins and found nothing but stars.";
    mkdirSync(resolve(created.variant.path, ".mind"), { recursive: true });
    writeFileSync(resolve(created.variant.path, ".mind", "farewell.md"), `${farewellText}\n`);

    // Join: merge the variant back. skipVerify avoids booting a verification server.
    const mergeRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/variants/e2e-var/merge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ skipVerify: true, summary: "e2e merge test" }),
    });
    assert.equal(mergeRes.status, 200, `Merge: ${await mergeRes.clone().text()}`);
    const mergeBody = (await mergeRes.json()) as { ok: boolean; warning?: string };
    assert.equal(mergeBody.ok, true);
    assert.equal(mergeBody.warning, undefined, `merge reported a warning: ${mergeBody.warning}`);

    // The variant's change landed in the parent working tree.
    assert.ok(
      existsSync(resolve(parentDir, "src", "e2e-merge-marker.ts")),
      "merged file should exist in the parent src/",
    );

    // The parent kept its own MEMORY.md; the variant's divergent memory was not
    // spliced in (it rides along as narrated context instead).
    assert.equal(
      readFileSync(resolve(parentDir, "home", "MEMORY.md"), "utf-8"),
      "parent's own memory\n",
      "parent should keep its own MEMORY.md after the join",
    );

    // The parting note reached the merged parent as part of its merge context. The merge
    // context is a system event, so it lands as an `event` row — not an `inbound` message.
    // It came from the environment, not from a person, and there is no one to reply to.
    const db = await getDb();
    const history = await db
      .select()
      .from(mindHistory)
      .where(and(eq(mindHistory.mind, TEST_MIND), eq(mindHistory.type, "event")));
    assert.ok(
      history.some((h) => h.content?.includes(farewellText)),
      "parent's merge context should include the variant's parting note",
    );

    // The variant is cleaned up: gone from registry and disk.
    assert.ok(!(await findMind("e2e-var")), "variant should be removed from the registry");
    assert.ok(!existsSync(created.variant.path), "variant worktree should be removed");

    // Merge restarts the parent — wait for it, then stop it for subsequent tests.
    await waitForMindRunning(60000);
    await daemonRequest(`/api/v1/minds/${TEST_MIND}/stop`, { method: "POST" });
  });

  it("variants: a merge conflict aborts cleanly and leaves the variant joinable", {
    timeout: 300000,
  }, async () => {
    await ensureTestMind();
    const parentDir = mindDir(TEST_MIND);

    // Split without starting its server.
    const createRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/variants`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "e2e-conflict-var", noStart: true }),
    });
    assert.equal(createRes.status, 200, `Split: ${await createRes.clone().text()}`);
    const created = (await createRes.json()) as { variant: { path: string } };

    const gitCommit = (cwd: string, file: string, content: string, msg: string) => {
      writeFileSync(resolve(cwd, file), content);
      execFileSync(
        "git",
        ["-c", "user.name=e2e", "-c", "user.email=e2e@test", "commit", "-am", msg],
        {
          cwd,
          env: cleanEnv,
        },
      );
    };

    // Conflicting edits to the same tracked, non-excluded file in both parent and
    // variant. SOUL.md is identity but not memory/journal, so #440 does NOT
    // exclude it — a real conflict here must still surface (unlike MEMORY.md,
    // which now merges cleanly and is covered by the happy-path test above).
    const conflictFile = "home/SOUL.md";
    gitCommit(parentDir, conflictFile, "parent version of soul\n", "parent conflict edit");
    gitCommit(
      created.variant.path,
      conflictFile,
      "variant version of soul\n",
      "variant conflict edit",
    );

    // Join must fail with a structured conflict error naming the file.
    const mergeRes = await daemonRequest(
      `/api/v1/minds/${TEST_MIND}/variants/e2e-conflict-var/merge`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ skipVerify: true }),
      },
    );
    assert.equal(mergeRes.status, 500, `Merge should fail: ${await mergeRes.clone().text()}`);
    const mergeBody = (await mergeRes.json()) as { error: string; conflicts: string[] };
    assert.ok(
      mergeBody.conflicts.includes(conflictFile),
      `expected ${conflictFile} in conflicts: ${JSON.stringify(mergeBody.conflicts)}`,
    );

    // Parent worktree is restored: no in-progress merge, working tree clean.
    assert.ok(
      !existsSync(resolve(parentDir, ".git", "MERGE_HEAD")),
      "parent should not be left mid-merge",
    );
    const porcelain = execFileSync("git", ["status", "--porcelain"], {
      cwd: parentDir,
      encoding: "utf-8",
    }).trim();
    assert.equal(porcelain, "", `parent worktree should be clean, got: ${porcelain}`);

    // The variant survives and is still joinable.
    assert.ok(await findMind("e2e-conflict-var"), "variant should still be registered");
    assert.ok(existsSync(created.variant.path), "variant worktree should still exist");

    // The failed join must not leave root-owned files in the parent dir. Under
    // real user isolation the merge git ops (run as the daemon) would otherwise
    // orphan the parent's identity files as root:root, locking the parent mind
    // out of its own home dir. (This harness runs the daemon as the test user, so this is
    // a regression tripwire; the ownership-restore path itself is unit-tested in
    // variant-join-isolation.test.ts.)
    if (process.getuid && process.getuid() !== 0) {
      const rootOwned: string[] = [];
      const walk = (dir: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.name === "node_modules" || entry.name === ".git") continue;
          const full = resolve(dir, entry.name);
          if (statSync(full).uid === 0) rootOwned.push(full);
          if (entry.isDirectory()) walk(full);
        }
      };
      walk(parentDir);
      assert.equal(rootOwned.length, 0, `parent dir has root-owned files: ${rootOwned.join(", ")}`);
    }

    // Standalone delete — the "Discard" action the web dashboard now exposes.
    // The variant is removed from the registry and disk. Doubles as cleanup so
    // later tests aren't affected.
    const deleteRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/variants/e2e-conflict-var`, {
      method: "DELETE",
    });
    assert.equal(deleteRes.status, 200, `Delete: ${await deleteRes.clone().text()}`);
    assert.ok(
      !(await findMind("e2e-conflict-var")),
      "deleted variant should be gone from the registry",
    );
    assert.ok(!existsSync(created.variant.path), "deleted variant worktree should be removed");
  });

  it("variants: a failed split rolls back its worktree/branch and frees the name", {
    timeout: 300000,
  }, async () => {
    await ensureTestMind();
    const parentDir = mindDir(TEST_MIND);
    const parent = await findMind(TEST_MIND);
    assert.ok(parent, "test mind should be registered");

    // Force a failure AFTER the worktree + npm install: registering the variant with
    // the parent's already-used port trips the unique-port constraint (addVariant's
    // upsert only reconciles the name), so the handler must roll back.
    const branch = "e2e-rollback-var";
    const variantPath = resolve(parentDir, ".variants", branch);
    const failRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/variants`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: branch, port: parent.port, noStart: true }),
    });
    assert.equal(failRes.status, 500, `Split should fail: ${await failRes.clone().text()}`);
    const failBody = (await failRes.json()) as { error: string };
    assert.match(failBody.error, /register variant/i);

    // Rollback removed the worktree, deleted the branch, and left no registry row —
    // so the name is free to retry.
    assert.ok(!existsSync(variantPath), "worktree should be rolled back");
    assert.ok(!(await findMind(branch)), "no registry row should remain");
    const branchList = execFileSync("git", ["branch", "--list", branch], {
      cwd: parentDir,
      encoding: "utf-8",
    }).trim();
    assert.equal(branchList, "", `branch should be deleted, got: ${branchList}`);

    // A retry with the same name now succeeds.
    const retryRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/variants`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: branch, noStart: true }),
    });
    assert.equal(retryRes.status, 200, `Retry split: ${await retryRes.clone().text()}`);
    assert.ok(existsSync(variantPath), "retry should recreate the worktree");
    assert.ok(await findMind(branch), "retry should register the variant");

    await daemonRequest(`/api/v1/minds/${TEST_MIND}/variants/${branch}`, { method: "DELETE" });
  });

  // ── Bridge & Chat Integration Tests ──

  /** Ensure the test mind exists in the registry (creates via API if not). */
  async function ensureTestMind(): Promise<void> {
    const statusRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}`);
    if (statusRes.status === 200) return; // already exists

    const createRes = await daemonRequest("/api/v1/minds", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: TEST_MIND }),
    });
    assert.ok(
      createRes.status === 200 || createRes.status === 201 || createRes.status === 409,
      `Failed to create test mind: ${createRes.status} ${await createRes.text()}`,
    );
  }

  // A real (brain) second participant. A conversation needs at least two distinct
  // members (see conversations POST guard); the daemon-token path does not add the
  // caller, and participantNames:[TEST_MIND] alone dedupes to just the mind user.
  // This mirrors how the web UI creates a conversation: a person plus the mind.
  // Each test uses a distinct brain so its DM is new (DM reuse would return 200,
  // not the 201 these tests assert).
  async function ensureBrainParticipant(suffix: string): Promise<string> {
    const username = `e2e-brain-${suffix}`;
    let user = await getUserByUsername(username);
    if (!user) {
      user = await createUser(username, "e2e-brain-pass");
      await approveUser(user.id);
    }
    return username;
  }

  it("volute channels: create, list, invite mind, members", async () => {
    await ensureTestMind();

    // Create a channel
    const createRes = await daemonRequest("/api/v1/channels", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "test-bridge-channel" }),
    });
    assert.equal(createRes.status, 201, `Create: ${await createRes.clone().text()}`);
    const created = (await createRes.json()) as { id: string; name: string };
    assert.ok(created.id);

    // List channels — should include the new one
    const listRes = await daemonRequest("/api/v1/channels");
    assert.equal(listRes.status, 200);
    const channels = (await listRes.json()) as { channel_name: string; id: string }[];
    assert.ok(channels.some((ch) => ch.channel_name === "test-bridge-channel"));

    // Invite the test mind to the channel
    const inviteRes = await daemonRequest("/api/v1/channels/test-bridge-channel/invite", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: TEST_MIND }),
    });
    assert.equal(inviteRes.status, 200, `Invite: ${await inviteRes.clone().text()}`);

    // List members — should include the mind
    const membersRes = await daemonRequest("/api/v1/channels/test-bridge-channel/members");
    assert.equal(membersRes.status, 200);
    const members = (await membersRes.json()) as { username: string }[];
    assert.ok(
      members.some((m) => m.username === TEST_MIND),
      `Expected ${TEST_MIND} in members: ${JSON.stringify(members)}`,
    );
  });

  it("channel invite needs membership; changing settings needs ownership", async () => {
    // Admin creates a channel.
    const createRes = await daemonRequest("/api/v1/channels", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "e2e-authz-channel" }),
    });
    assert.equal(createRes.status, 201, `create: ${await createRes.clone().text()}`);

    // A mind principal that is NOT a member of the channel.
    const outsider = await getOrCreateMindUser("e2e-channel-outsider");
    const outsiderSession = await createSession(outsider.id);
    const asOutsider = (path: string, options?: RequestInit): Promise<Response> => {
      const headers = new Headers(options?.headers);
      headers.set("Authorization", `Bearer ${outsiderSession}`);
      headers.set("Origin", BASE_URL);
      return fetch(`${BASE_URL}${path}`, { ...options, headers });
    };

    // Non-member cannot change settings...
    const patchDenied = await asOutsider("/api/v1/channels/e2e-authz-channel", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ description: "hijacked" }),
    });
    assert.equal(patchDenied.status, 403, "non-member PATCH must be forbidden");

    // ...nor invite others.
    await getOrCreateMindUser("e2e-channel-invitee");
    const inviteDenied = await asOutsider("/api/v1/channels/e2e-authz-channel/invite", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "e2e-channel-invitee" }),
    });
    assert.equal(inviteDenied.status, 403, "non-member invite must be forbidden");

    // Joining makes the mind a member.
    const joinRes = await asOutsider("/api/v1/channels/e2e-authz-channel/join", { method: "POST" });
    assert.equal(joinRes.status, 200, `join: ${await joinRes.clone().text()}`);

    // Membership is enough to bring others in...
    const inviteOk = await asOutsider("/api/v1/channels/e2e-authz-channel/invite", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "e2e-channel-invitee" }),
    });
    assert.equal(inviteOk.status, 200, `member invite: ${await inviteOk.clone().text()}`);

    // ...but NOT to change the channel's settings. Only the creator (stamped "owner" when
    // they made it) or an admin may — otherwise a mind could lift a limit set to restrain it.
    const patchAsMember = await asOutsider("/api/v1/channels/e2e-authz-channel", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ description: "set by member" }),
    });
    assert.equal(patchAsMember.status, 403, "a member who didn't create the channel may not edit");

    // The admin who created it still can.
    const patchOk = await daemonRequest("/api/v1/channels/e2e-authz-channel", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ description: "set by creator" }),
    });
    assert.equal(patchOk.status, 200, `creator PATCH: ${await patchOk.clone().text()}`);
    const patched = (await patchOk.json()) as { settings?: { description?: string } };
    assert.equal(patched.settings?.description, "set by creator");
  });

  it("GET /:name/turn-context returns null when no extension has anything to say", async () => {
    await ensureTestMind();

    // Silence is the normal answer: the pre-prompt hook calls this every turn and
    // must get a cheap, well-formed `null` when nothing is around. An unrecognized
    // reason falls back to the smaller per-turn budget rather than erroring.
    for (const reason of ["turn", "wake", "nonsense-falls-back-to-turn"]) {
      const res = await daemonRequest(
        `/api/v1/minds/${TEST_MIND}/turn-context?reason=${encodeURIComponent(reason)}`,
      );
      assert.equal(res.status, 200, `reason=${reason}`);
      const body = (await res.json()) as { context: string | null };
      assert.equal(body.context, null, `reason=${reason} should yield no ambient context`);
    }
  });

  it("GET /:name/turn-context is mind-scoped: another mind gets 403, anonymous 401", async () => {
    await ensureTestMind();

    const anon = await fetch(`${BASE_URL}/api/v1/minds/${TEST_MIND}/turn-context`);
    assert.equal(anon.status, 401);

    // A different mind principal must not be able to read this mind's ambient context.
    const otherMind = await getOrCreateMindUser("e2e-turn-context-other");
    const otherSession = await createSession(otherMind.id);
    const headers = new Headers();
    headers.set("Authorization", `Bearer ${otherSession}`);
    headers.set("Origin", BASE_URL);
    const res = await fetch(`${BASE_URL}/api/v1/minds/${TEST_MIND}/turn-context`, { headers });
    assert.equal(res.status, 403);
  });

  it("GET /api/v1/minds withholds port/dir from non-privileged (mind) callers (#503)", async () => {
    await ensureTestMind();

    // A mind principal (untrusted): resolves to a role:"user", user_type:"mind" account.
    const mindUser = await getOrCreateMindUser("e2e-authz-mind-503");
    const mindSession = await createSession(mindUser.id);
    const asMind = (path: string): Promise<Response> => {
      const headers = new Headers();
      headers.set("Authorization", `Bearer ${mindSession}`);
      headers.set("Origin", BASE_URL);
      return fetch(`${BASE_URL}${path}`, { headers });
    };

    // Registry internals that aid lateral movement / fs probing — must never
    // reach a mind token.
    const SENSITIVE = ["port", "dir", "branch", "template", "templateHash", "parent", "createdBy"];

    // List: a mind caller gets profile-level fields only.
    const mindList = await asMind("/api/v1/minds");
    assert.equal(mindList.status, 200);
    const minds = (await mindList.json()) as Record<string, unknown>[];
    const mine = minds.find((m) => m.name === TEST_MIND);
    assert.ok(mine, `expected ${TEST_MIND} in mind-facing list`);
    for (const f of SENSITIVE) {
      assert.ok(!(f in mine), `mind list leaked "${f}": ${JSON.stringify(mine)}`);
    }
    assert.ok("status" in mine && "channels" in mine, "reduced entry keeps profile/status fields");

    // Detail: same reduction, and no variants array (variant ports are internal).
    const mindDetail = await asMind(`/api/v1/minds/${TEST_MIND}`);
    assert.equal(mindDetail.status, 200);
    const detail = (await mindDetail.json()) as Record<string, unknown>;
    for (const f of [...SENSITIVE, "variants"]) {
      assert.ok(!(f in detail), `mind detail leaked "${f}": ${JSON.stringify(detail)}`);
    }
    // Positively lock the reduced contract: the profile-level fields the UI/CLI
    // consume must survive toPublicMind()'s hand-maintained allowlist. Only
    // always-present fields are asserted — displayName/description/avatar come
    // from an optional profile and JSON drops undefined-valued keys.
    for (const f of ["name", "status", "channels", "stage", "hasPages", "lastActiveAt"]) {
      assert.ok(f in detail, `reduced detail dropped "${f}": ${JSON.stringify(detail)}`);
    }

    // Admin (daemon token) still gets the full entry, including port.
    const adminList = await daemonRequest("/api/v1/minds");
    const adminMinds = (await adminList.json()) as Record<string, unknown>[];
    const adminMine = adminMinds.find((m) => m.name === TEST_MIND);
    assert.ok(
      adminMine && typeof adminMine.port === "number",
      "admin list must still include port",
    );

    const adminDetail = await daemonRequest(`/api/v1/minds/${TEST_MIND}`);
    const adminDetailBody = (await adminDetail.json()) as Record<string, unknown>;
    assert.equal(typeof adminDetailBody.port, "number", "admin detail must still include port");
    // The other half of the preserved behavior: admins keep the variants array
    // that minds are denied.
    assert.ok(
      Array.isArray(adminDetailBody.variants),
      "admin detail must still include variants array",
    );
  });

  it("a mind token can read the configured imagegen default model", async () => {
    // Regression: minds used to read the default from the requireAdmin
    // /imagegen/models route, 403, and silently fall back to a hardcoded model.
    // The admin's configured default never reached a mind.
    const mindUser = await getOrCreateMindUser("e2e-imagegen-default-mind");
    const mindSession = await createSession(mindUser.id);

    const DEFAULT = "replicate:e2e-owner/e2e-default-model";
    const setRes = await daemonRequest("/api/v1/system/imagegen/models", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ models: [DEFAULT], defaultModel: DEFAULT }),
    });
    assert.equal(setRes.status, 200, `admin set default: ${await setRes.clone().text()}`);

    // The admin-only route must still reject a mind token...
    const adminOnly = await fetch(`${BASE_URL}/api/v1/system/imagegen/models`, {
      headers: { Authorization: `Bearer ${mindSession}`, Origin: BASE_URL },
    });
    assert.equal(adminOnly.status, 403, "full models route stays admin-gated");

    // ...but the mind-callable default-model route returns the configured default.
    const asMind = await fetch(`${BASE_URL}/api/v1/system/imagegen/default-model`, {
      headers: { Authorization: `Bearer ${mindSession}`, Origin: BASE_URL },
    });
    assert.equal(asMind.status, 200, `mind default-model: ${await asMind.clone().text()}`);
    const body = (await asMind.json()) as { defaultModel?: string | null };
    assert.equal(body.defaultModel, DEFAULT, "mind must receive the admin's configured default");
  });

  it("imagegen jobs: mind starts a job, long-polls it, and 404s an unknown one", async () => {
    const mind = "e2e-imagegen-jobs-mind";
    const mindUser = await getOrCreateMindUser(mind);
    const mindSession = await createSession(mindUser.id);
    const asMind = (path: string, init?: RequestInit): Promise<Response> =>
      fetch(`${BASE_URL}${path}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${mindSession}`,
          Origin: BASE_URL,
          ...(init?.headers ?? {}),
        },
      });

    // Start a job with an unconfigured provider — generation fails fast (no
    // network), but the route must still accept the job and return an id.
    const start = await asMind(`/api/v1/minds/${mind}/imagegen/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "openai-codex:gpt-image-2",
        prompt: "a test image",
        filename: "e2e-test",
      }),
    });
    assert.equal(start.status, 202, `start job: ${await start.clone().text()}`);
    const { jobId } = (await start.json()) as { jobId: string };
    assert.ok(jobId, "job id returned");

    // Long-poll: the job settles to "error" (no credentials), and the daemon
    // returns as soon as it does rather than waiting the full window.
    const poll = await asMind(`/api/v1/minds/${mind}/imagegen/jobs/${jobId}?wait=10`);
    assert.equal(poll.status, 200, `poll job: ${await poll.clone().text()}`);
    const job = (await poll.json()) as { status: string; error?: string };
    assert.equal(job.status, "error", `expected error, got ${JSON.stringify(job)}`);

    // A job that doesn't exist 404s (the skill maps this to "re-run generate").
    const missing = await asMind(`/api/v1/minds/${mind}/imagegen/jobs/does-not-exist`);
    assert.equal(missing.status, 404, "unknown job must 404");

    // Another mind cannot reach this mind's job routes (requireSelf).
    const other = await getOrCreateMindUser("e2e-imagegen-jobs-outsider");
    const otherSession = await createSession(other.id);
    const cross = await fetch(`${BASE_URL}/api/v1/minds/${mind}/imagegen/jobs/${jobId}`, {
      headers: { Authorization: `Bearer ${otherSession}`, Origin: BASE_URL },
    });
    assert.equal(cross.status, 403, "another mind must not read this mind's job");
  });

  it("conversations: create, send message, read back", async () => {
    await ensureTestMind();
    const brain = await ensureBrainParticipant("convo");

    // Create a conversation between the test mind and a real second participant.
    const createRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/conversations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "e2e test conversation",
        participantNames: [TEST_MIND, brain],
      }),
    });
    assert.equal(createRes.status, 201, `Create conv: ${await createRes.clone().text()}`);
    const conv = (await createRes.json()) as { id: string };
    assert.ok(conv.id);

    // Send a message via the unified chat endpoint
    const chatRes = await daemonRequest("/api/v1/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        conversationId: conv.id,
        message: "hello from integration test",
        targetMind: TEST_MIND,
      }),
    });
    assert.equal(chatRes.status, 200, `Chat: ${await chatRes.clone().text()}`);

    // Read messages back
    const msgsRes = await daemonRequest(
      `/api/v1/minds/${TEST_MIND}/conversations/${conv.id}/messages`,
    );
    assert.equal(msgsRes.status, 200);
    const { items: messages } = (await msgsRes.json()) as {
      items: { content: { type: string; text?: string }[]; sender_name: string }[];
    };
    assert.ok(messages.length >= 1);
    const lastMsg = messages[messages.length - 1];
    const text = lastMsg.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("");
    assert.ok(text.includes("hello from integration test"), `Message text: ${text}`);
  });

  it("upgrade: rejects an unknown template with 400", async () => {
    await ensureTestMind();

    const res = await daemonRequest(`/api/v1/minds/${TEST_MIND}/upgrade`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ template: "../../evil" }),
    });
    assert.equal(res.status, 400, `Expected 400, got ${res.status} ${await res.clone().text()}`);
    const body = (await res.json()) as { error?: string };
    assert.match(body.error ?? "", /unknown template/i);

    // The bogus value must not have been written to the registry.
    const entry = await findMind(TEST_MIND);
    assert.notEqual(entry?.template, "../../evil");
  });

  it("upgrade: same-template upgrade merges, skips npm install, and restarts the mind", async () => {
    await ensureTestMind();
    const dir = mindDir(TEST_MIND);

    // npm install writes this on every run — an unchanged mtime proves the
    // dependencies-unchanged upgrade skipped the install entirely.
    const lockStamp = resolve(dir, "node_modules", ".package-lock.json");
    assert.ok(existsSync(lockStamp), "test mind should have node_modules installed");
    const mtimeBefore = statSync(lockStamp).mtimeMs;

    const res = await daemonRequest(`/api/v1/minds/${TEST_MIND}/upgrade`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200, `Upgrade failed: ${res.status} ${await res.clone().text()}`);
    const body = (await res.json()) as { ok?: boolean; conflicts?: boolean; warning?: string };
    assert.equal(body.ok, true, `Upgrade not ok: ${JSON.stringify(body)}`);
    assert.notEqual(body.conflicts, true, "same-template upgrade should not conflict");
    assert.equal(
      body.warning?.includes("restart failed") ?? false,
      false,
      `Upgrade restart failed: ${body.warning}`,
    );

    assert.equal(statSync(lockStamp).mtimeMs, mtimeBefore, "npm install should have been skipped");

    // The upgrade worktree and branch must be cleaned up.
    assert.ok(!existsSync(resolve(dir, ".variants", "upgrade")), "upgrade worktree left behind");

    // Upgrade restarts the mind; stop it so later tests see the usual state.
    const statusRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}`);
    const status = (await statusRes.json()) as { status?: string };
    assert.equal(status.status, "running", "mind should be running after upgrade");
    await daemonRequest(`/api/v1/minds/${TEST_MIND}/stop`, { method: "POST" });
  });

  it("upgrade: self-heals a stale orphaned upgrade worktree left by a prior run", async () => {
    await ensureTestMind();
    const dir = mindDir(TEST_MIND);
    const worktreeDir = resolve(dir, ".variants", "upgrade");

    // Manually recreate an orphan: a worktree + branch left behind exactly as a
    // daemon restart mid-upgrade would leave them, with no merge in progress.
    execFileSync("git", ["worktree", "add", "-b", "upgrade", worktreeDir], {
      cwd: dir,
      stdio: "pipe",
      env: cleanEnv,
    });
    assert.ok(existsSync(worktreeDir), "orphan worktree should exist before the upgrade call");

    // Previously this 409'd forever (#whorl) because nothing ever cleared the
    // orphan. It should now self-heal and complete the upgrade normally.
    const res = await daemonRequest(`/api/v1/minds/${TEST_MIND}/upgrade`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(
      res.status,
      200,
      `Upgrade should self-heal the orphan and proceed: ${res.status} ${await res.clone().text()}`,
    );
    const body = (await res.json()) as { ok?: boolean; conflicts?: boolean };
    assert.equal(body.ok, true, `Upgrade not ok: ${JSON.stringify(body)}`);
    assert.notEqual(body.conflicts, true, "self-healed upgrade should not conflict");

    assert.ok(
      !existsSync(worktreeDir),
      "upgrade worktree should be cleaned up after the self-healed upgrade",
    );

    // Upgrade restarts the mind; stop it so later tests see the usual state.
    await daemonRequest(`/api/v1/minds/${TEST_MIND}/stop`, { method: "POST" });
  });

  it("upgrade: a worktree genuinely mid-conflict-resolution still 409s (not treated as a stale orphan)", async () => {
    await ensureTestMind();
    const dir = mindDir(TEST_MIND);
    const worktreeDir = resolve(dir, ".variants", "upgrade");

    execFileSync("git", ["worktree", "add", "-b", "upgrade", worktreeDir], {
      cwd: dir,
      stdio: "pipe",
      env: cleanEnv,
    });

    // Simulate an unresolved merge by writing MERGE_HEAD into the worktree's
    // gitdir — the same technique runUpgrade/abortUpgrade use to detect it,
    // resolved via the worktree's `.git` file (`gitdir: <path>`).
    const gitFileContent = readFileSync(resolve(worktreeDir, ".git"), "utf-8").trim();
    const gitDir = gitFileContent.replace("gitdir: ", "");
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: dir,
      encoding: "utf-8",
      env: cleanEnv,
    }).trim();
    writeFileSync(resolve(gitDir, "MERGE_HEAD"), `${headSha}\n`);

    const res = await daemonRequest(`/api/v1/minds/${TEST_MIND}/upgrade`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(
      res.status,
      409,
      `Mid-resolution worktree should still 409: ${res.status} ${await res.clone().text()}`,
    );
    const body = (await res.json()) as { error?: string };
    assert.match(body.error ?? "", /already exists/i);
    assert.ok(existsSync(worktreeDir), "mid-resolution worktree should not be touched");

    // Clean up via abort so later tests see the usual state.
    const abortRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/upgrade`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ abort: true }),
    });
    assert.equal(
      abortRes.status,
      200,
      `Cleanup abort: ${abortRes.status} ${await abortRes.clone().text()}`,
    );
    assert.ok(!existsSync(worktreeDir), "worktree should be gone after abort");
  });

  it("auto-upgrade: a stale running mind is upgraded automatically on daemon startup", {
    timeout: 240000,
  }, async (t) => {
    await ensureTestMind();
    const dir = mindDir(TEST_MIND);
    const serverPath = resolve(dir, "src", "server.ts");
    const db = await getDb();

    // Snapshot state this test is about to mutate, so it can always be put back —
    // even if the test itself fails or times out partway through — rather than
    // leaking a marked-up server.ts / stale template_hash into later tests that
    // reuse this same mind (e.g. the last-known-good test).
    const originalSource = readFileSync(serverPath, "utf-8");
    const originalEntry = await findMind(TEST_MIND);
    const originalTemplateHash = originalEntry?.templateHash ?? null;
    t.after(async () => {
      writeFileSync(serverPath, originalSource);
      await db
        .update(minds)
        .set({ template_hash: originalTemplateHash })
        .where(eq(minds.name, TEST_MIND));
      // Restart (not just start): the marked-up src/ this test committed during
      // the merge is now the mind's git HEAD, so a plain revert of the working
      // tree alone leaves that commit behind. Last-known-good recovery restores
      // src/ from HEAD on a broken restart (see last-known-good.ts), so a later
      // test's rollback would resurrect the marker straight out of history. A
      // successful restart on this now-clean working tree makes the daemon call
      // commitSrcChanges() itself, advancing HEAD past the marker commit — the
      // same way a real successful restart establishes a new known-good baseline.
      await daemonRequest(`/api/v1/minds/${TEST_MIND}/restart`, { method: "POST" }).catch(() => {});
    });

    // Start the mind and wait for it to be running — the auto-upgrade pass must
    // see it as previously-running so it restarts the mind after the merge (the
    // "never call runUpgrade with restart:false on a running mind" footgun).
    const startRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/start`, { method: "POST" });
    assert.ok(
      startRes.status === 200 || startRes.status === 409,
      `Start: expected 200 or 409, got ${startRes.status}`,
    );
    await waitForMindRunning();

    // Make the mind stale: drift its on-disk template copy AND clear the stored
    // template_hash — isTemplateStale's fast path trusts a matching stored hash,
    // so a stale hash left in place would mask the on-disk drift.
    const marker = "// auto-upgrade-e2e-marker\n";
    writeFileSync(serverPath, `${originalSource}${marker}`);
    await db.update(minds).set({ template_hash: null }).where(eq(minds.name, TEST_MIND));

    // Restart the daemon (simulates `volute down && volute up`) so the
    // post-startup auto-upgrade pass runs fresh. `daemon.kill()`/`.on("exit")`
    // target the `npx` process this test spawned, but `npx tsx ...` hands off
    // to `tsx` as a distinct child — npx exiting doesn't guarantee the actual
    // daemon (and its listening socket) is gone yet. Give shutdown a generous
    // budget for CI load, then wait for the daemon's own port to actually free
    // before spawning the replacement; otherwise the new daemon's own bind can
    // fail with EADDRINUSE ("port already in use") and exit immediately, and
    // the mind never gets auto-upgraded. (The mind's own port doesn't need the
    // same care — manager.startMind() already self-heals a stale process
    // holding a mind's port before starting it.)
    daemon.kill("SIGTERM");
    await new Promise<void>((res) => {
      daemon.on("exit", () => res());
      setTimeout(() => {
        try {
          daemon.kill("SIGKILL");
        } catch {}
        res();
      }, 20000);
    });
    await waitForPortFree(PORT, 20000);

    daemon = spawn(
      "npx",
      ["tsx", "packages/daemon/src/daemon.ts", "--port", String(PORT), "--foreground"],
      {
        cwd: process.cwd(),
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...cleanEnv,
          VOLUTE_DAEMON_TOKEN: TOKEN,
          VOLUTE_BASE_PORT: String(MIND_BASE_PORT),
        },
      },
    );
    daemon.stderr?.on("data", (data: Buffer) => {
      process.stderr.write(`[daemon] ${data}`);
    });

    await waitForHealth();

    // Poll until the auto-upgrade pass has merged the template update and
    // restarted the mind.
    const deadline = Date.now() + 120000;
    let upgraded = false;
    let lastStatus: { status?: string; templateStale?: boolean } = {};
    while (Date.now() < deadline) {
      const res = await daemonRequest(`/api/v1/minds/${TEST_MIND}`);
      lastStatus = (await res.json()) as { status?: string; templateStale?: boolean };
      if (lastStatus.status === "running" && lastStatus.templateStale === false) {
        upgraded = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    assert.ok(
      upgraded,
      `mind should be auto-upgraded and running within budget; last status: ${JSON.stringify(lastStatus)}`,
    );

    // The merge must preserve local drift rather than overwrite it.
    const finalContent = readFileSync(serverPath, "utf-8");
    assert.ok(
      finalContent.includes(marker.trim()),
      "auto-upgrade should merge, not overwrite, the mind's local changes",
    );

    // Stop the mind so later tests see the usual state.
    await daemonRequest(`/api/v1/minds/${TEST_MIND}/stop`, { method: "POST" });
  });

  it("unified chat: send via /api/v1/chat", async () => {
    await ensureTestMind();
    const brain = await ensureBrainParticipant("unified");

    // Create a conversation first (mind + a real second participant)
    const createRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/conversations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "unified chat test",
        participantNames: [TEST_MIND, brain],
      }),
    });
    assert.equal(createRes.status, 201, `Create: ${await createRes.clone().text()}`);
    const conv = (await createRes.json()) as { id: string };

    // Send via unified endpoint
    const chatRes = await daemonRequest("/api/v1/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        conversationId: conv.id,
        message: "unified endpoint test",
      }),
    });
    assert.equal(chatRes.status, 200, `Unified chat: ${await chatRes.clone().text()}`);

    // Read it back
    const msgsRes = await daemonRequest(
      `/api/v1/minds/${TEST_MIND}/conversations/${conv.id}/messages`,
    );
    assert.equal(msgsRes.status, 200);
    const { items: messages } = (await msgsRes.json()) as {
      items: { content: { type: string; text?: string }[] }[];
    };
    assert.ok(messages.length >= 1);
  });

  it("spend cap: an over-cap install holds deliveries, and releasing the cap delivers them", {
    timeout: 120000,
  }, async () => {
    // The one thing the unit tests structurally cannot cover: that the daemon actually
    // wires `SpendBudget.holdFor` into `DeliveryManager`. Every unit test here stays green
    // if that one call in daemon.ts is deleted, and no mind is ever held — which is exactly
    // the "the code exists but nothing calls it" failure this PR was written to end.
    await ensureTestMind();
    await daemonRequest(`/api/v1/minds/${TEST_MIND}/start`, { method: "POST" });
    await waitForMindRunning();
    const db = await getDb();
    await db.delete(deliveryQueue).where(eq(deliveryQueue.mind, TEST_MIND));

    const setCap = (systemSpendCapPerDay: number | null) =>
      daemonRequest("/api/v1/system/limits", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ systemSpendCapPerDay }),
      });

    // A cap so small that any priced turn blows straight past it.
    assert.equal((await setCap(0.000001)).status, 200);
    try {
      // One priced turn: haiku output is $5/M, so 1000 output tokens is $0.005.
      const usageRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          // Deliberately session-less: `handleMindEvent` only records the exceeded notice
          // for a session, and that notice is an immediate event, which runs a turn — whose
          // session activity then leaks into a later test asserting this mind has none. The
          // cap still trips; the notice itself is covered thoroughly in unit tests.
          type: "usage",
          metadata: {
            input_tokens: 0,
            output_tokens: 1000,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            model: "anthropic:claude-haiku-4-5",
          },
        }),
      });
      assert.equal(usageRes.status, 200, `usage: ${await usageRes.clone().text()}`);

      const brain = await ensureBrainParticipant("spend-hold");
      const chatRes = await daemonRequest("/api/v1/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetMind: TEST_MIND, sender: brain, message: "are you there" }),
      });
      assert.equal(chatRes.status, 200, `chat: ${await chatRes.clone().text()}`);

      // Give a delivery that was going to happen time to happen.
      await new Promise((r) => setTimeout(r, 3000));
      const rows = await db
        .select()
        .from(deliveryQueue)
        .where(and(eq(deliveryQueue.mind, TEST_MIND), eq(deliveryQueue.status, "held")));
      assert.equal(rows.length, 1, "the message is kept while the install is over its cap");
      assert.equal(rows[0].status, "held", "held rows leave the sweep for the release path");
      assert.equal(rows[0].attempts, 0, "a hold is not a delivery failure");
      assert.equal(rows[0].next_attempt_at, null, "and sets no backoff");
      const payload = JSON.parse(rows[0].payload) as { held?: { scope: string } };
      assert.equal(payload.held?.scope, "system", "stamped with which cap held it");
    } finally {
      assert.equal((await setCap(null)).status, 200);
    }

    // Clearing the cap releases it: the row is delivered and dropped.
    const deadline = Date.now() + 45000;
    let left = 1;
    while (Date.now() < deadline) {
      left = (await db.select().from(deliveryQueue).where(eq(deliveryQueue.mind, TEST_MIND)))
        .length;
      if (left === 0) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.equal(left, 0, "clearing the cap releases the held message");

    // Leave the mind as this test found it. Starting it — and delivering to it — produces
    // turn/summary rows that a later test reads as cross-session activity while asserting
    // there is none; the mind was stopped for that stretch before this test existed.
    await daemonRequest(`/api/v1/minds/${TEST_MIND}/stop`, { method: "POST" });
    const { mindHistory, summaries, systemEvents, turns } = await import(
      "../packages/daemon/src/lib/schema.js"
    );
    await db.delete(turns).where(eq(turns.mind, TEST_MIND));
    await db.delete(summaries).where(eq(summaries.mind, TEST_MIND));
    await db.delete(mindHistory).where(eq(mindHistory.mind, TEST_MIND));
    await db.delete(systemEvents).where(eq(systemEvents.mind, TEST_MIND));
    await db.delete(deliveryQueue).where(eq(deliveryQueue.mind, TEST_MIND));
  });

  it("spirit availability: DM to a stopped spirit starts it on demand (#434)", {
    timeout: 240000,
  }, async () => {
    // Poll the spirit's status; it's created (npm install) + started at daemon boot.
    async function spiritStatus(): Promise<string | null> {
      const res = await daemonRequest("/api/v1/minds/volute");
      if (!res.ok) return null;
      return ((await res.json()) as { status: string }).status;
    }
    async function waitForSpirit(want: string[], timeoutMs: number): Promise<string | null> {
      const deadline = Date.now() + timeoutMs;
      let last: string | null = null;
      while (Date.now() < deadline) {
        last = await spiritStatus();
        if (last && want.includes(last)) return last;
        await new Promise((r) => setTimeout(r, 1000));
      }
      return last;
    }

    const booted = await waitForSpirit(["running"], 180000);
    assert.equal(booted, "running", `spirit should be running after daemon boot, got ${booted}`);

    // Stop the spirit — the pre-#434 silent-cliff state.
    const stopRes = await daemonRequest("/api/v1/minds/volute/stop", { method: "POST" });
    assert.equal(stopRes.status, 200, `Stop spirit: ${await stopRes.clone().text()}`);

    // A DM to the stopped spirit starts it on demand and reports "waking".
    const chatRes = await daemonRequest("/api/v1/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        targetMind: "volute",
        sender: "e2e-human",
        message: "hello, are you there?",
      }),
    });
    assert.equal(chatRes.status, 200, `Chat: ${await chatRes.clone().text()}`);
    const chatBody = (await chatRes.json()) as { spirit?: string };
    assert.equal(chatBody.spirit, "waking", "send to a stopped spirit should report waking");

    // The spirit process is up again (the send itself started it).
    const after = await waitForSpirit(["running"], 30000);
    assert.equal(after, "running", `spirit should be running after on-demand start, got ${after}`);
  });

  it("last-known-good: recovers when a self-edit to src/ breaks startup", {
    timeout: 90000,
  }, async () => {
    await ensureTestMind();
    const dir = mindDir(TEST_MIND);

    // Deps are installed by the "mind lifecycle" test; install as a fallback if missing.
    if (!existsSync(resolve(dir, "node_modules"))) {
      execFileSync("npm", ["install"], { cwd: dir, stdio: "pipe", timeout: 60000, env: cleanEnv });
      await waitForHealth();
    }

    // Make sure the mind is running on good code.
    const startRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/start`, { method: "POST" });
    assert.ok(
      startRes.status === 200 || startRes.status === 409,
      `Start: expected 200 or 409, got ${startRes.status} ${await startRes.clone().text()}`,
    );

    const serverPath = resolve(dir, "src", "server.ts");
    const goodSource = readFileSync(serverPath, "utf-8");

    // The mind edits its own server source and breaks it (uncommitted, as a real self-edit
    // would be — the auto-commit hook only tracks home/).
    writeFileSync(serverPath, `${goodSource}\nthis is not valid typescript !!! (((\n`);

    // Restart: the daemon should detect the broken startup, park the change, restore the
    // last known-good src/, and come back up rather than dying.
    const restartRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/restart`, {
      method: "POST",
    });
    assert.equal(
      restartRes.status,
      200,
      `Restart: ${restartRes.status} ${await restartRes.clone().text()}`,
    );
    const body = (await restartRes.json()) as { recovered?: boolean; brokenBranch?: string };
    assert.equal(body.recovered, true, "restart should report last-known-good recovery");
    assert.ok(
      body.brokenBranch?.startsWith("broken/"),
      `expected a broken/* branch, got ${body.brokenBranch}`,
    );

    // The working tree src/ is restored to the previous good code.
    assert.equal(
      readFileSync(serverPath, "utf-8"),
      goodSource,
      "src/server.ts should be restored to the good version",
    );

    // The mind is back up.
    const statusRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}`);
    const status = (await statusRes.json()) as { status: string };
    assert.ok(
      status.status === "running" || status.status === "starting",
      `Expected running/starting after recovery, got ${status.status}`,
    );

    // The broken change is preserved on a broken/* branch.
    const branches = execFileSync("git", ["branch", "--list", "broken/*"], {
      cwd: dir,
      encoding: "utf-8",
      env: cleanEnv,
    });
    assert.ok(branches.includes("broken/"), `expected a broken/* branch, got: ${branches}`);

    // A startup notice was recorded, carrying the failed child's stderr.
    const db = await getDb();
    const rows = await db.select().from(systemEvents).where(eq(systemEvents.mind, TEST_MIND));
    const startupNotice = rows.find(
      (r) => r.type === "notice" && JSON.parse(r.meta ?? "{}").subtype === "startup",
    );
    assert.ok(startupNotice, "a startup notice should be recorded");
    const startupMeta = JSON.parse(startupNotice.meta ?? "{}") as { raw?: string };
    assert.ok(
      startupMeta.raw != null && startupMeta.raw.length > 0,
      "startup notice should carry the failed process stderr",
    );
    assert.ok(
      startupNotice.body.includes(body.brokenBranch ?? "broken/"),
      "notice should name the broken branch",
    );

    await daemonRequest(`/api/v1/minds/${TEST_MIND}/stop`, { method: "POST" });
  });

  it("bridge config: set, mappings CRUD, remove", async () => {
    const { setBridgeConfig, removeBridgeConfig } = await import(
      "../packages/daemon/src/lib/bridges/bridges.js"
    );

    // A fake platform is refused outright: its name keys bridges.json and a PID file.
    const fakeRes = await daemonRequest("/api/v1/bridges/test-platform/mappings");
    assert.equal(fakeRes.status, 400, await fakeRes.text());

    // A real platform, configured directly and disabled, so no bridge process starts
    // (or needs a credential) in CI.
    setBridgeConfig("telegram", {
      enabled: false,
      defaultMind: TEST_MIND,
      channelMappings: {},
    });

    // Add mapping via API
    const mapRes = await daemonRequest("/api/v1/bridges/telegram/mappings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        externalChannel: "server/general",
        voluteChannel: "test-bridge-channel",
      }),
    });
    assert.equal(mapRes.status, 200, `Map: ${await mapRes.clone().text()}`);

    // Read mappings
    const mappingsRes = await daemonRequest("/api/v1/bridges/telegram/mappings");
    assert.equal(mappingsRes.status, 200);
    const mappings = (await mappingsRes.json()) as Record<string, string>;
    assert.equal(mappings["server/general"], "test-bridge-channel");

    // Remove mapping
    const unmapRes = await daemonRequest(
      `/api/v1/bridges/telegram/mappings/${encodeURIComponent("server/general")}`,
      { method: "DELETE" },
    );
    assert.equal(unmapRes.status, 200);

    // Verify removed
    const afterRes = await daemonRequest("/api/v1/bridges/telegram/mappings");
    const afterMappings = (await afterRes.json()) as Record<string, string>;
    assert.equal(afterMappings["server/general"], undefined);

    // List bridges — should include telegram
    const listRes = await daemonRequest("/api/v1/bridges");
    assert.equal(listRes.status, 200);
    const bridges = (await listRes.json()) as { platform: string; enabled: boolean }[];
    assert.ok(
      bridges.some((b) => b.platform === "telegram" && !b.enabled),
      `Expected telegram in bridges: ${JSON.stringify(bridges)}`,
    );

    // Clean up
    removeBridgeConfig("telegram");
  });

  it("bridge inbound: puppet user created, message lands in channel", async () => {
    const { setBridgeConfig, removeBridgeConfig } = await import(
      "../packages/daemon/src/lib/bridges/bridges.js"
    );

    // Set up a bridge with a mapping to the channel we created earlier
    setBridgeConfig("test-inbound", {
      enabled: true,
      defaultMind: TEST_MIND,
      channelMappings: { "server/general": "test-bridge-channel" },
    });

    // Send an inbound message (daemon token auth — user.id === 0)
    const inboundRes = await daemonRequest("/api/v1/bridges/test-inbound/inbound", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: [{ type: "text", text: "hello from discord!" }],
        platformUserId: "alice123",
        displayName: "Alice",
        externalChannel: "server/general",
        isDM: false,
      }),
    });
    assert.equal(inboundRes.status, 200, `Inbound: ${await inboundRes.clone().text()}`);
    const inboundBody = (await inboundRes.json()) as { ok: boolean; conversationId?: string };
    assert.equal(inboundBody.ok, true);
    assert.ok(inboundBody.conversationId, "Should return a conversation ID");

    // Verify puppet user in participants
    const participantsRes = await daemonRequest(
      `/api/v1/minds/${TEST_MIND}/conversations/${inboundBody.conversationId}/participants`,
    );
    assert.equal(participantsRes.status, 200);
    const participants = (await participantsRes.json()) as {
      username: string;
      userType?: string;
    }[];
    assert.ok(
      participants.some((p) => p.username?.includes("alice")),
      `Expected puppet user in participants: ${JSON.stringify(participants)}`,
    );

    // Read the message back from the conversation
    const msgsRes = await daemonRequest(
      `/api/v1/minds/${TEST_MIND}/conversations/${inboundBody.conversationId}/messages`,
    );
    assert.equal(msgsRes.status, 200);
    const { items: messages } = (await msgsRes.json()) as {
      items: { content: { type: string; text?: string }[]; sender_name: string }[];
    };
    // The recorded sender is the puppet's namespaced handle, not the display name the
    // Discord user chose for themselves (#1016) — `sender_name` must say where an
    // identity came from, since the same column holds authenticated Volute usernames.
    const bridgedMsg = messages.find((m) => m.sender_name === "test-inbound:alice123");
    assert.ok(
      bridgedMsg,
      `Expected message from test-inbound:alice123, got: ${JSON.stringify(messages)}`,
    );

    // Clean up
    removeBridgeConfig("test-inbound");
  });

  it("bridge inbound: DM creates conversation with default mind", async () => {
    await ensureTestMind();
    const { setBridgeConfig, removeBridgeConfig } = await import(
      "../packages/daemon/src/lib/bridges/bridges.js"
    );

    setBridgeConfig("test-dm", {
      enabled: true,
      defaultMind: TEST_MIND,
      channelMappings: {},
    });

    // Send a DM via inbound
    const inboundRes = await daemonRequest("/api/v1/bridges/test-dm/inbound", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: [{ type: "text", text: "hey, this is a DM" }],
        platformUserId: "bob456",
        displayName: "Bob",
        externalChannel: "@bob",
        isDM: true,
      }),
    });
    assert.equal(inboundRes.status, 200);
    const body1 = (await inboundRes.json()) as { ok: boolean; conversationId?: string };
    assert.equal(body1.ok, true);
    assert.ok(body1.conversationId);

    // Send a second DM from the same user — should reuse the conversation
    const secondRes = await daemonRequest("/api/v1/bridges/test-dm/inbound", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: [{ type: "text", text: "second message" }],
        platformUserId: "bob456",
        displayName: "Bob",
        externalChannel: "@bob",
        isDM: true,
      }),
    });
    assert.equal(secondRes.status, 200);
    const body2 = (await secondRes.json()) as { ok: boolean; conversationId?: string };
    assert.equal(body2.conversationId, body1.conversationId, "Should reuse same DM conversation");

    // Verify both messages are in the conversation
    const msgsRes = await daemonRequest(
      `/api/v1/minds/${TEST_MIND}/conversations/${body1.conversationId}/messages`,
    );
    assert.equal(msgsRes.status, 200);
    const { items: messages } = (await msgsRes.json()) as {
      items: { sender_name: string }[];
    };
    const bobMsgs = messages.filter((m) => m.sender_name === "test-dm:bob456");
    assert.ok(
      bobMsgs.length >= 2,
      `Expected 2+ messages from test-dm:bob456, got ${bobMsgs.length}`,
    );

    // Clean up
    removeBridgeConfig("test-dm");
  });

  it("bridge enable: returns missing_env when credentials not set", async () => {
    // Try to enable discord bridge without DISCORD_TOKEN
    const enableRes = await daemonRequest("/api/v1/bridges/discord", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ defaultMind: TEST_MIND }),
    });
    // Should fail with missing_env error
    assert.equal(enableRes.status, 400);
    const body = (await enableRes.json()) as { error: string; missing?: { name: string }[] };
    assert.equal(body.error, "missing_env");
    assert.ok(Array.isArray(body.missing));
    assert.ok(body.missing.some((v) => v.name === "DISCORD_TOKEN"));
  });

  it("bridge disable: delete removes config", async () => {
    const { setBridgeConfig, getBridgeConfig } = await import(
      "../packages/daemon/src/lib/bridges/bridges.js"
    );

    // A fake platform is refused before the bridge manager sees it.
    const fakeRes = await daemonRequest("/api/v1/bridges/test-disable", { method: "DELETE" });
    assert.equal(fakeRes.status, 400, await fakeRes.text());

    // A real platform's config, written behind the running daemon's back: nothing
    // starts it, so no bridge process runs or needs a credential in CI.
    setBridgeConfig("telegram", {
      enabled: true,
      defaultMind: TEST_MIND,
      channelMappings: {},
    });

    // Delete it via API
    const delRes = await daemonRequest("/api/v1/bridges/telegram", { method: "DELETE" });
    assert.equal(delRes.status, 200);

    // Verify it's gone (getBridgeConfig returns null for missing configs)
    const config = getBridgeConfig("telegram");
    assert.equal(config, null);
  });

  // ── End Bridge & Chat Tests ──

  // ── Clock & Schedule Integration Tests ──

  it("fresh mind gets the default rotating heartbeat", async () => {
    await ensureTestMind();

    const res = await daemonRequest(`/api/v1/minds/${TEST_MIND}/schedules`);
    assert.equal(res.status, 200);
    const schedules = (await res.json()) as { id: string; messages?: string[] }[];
    const heartbeat = schedules.find((s) => s.id === "heartbeat");
    assert.ok(heartbeat, "default heartbeat schedule installed at creation");
    assert.ok(
      (heartbeat.messages?.length ?? 0) > 1,
      "default heartbeat carries a rotating message pool",
    );
  });

  it("schedule CRUD: add cron schedule, list, update, remove", async () => {
    await ensureTestMind();

    // Add a cron schedule
    const addRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/schedules`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cron: "0 9 * * *", message: "good morning", id: "test-cron" }),
    });
    assert.equal(addRes.status, 201, `Add schedule: ${await addRes.clone().text()}`);

    // List — should include the schedule
    const listRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/schedules`);
    assert.equal(listRes.status, 200);
    const schedules = (await listRes.json()) as { id: string; cron?: string; message?: string }[];
    const found = schedules.find((s) => s.id === "test-cron");
    assert.ok(found, `Expected test-cron in schedules: ${JSON.stringify(schedules)}`);
    assert.equal(found.cron, "0 9 * * *");
    assert.equal(found.message, "good morning");

    // Update message
    const updateRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/schedules/test-cron`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "updated message" }),
    });
    assert.equal(updateRes.status, 200, `Update: ${await updateRes.clone().text()}`);

    // Verify update
    const listRes2 = await daemonRequest(`/api/v1/minds/${TEST_MIND}/schedules`);
    const schedules2 = (await listRes2.json()) as { id: string; message?: string }[];
    assert.equal(schedules2.find((s) => s.id === "test-cron")?.message, "updated message");

    // Delete
    const delRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/schedules/test-cron`, {
      method: "DELETE",
    });
    assert.equal(delRes.status, 200);

    // Verify deleted
    const listRes3 = await daemonRequest(`/api/v1/minds/${TEST_MIND}/schedules`);
    const schedules3 = (await listRes3.json()) as { id: string }[];
    assert.ok(!schedules3.some((s) => s.id === "test-cron"), "Schedule should be removed");
  });

  it("schedule: add fireAt timer", async () => {
    await ensureTestMind();

    const futureISO = new Date(Date.now() + 3600_000).toISOString();
    const addRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/schedules`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fireAt: futureISO, message: "timer test", id: "test-timer" }),
    });
    assert.equal(addRes.status, 201, `Add timer: ${await addRes.clone().text()}`);

    // Verify it shows up with fireAt
    const listRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/schedules`);
    const schedules = (await listRes.json()) as { id: string; fireAt?: string }[];
    const timer = schedules.find((s) => s.id === "test-timer");
    assert.ok(timer, "Timer should exist");
    assert.equal(timer.fireAt, futureISO);

    // Clean up
    await daemonRequest(`/api/v1/minds/${TEST_MIND}/schedules/test-timer`, { method: "DELETE" });
  });

  // System-event delivery + the /events API are covered by the robust webhook test
  // further down ("system events: webhook delivers an immediate event visible in
  // GET /:name/events"), which doesn't depend on the credential-less e2e mind
  // completing a turn.

  it("schedule: whileSleeping field", async () => {
    await ensureTestMind();

    const addRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/schedules`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cron: "0 3 * * *",
        message: "dream",
        id: "test-sleep-sched",
        whileSleeping: "trigger-wake",
      }),
    });
    assert.equal(addRes.status, 201, `Add: ${await addRes.clone().text()}`);

    // Verify fields (schedule-fire thread routing lives in routes.json now, #736 —
    // see web-schedules.test.ts / event-routing.test.ts).
    const listRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/schedules`);
    const schedules = (await listRes.json()) as {
      id: string;
      whileSleeping?: string;
    }[];
    const sched = schedules.find((s) => s.id === "test-sleep-sched");
    assert.ok(sched);
    assert.equal(sched.whileSleeping, "trigger-wake");

    // Update whileSleeping
    const updateRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/schedules/test-sleep-sched`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ whileSleeping: "skip" }),
    });
    assert.equal(updateRes.status, 200);

    const listRes2 = await daemonRequest(`/api/v1/minds/${TEST_MIND}/schedules`);
    const schedules2 = (await listRes2.json()) as { id: string; whileSleeping?: string }[];
    assert.equal(schedules2.find((s) => s.id === "test-sleep-sched")?.whileSleeping, "skip");

    // Clean up
    await daemonRequest(`/api/v1/minds/${TEST_MIND}/schedules/test-sleep-sched`, {
      method: "DELETE",
    });
  });

  it("clock status endpoint", async () => {
    await ensureTestMind();

    // Add a schedule so there's something in the response
    await daemonRequest(`/api/v1/minds/${TEST_MIND}/schedules`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cron: "0 9 * * *", message: "status test", id: "test-status" }),
    });

    const res = await daemonRequest(`/api/v1/minds/${TEST_MIND}/clock/status`);
    assert.equal(res.status, 200, `Clock status: ${await res.clone().text()}`);

    const body = (await res.json()) as {
      sleep: unknown;
      sleepConfig: { schedule?: { sleep: string; wake: string } } | null;
      schedules: { id: string }[];
      upcoming: { id: string; at: string; type: string }[];
    };
    assert.ok(Array.isArray(body.schedules), "schedules should be an array");
    assert.ok(Array.isArray(body.upcoming), "upcoming should be an array");

    // `clock list` builds its sleep/wake rows from this field (#870). Without
    // this assertion, dropping or renaming `sleepConfig` here would leave every
    // buildClockRows unit test green while `clock list` silently went back to
    // answering "what wakes me?" with nothing — the exact #870 failure.
    assert.ok(
      body.sleepConfig?.schedule?.wake,
      `clock/status must carry sleepConfig.schedule for clock list: ${JSON.stringify(body.sleepConfig)}`,
    );
    assert.ok(
      body.schedules.some((s) => s.id === "test-status"),
      `Expected test-status in schedules: ${JSON.stringify(body.schedules)}`,
    );

    // upcoming should include the cron schedule's next fire
    const upcomingEntry = body.upcoming.find((u) => u.id === "test-status");
    assert.ok(upcomingEntry, "Cron schedule should appear in upcoming");
    assert.equal(upcomingEntry.type, "cron");
    assert.ok(upcomingEntry.at, "Should have a fire time");

    // Clean up
    await daemonRequest(`/api/v1/minds/${TEST_MIND}/schedules/test-status`, { method: "DELETE" });
  });

  it("schedule validation errors", async () => {
    await ensureTestMind();

    // No id
    const r0 = await daemonRequest(`/api/v1/minds/${TEST_MIND}/schedules`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cron: "0 9 * * *", message: "no id" }),
    });
    assert.equal(r0.status, 400);

    // No cron or fireAt
    const r1 = await daemonRequest(`/api/v1/minds/${TEST_MIND}/schedules`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "val-test-1", message: "no trigger" }),
    });
    assert.equal(r1.status, 400);

    // Both cron and fireAt
    const r2 = await daemonRequest(`/api/v1/minds/${TEST_MIND}/schedules`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "val-test-2",
        cron: "0 9 * * *",
        fireAt: new Date().toISOString(),
        message: "both",
      }),
    });
    assert.equal(r2.status, 400);

    // No message or script
    const r3 = await daemonRequest(`/api/v1/minds/${TEST_MIND}/schedules`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "val-test-3", cron: "0 9 * * *" }),
    });
    assert.equal(r3.status, 400);

    // Invalid cron
    const r4 = await daemonRequest(`/api/v1/minds/${TEST_MIND}/schedules`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "val-test-4", cron: "not-a-cron", message: "bad cron" }),
    });
    assert.equal(r4.status, 400);

    // Invalid fireAt
    const r5 = await daemonRequest(`/api/v1/minds/${TEST_MIND}/schedules`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "val-test-5", fireAt: "not-a-date", message: "bad date" }),
    });
    assert.equal(r5.status, 400);

    // Duplicate id
    await daemonRequest(`/api/v1/minds/${TEST_MIND}/schedules`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cron: "0 9 * * *", message: "first", id: "dup-test" }),
    });
    const r6 = await daemonRequest(`/api/v1/minds/${TEST_MIND}/schedules`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cron: "0 10 * * *", message: "second", id: "dup-test" }),
    });
    assert.equal(r6.status, 409);

    // Clean up
    await daemonRequest(`/api/v1/minds/${TEST_MIND}/schedules/dup-test`, { method: "DELETE" });
  });

  it("delete nonexistent schedule returns 404", async () => {
    await ensureTestMind();
    const res = await daemonRequest(`/api/v1/minds/${TEST_MIND}/schedules/nonexistent`, {
      method: "DELETE",
    });
    assert.equal(res.status, 404);
  });

  it("clock status for nonexistent mind returns 404", async () => {
    const res = await daemonRequest("/api/v1/minds/nonexistent-mind-xyz/clock/status");
    assert.equal(res.status, 404);
  });

  it("sleep state: GET returns not-sleeping for stopped mind", async () => {
    await ensureTestMind();
    const res = await daemonRequest(`/api/v1/minds/${TEST_MIND}/sleep`);
    assert.equal(res.status, 200, `Sleep state: ${await res.clone().text()}`);
    const body = (await res.json()) as { sleeping: boolean };
    assert.equal(body.sleeping, false);
  });

  // ── End Clock & Schedule Tests ──

  it("cross-session history: returns null context when no history", async () => {
    await ensureTestMind();
    const res = await daemonRequest(
      `/api/v1/minds/${TEST_MIND}/history/cross-session?session=test-session`,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as { context: string | null };
    assert.equal(body.context, null, "Should return null context when no cross-session activity");
  });

  it("cross-session history: returns activity from other sessions", async () => {
    await ensureTestMind();

    // Insert some summary rows directly into mind_history via the history endpoint
    const { getDb } = await import("../packages/daemon/src/lib/db.js");
    const { summaries, turns } = await import("../packages/daemon/src/lib/schema.js");
    const db = await getDb();

    const now = new Date();
    const fiveMinAgo = new Date(now.getTime() - 5 * 60_000);
    const tenMinAgo = new Date(now.getTime() - 10 * 60_000);
    const fmt = (d: Date) => d.toISOString().replace("T", " ").slice(0, 19);

    // Insert turns and summaries for different sessions
    await db.insert(turns).values([
      { id: "turn-1", mind: TEST_MIND, thread: "discord", status: "complete" },
      { id: "turn-2", mind: TEST_MIND, thread: "slack", status: "complete" },
      { id: "turn-3", mind: TEST_MIND, thread: "main", status: "complete" },
    ]);
    await db.insert(summaries).values([
      {
        mind: TEST_MIND,
        period: "turn",
        period_key: "turn-1",
        content: "Discussed project updates with Alice",
        created_at: fmt(tenMinAgo),
      },
      {
        mind: TEST_MIND,
        period: "turn",
        period_key: "turn-2",
        content: "Reviewed code changes for PR #42",
        created_at: fmt(fiveMinAgo),
      },
      {
        mind: TEST_MIND,
        period: "turn",
        period_key: "turn-3",
        content: "This should be excluded (same session)",
        created_at: fmt(fiveMinAgo),
      },
    ]);

    // Query cross-session for "main" session
    const res = await daemonRequest(
      `/api/v1/minds/${TEST_MIND}/history/cross-session?session=main`,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as { context: string | null };
    assert.ok(body.context, "Should return context");
    assert.ok(body.context!.includes("[Session Activity]"), "Should have header");
    assert.ok(body.context!.includes("discord"), "Should include discord session");
    assert.ok(body.context!.includes("slack"), "Should include slack session");
    assert.ok(!body.context!.includes("excluded"), "Should not include same session");
  });

  it("cross-session history: uses turn boundary as since timestamp", async () => {
    await ensureTestMind();

    const { getDb } = await import("../packages/daemon/src/lib/db.js");
    const { mindHistory, summaries, turns } = await import("../packages/daemon/src/lib/schema.js");
    const db = await getDb();

    const now = new Date();
    const thirtyMinAgo = new Date(now.getTime() - 30 * 60_000);
    const tenMinAgo = new Date(now.getTime() - 10 * 60_000);
    const fiveMinAgo = new Date(now.getTime() - 5 * 60_000);
    const fmt = (d: Date) => d.toISOString().replace("T", " ").slice(0, 19);

    // Insert a turn for the requesting session ("web") — this sets the boundary
    await db.insert(mindHistory).values([
      {
        mind: TEST_MIND,
        thread: "web",
        type: "inbound",
        content: "hello",
        turn_id: "web-turn-1",
        created_at: fmt(tenMinAgo),
      },
      {
        mind: TEST_MIND,
        thread: "web",
        type: "outbound",
        content: "hi there",
        turn_id: "web-turn-1",
        created_at: fmt(fiveMinAgo),
      },
    ]);

    // Insert turns and summaries: one before the turn boundary, one after
    await db.insert(turns).values([
      { id: "old-turn", mind: TEST_MIND, thread: "telegram", status: "complete" },
      { id: "new-turn", mind: TEST_MIND, thread: "telegram", status: "complete" },
    ]);
    await db.insert(summaries).values([
      {
        mind: TEST_MIND,
        period: "turn",
        period_key: "old-turn",
        content: "Old activity before turn boundary",
        created_at: fmt(thirtyMinAgo),
      },
      {
        mind: TEST_MIND,
        period: "turn",
        period_key: "new-turn",
        content: "New activity after turn boundary",
        created_at: fmt(fiveMinAgo),
      },
    ]);

    // Turn boundary = start of web-turn-1 = tenMinAgo
    const res = await daemonRequest(`/api/v1/minds/${TEST_MIND}/history/cross-session?session=web`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { context: string | null };
    assert.ok(body.context, "Should return context");
    assert.ok(
      !body.context!.includes("Old activity before turn boundary"),
      "Should exclude summaries from before the turn boundary",
    );
    assert.ok(
      body.context!.includes("New activity after turn boundary"),
      "Should include summaries from after the turn boundary",
    );
  });

  const emitEvent = (session: string, body: Record<string, unknown>) =>
    daemonRequest(`/api/v1/minds/${TEST_MIND}/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session, ...body }),
    });

  it("a mind cannot forge daemon-authored history rows", async () => {
    // Minds are untrusted principals — they run arbitrary code, and this endpoint is how a mind
    // writes its own history. "inbound" and "event" are the two row types the daemon authors to
    // represent someone OTHER than the mind: a human's message, and the environment itself.
    // Since the timeline renders an "event" row as an authoritative system notice, a mind that
    // could write one could fabricate environment messages in its host's timeline (and, via a
    // forged metadata.systemEventId, reach another mind's private reflection).
    await ensureTestMind();

    for (const type of ["event", "inbound"]) {
      const res = await emitEvent("forgery", {
        type,
        channel: "event:lifecycle:1",
        content: "Woke from sleep",
        metadata: { systemEventId: 999999, label: "Woke from sleep" },
      });
      assert.equal(res.status, 400, `POST /events must reject daemon-authored type "${type}"`);
    }

    const db = await getDb();
    const forged = await db
      .select()
      .from(mindHistory)
      .where(and(eq(mindHistory.mind, TEST_MIND), eq(mindHistory.thread, "forgery")));
    assert.equal(forged.length, 0, "no forged row should have been persisted");
  });

  it("failure notices: recorded on error, drained, delivered after a clean turn", async () => {
    await ensureTestMind();
    const session = "notices-401";

    // A fresh mind also has the one-time homepage cue pending (#822); flush any
    // pre-existing notices so this test observes only its own failure notice.
    await daemonRequest(`/api/v1/minds/${TEST_MIND}/history/notices?session=${session}`);
    await emitEvent(session, { type: "done" });

    // Turn 1 fails with a 401 — the daemon records a notice, not delivered yet.
    await emitEvent(session, { type: "error", content: "API Error: 401 authentication_error" });
    await emitEvent(session, { type: "done" });

    // The mind's next turn drains the notice (does not mark it delivered).
    const drain1 = await daemonRequest(
      `/api/v1/minds/${TEST_MIND}/history/notices?session=${session}`,
    );
    assert.equal(drain1.status, 200);
    const body1 = (await drain1.json()) as { context: string | null; notices: unknown[] };
    assert.ok(body1.context, "should return notice context");
    assert.match(body1.context!, /credential/i);
    assert.equal(body1.notices.length, 1);

    // That turn completes cleanly (no error) → notice is marked delivered.
    await emitEvent(session, { type: "done" });
    const drain2 = await daemonRequest(
      `/api/v1/minds/${TEST_MIND}/history/notices?session=${session}`,
    );
    const body2 = (await drain2.json()) as { context: string | null; notices: unknown[] };
    assert.equal(body2.context, null);
    assert.equal(body2.notices.length, 0);
  });

  it("system events: webhook delivers an immediate event visible in GET /:name/system-events", {
    timeout: 45000,
  }, async () => {
    await ensureTestMind();
    // Stop the mind so the immediate event's delivery POST fails fast against a down port
    // rather than interacting with the credential-less e2e mind (which can't complete a
    // turn). We only assert the event is recorded and surfaced by the API here; live
    // delivery, the envelope, reflection, and the sleep queue are covered by the unit
    // tests (test/system-events.test.ts) against a stub mind server.
    await daemonRequest(`/api/v1/minds/${TEST_MIND}/stop`, { method: "POST" });

    // The webhook route is an immediate system event (no chat message, no sender).
    // With the mind stopped it answers 202: recorded but pending, not delivered.
    const hook = await daemonRequest(`/api/v1/minds/${TEST_MIND}/webhook/deploy`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "build 42 is live",
    });
    assert.equal(hook.status, 202, `webhook: ${await hook.clone().text()}`);
    const hookBody = (await hook.json()) as { ok: boolean; delivered: boolean };
    assert.equal(hookBody.delivered, false, "honest response: recorded but not delivered");

    // It surfaces on the system-events listing with a worded label — not raw ids, not
    // chat. (GET /:name/events is the live SSE stream; the listing is /system-events.)
    const res = await daemonRequest(`/api/v1/minds/${TEST_MIND}/system-events`);
    assert.equal(res.status, 200);
    const { events } = (await res.json()) as {
      events: {
        type: string;
        label: string;
        body: string;
        delivery: string;
        reflection: string | null;
        delivered_at: string | null;
      }[];
    };
    const webhook = events.find((e) => e.type === "webhook");
    assert.ok(webhook, "webhook event should be recorded");
    assert.equal(webhook.label, "Webhook: deploy");
    assert.equal(webhook.body, "build 42 is live");
    assert.equal(webhook.delivery, "immediate");
    assert.equal(
      webhook.delivered_at,
      null,
      "undelivered event stays pending (redelivered on the next start)",
    );

    // The endpoint is self-or-admin gated (authz-coverage enforces this too).
    const unauth = await fetch(`${BASE_URL}/api/v1/minds/${TEST_MIND}/system-events`);
    assert.equal(unauth.status, 401);
  });

  it("mind status: GET /api/v1/minds/:name surfaces lastError until recovery (#574)", async () => {
    await ensureTestMind();
    const session = "notices-status-surface";

    // A turn starts (text opens a real turn), fails, and completes.
    await emitEvent(session, { type: "text", content: "attempting a reply" });
    await emitEvent(session, { type: "error", content: "API Error: 401 authentication_error" });
    await emitEvent(session, { type: "done" });

    const res1 = await daemonRequest(`/api/v1/minds/${TEST_MIND}`);
    assert.equal(res1.status, 200);
    const mind1 = (await res1.json()) as {
      lastError?: { kind: string; reason: string; detail?: string } | null;
    };
    assert.equal(mind1.lastError?.kind, "turn_error");
    assert.equal(mind1.lastError?.reason, "auth_error");
    // Privileged (admin) callers get the full detail.
    assert.ok(mind1.lastError?.detail, "admin projection should include detail");

    // Drain, then a clean turn completes after the failure → recovered.
    await daemonRequest(`/api/v1/minds/${TEST_MIND}/history/notices?session=${session}`);
    // A completed turn strictly after the notice is what marks recovery; the
    // notice timestamps have 1s resolution, so make sure the clock ticks over.
    await new Promise((r) => setTimeout(r, 1100));
    await emitEvent(session, { type: "text", content: "recovered reply" });
    await emitEvent(session, { type: "done" });

    const res2 = await daemonRequest(`/api/v1/minds/${TEST_MIND}`);
    const mind2 = (await res2.json()) as { lastError?: unknown };
    assert.equal(mind2.lastError, null, "lastError should clear after a clean turn");
  });

  it("failure notices: accumulate across an outage to convey full scope", async () => {
    await ensureTestMind();
    const session = "notices-outage";

    // Three turns fail in a row before one succeeds.
    for (let i = 0; i < 3; i++) {
      await emitEvent(session, { type: "error", content: "fetch failed: ECONNRESET" });
      await emitEvent(session, { type: "done" });
    }

    const drain = await daemonRequest(
      `/api/v1/minds/${TEST_MIND}/history/notices?session=${session}`,
    );
    const body = (await drain.json()) as { context: string; notices: unknown[] };
    assert.equal(body.notices.length, 3, "all three failures retained");
    assert.match(body.context, /3 turns failed/);

    // A clean turn clears them all.
    await emitEvent(session, { type: "done" });
    const after = await daemonRequest(
      `/api/v1/minds/${TEST_MIND}/history/notices?session=${session}`,
    );
    assert.equal(((await after.json()) as { notices: unknown[] }).notices.length, 0);
  });

  it("failure notices: a drained-then-errored turn does NOT deliver them", async () => {
    await ensureTestMind();
    const session = "notices-errored-after-drain";

    // Turn 1 fails → notice queued.
    await emitEvent(session, { type: "error", content: "API Error: 401 authentication_error" });
    await emitEvent(session, { type: "done" });

    // Turn 2 drains it (the mind reads it)...
    const drained = await daemonRequest(
      `/api/v1/minds/${TEST_MIND}/history/notices?session=${session}`,
    );
    assert.equal(((await drained.json()) as { notices: unknown[] }).notices.length, 1);

    // ...but turn 2 itself ALSO fails before completing.
    await emitEvent(session, { type: "error", content: "fetch failed: ECONNRESET" });
    await emitEvent(session, { type: "done" });

    // The drained notice must survive (the turn that read it failed), plus the new one.
    const stillThere = await daemonRequest(
      `/api/v1/minds/${TEST_MIND}/history/notices?session=${session}`,
    );
    assert.equal(
      ((await stillThere.json()) as { notices: unknown[] }).notices.length,
      2,
      "drained notice not cleared by a failed turn; new failure accumulated",
    );

    // Now a genuinely clean turn clears everything.
    await emitEvent(session, { type: "done" });
    const cleared = await daemonRequest(
      `/api/v1/minds/${TEST_MIND}/history/notices?session=${session}`,
    );
    assert.equal(((await cleared.json()) as { notices: unknown[] }).notices.length, 0);
  });

  it("chat delivery: message reaches a running mind and lands in history", {
    timeout: 60000,
  }, async () => {
    await ensureTestMind();

    const startRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/start`, { method: "POST" });
    assert.ok(
      startRes.status === 200 || startRes.status === 409,
      `Start: expected 200 or 409, got ${startRes.status} ${await startRes.clone().text()}`,
    );
    await waitForMindRunning();
    const brain = await ensureBrainParticipant("delivery");

    // Send through the unified chat endpoint (the real CLI/web send path).
    const createRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/conversations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "delivery round-trip", participantNames: [TEST_MIND, brain] }),
    });
    assert.equal(createRes.status, 201, `Create conv: ${await createRes.clone().text()}`);
    const conv = (await createRes.json()) as { id: string };

    const probe = `delivery round-trip probe ${Date.now()}`;
    const chatRes = await daemonRequest("/api/v1/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: conv.id, message: probe, targetMind: TEST_MIND }),
    });
    assert.equal(chatRes.status, 200, `Chat: ${await chatRes.clone().text()}`);

    // Delivery is async (queue → HTTP POST to the mind → recordInbound). Inbound
    // recording happens at delivery time, before the mind's model turn, so this
    // works without ANTHROPIC_API_KEY. Poll history for the probe.
    const deadline = Date.now() + 30000;
    let deliveredRow: Record<string, unknown> | undefined;
    while (Date.now() < deadline && !deliveredRow) {
      const res = await daemonRequest(`/api/v1/minds/${TEST_MIND}/history?full=true&limit=100`);
      assert.equal(res.status, 200);
      const rows = (await res.json()) as Record<string, unknown>[];
      deliveredRow = rows.find(
        (r) => r.type === "inbound" && ((r.content as string) ?? "").includes(probe),
      );
      if (!deliveredRow) await new Promise((r) => setTimeout(r, 500));
    }
    assert.ok(deliveredRow, "inbound message should be recorded in mind_history after delivery");
    // Wire-shape pin (#493): history rows expose the routed thread under the
    // `thread` key — never the legacy `session` — across every history endpoint.
    assert.ok("thread" in deliveredRow!, "history rows must carry a `thread` field");
    assert.ok(
      !("session" in deliveredRow!),
      "history rows must not carry a legacy `session` field",
    );

    await daemonRequest(`/api/v1/minds/${TEST_MIND}/stop`, { method: "POST" });
  });

  it("a sleeping mind keeps its schedules across a daemon restart (#865)", {
    timeout: 180000,
  }, async () => {
    // Sleep persists `running = 0`, so a boot loop that filters on `running`
    // never reaches the branch that restores a sleeping mind's schedules. The
    // process came back healthy, the clock came back empty, and both CLI
    // surfaces — which read volute.json off disk — reported every schedule
    // armed. On a production host that cost two minds a full day of fires.
    const SCHED_ID = "e2e-sleep-restart-beat";
    await ensureTestMind();
    const db = await getDb();

    // Sleeping from a stopped state makes initiateSleep short-circuit to
    // markSleeping — no 120s wind-down wait for a turn the keyless CI mind
    // can't run. A far-future explicit wake pins the wake time so no cron
    // wakes the mind mid-test.
    await daemonRequest(`/api/v1/minds/${TEST_MIND}/stop`, { method: "POST" });
    const sleepRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/sleep`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ wakeAt: new Date(Date.now() + 3600_000).toISOString() }),
    });
    assert.equal(sleepRes.status, 200, `sleep: ${await sleepRes.clone().text()}`);

    const sleepDeadline = Date.now() + 20000;
    let asleep = false;
    while (Date.now() < sleepDeadline) {
      const res = await daemonRequest(`/api/v1/minds/${TEST_MIND}/sleep`);
      if (((await res.json()) as { sleeping: boolean }).sleeping) {
        asleep = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(asleep, "mind should be asleep before the restart");

    // Arm a once-a-minute schedule. It queues while asleep, so every fire
    // leaves a durable system_events row — the observable that says the
    // scheduler is actually holding this mind's schedules.
    const addRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/schedules`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: SCHED_ID,
        cron: "* * * * *",
        message: "still ticking",
        whileSleeping: "queue",
      }),
    });
    assert.equal(addRes.status, 201, `add schedule: ${await addRes.clone().text()}`);

    // Wait for the port itself to free before respawning, exactly as the auto-upgrade
    // restart above does — see the rationale there. `daemon.on("exit")` only reports the
    // `npx` wrapper, so without this the replacement daemon can lose the bind with
    // EADDRINUSE and exit, `waitForHealth()` gets answered by the *outgoing* daemon (whose
    // HTTP server closes last, long after `scheduler.stop()`), and the assertion below then
    // waits out its full 90s on a scheduler nobody is running. That failed on CI while
    // passing locally, which is what this race looks like from the outside.
    daemon.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      daemon.on("exit", () => resolve());
      setTimeout(() => {
        try {
          daemon.kill("SIGKILL");
        } catch {}
        resolve();
      }, 20000);
    });
    await waitForPortFree(PORT, 20000);

    daemon = spawn(
      "npx",
      ["tsx", "packages/daemon/src/daemon.ts", "--port", String(PORT), "--foreground"],
      {
        cwd: process.cwd(),
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...cleanEnv, VOLUTE_DAEMON_TOKEN: TOKEN, VOLUTE_BASE_PORT: String(MIND_BASE_PORT) },
      },
    );
    daemon.stderr?.on("data", (data: Buffer) => {
      process.stderr.write(`[daemon] ${data}`);
    });
    await waitForHealth();

    // Cleanup must run even when the assertion fails: leaving TEST_MIND asleep
    // with a `* * * * *` schedule armed and a 1h wakeAt cascades into the next
    // test, which sleeps that same mind and counts its queued rows.
    try {
      // Only fires from the *new* daemon count, so ignore anything the old one
      // may have managed between arming the schedule and the SIGTERM.
      const priorRows = await db
        .select({ id: systemEvents.id })
        .from(systemEvents)
        .where(eq(systemEvents.mind, TEST_MIND))
        .all();
      const priorMaxId = priorRows.reduce((max, r) => Math.max(max, r.id), 0);

      // A `* * * * *` cron fires on the first tick after boot — the pre-restart
      // baseline survives in scheduler-state.json, so no re-baseline delays it.
      // 90s covers that tick plus a straddled minute boundary; more would risk
      // the describe-level suite budget, which cancels every later test.
      const fireDeadline = Date.now() + 90000;
      let fired = false;
      while (Date.now() < fireDeadline && !fired) {
        await new Promise((r) => setTimeout(r, 2000));
        const rows = await db
          .select({ id: systemEvents.id, type: systemEvents.type, meta: systemEvents.meta })
          .from(systemEvents)
          .where(eq(systemEvents.mind, TEST_MIND))
          .all();
        fired = rows.some(
          (r) => r.id > priorMaxId && r.type === "schedule" && (r.meta ?? "").includes(SCHED_ID),
        );
      }
      assert.ok(fired, "the restarted daemon should still fire a sleeping mind's schedules");
    } finally {
      // Drop the schedule, wake the mind, and leave it stopped and awake for the
      // tests that follow. Wait out the whole wake, not just `sleeping` — it flips at the
      // start of the wake (#920), and a stop mid-wake is its own path (#1097), not this
      // test's subject.
      await daemonRequest(`/api/v1/minds/${TEST_MIND}/schedules/${SCHED_ID}`, { method: "DELETE" });
      await daemonRequest(`/api/v1/minds/${TEST_MIND}/wake`, { method: "POST" });
      const wakeDeadline = Date.now() + 30000;
      while (Date.now() < wakeDeadline) {
        const res = await daemonRequest(`/api/v1/minds/${TEST_MIND}/sleep`);
        const state = (await res.json()) as { sleeping: boolean; waking?: boolean };
        if (!state.sleeping && !state.waking) break;
        await new Promise((r) => setTimeout(r, 500));
      }
      await daemonRequest(`/api/v1/minds/${TEST_MIND}/stop`, { method: "POST" });
    }
  });

  // Regression guard for the batched queued-flush contract (#382, PR #530): a sleeping
  // mind's backlog is queued per channel, and the wake flush delivers each channel group
  // as one batched turn — all-or-nothing per group, so a failed delivery keeps the group
  // queued rather than dropping it. This drives the real cross-process path (chat API →
  // fan-out → sleep queue → flush → deliverBatch → mind's /message).
  //
  // The mind is slept from a stopped state (no pre-sleep ritual) and the flush is invoked
  // directly, because CI runs without a model API key: the mind process exits the moment a
  // real turn starts, so the pre-sleep/wake-summary turns can't be relied on here. The
  // "exactly one dispatchBatch per channel" cardinality and per-channel failure isolation
  // (one group fails while another flushes) are covered by the in-process unit tests
  // (message-delivery / sleep-manager), which can observe them without a live model.
  it("sleep→queue→flush: queues per channel, flush drains it, failed delivery keeps it queued", {
    timeout: 120000,
  }, async () => {
    await ensureTestMind();

    /** All still-queued sleep rows for the test mind. */
    async function queuedRows(): Promise<{ channel: string | null }[]> {
      const db = await getDb();
      return db
        .select({ channel: deliveryQueue.channel })
        .from(deliveryQueue)
        .where(and(eq(deliveryQueue.mind, TEST_MIND), eq(deliveryQueue.status, "sleep-queued")))
        .all();
    }

    async function waitForStatus(target: string, timeoutMs = 30000): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const s = (await (await daemonRequest(`/api/v1/minds/${TEST_MIND}`)).json()) as {
          status: string;
        };
        if (s.status === target) return;
        await new Promise((r) => setTimeout(r, 300));
      }
      throw new Error(`mind did not reach status ${target}`);
    }

    async function waitForSleeping(timeoutMs = 15000): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const res = await daemonRequest(`/api/v1/minds/${TEST_MIND}/sleep`);
        if (((await res.json()) as { sleeping: boolean }).sleeping) return;
        await new Promise((r) => setTimeout(r, 300));
      }
      throw new Error("mind did not reach sleeping state");
    }

    async function waitForQueuedCount(count: number, timeoutMs = 30000): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if ((await queuedRows()).length >= count) return;
        await new Promise((r) => setTimeout(r, 300));
      }
      throw new Error(`expected ${count} queued rows within ${timeoutMs}ms`);
    }

    async function flush(): Promise<number> {
      const res = await daemonRequest(`/api/v1/minds/${TEST_MIND}/sleep/messages`, {
        method: "POST",
      });
      assert.equal(res.status, 200, `flush: ${await res.clone().text()}`);
      return ((await res.json()) as { flushed: number }).flushed;
    }

    // Sleep from a stopped state so no model turn runs.
    await daemonRequest(`/api/v1/minds/${TEST_MIND}/stop`, { method: "POST" });
    await waitForStatus("stopped");
    const sleepRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/sleep`, { method: "POST" });
    assert.equal(sleepRes.status, 200, `sleep: ${await sleepRes.clone().text()}`);
    await waitForSleeping();

    // Two channels the mind belongs to. Channel (non-DM) messages don't match the default
    // wake triggers, so they queue rather than trigger-waking the mind.
    const suffix = Date.now();
    const chans: Record<string, string> = {};
    for (const label of ["a", "b"]) {
      const name = `sleep-flush-${label}-${suffix}`;
      const createRes = await daemonRequest("/api/v1/channels", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      assert.equal(createRes.status, 201, `create ${name}: ${await createRes.clone().text()}`);
      chans[label] = ((await createRes.json()) as { id: string }).id;
      const inviteRes = await daemonRequest(`/api/v1/channels/${name}/invite`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: TEST_MIND }),
      });
      assert.equal(inviteRes.status, 200, `invite ${name}: ${await inviteRes.clone().text()}`);
    }
    const sender = await ensureBrainParticipant(`flush-${suffix}`);

    async function sendToChannel(convId: string, text: string): Promise<void> {
      const res = await daemonRequest("/api/v1/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: convId, message: text, sender }),
      });
      assert.equal(res.status, 200, `send: ${await res.clone().text()}`);
    }

    // While asleep: two messages on channel A, one on channel B.
    await sendToChannel(chans.a, "first while you slept");
    await sendToChannel(chans.a, "second while you slept");
    await sendToChannel(chans.b, "a note on the other channel");
    await waitForQueuedCount(3);

    // The backlog is queued across exactly two distinct channels (2 + 1), and the sleep
    // state counts it — the mind was never invoked during sleep.
    const queued = await queuedRows();
    assert.equal(queued.length, 3, "all three messages queued");
    const byChannel = new Map<string, number>();
    for (const row of queued)
      byChannel.set(row.channel ?? "?", (byChannel.get(row.channel ?? "?") ?? 0) + 1);
    assert.equal(byChannel.size, 2, `expected 2 distinct channels, got ${[...byChannel.keys()]}`);
    assert.deepEqual([...byChannel.values()].sort(), [1, 2], "channels grouped 2 and 1");
    // The channel that holds two messages — it must flush as one atomic group, below.
    const twoMsgChannel = [...byChannel.entries()].find(([, n]) => n === 2)?.[0];
    assert.ok(twoMsgChannel, "one channel should hold both of its messages");

    const sleepState = (await (await daemonRequest(`/api/v1/minds/${TEST_MIND}/sleep`)).json()) as {
      queuedMessageCount: number;
    };
    assert.equal(sleepState.queuedMessageCount, 3, "sleep state counts the queued backlog");

    // Flush while the mind is DOWN: deliverBatch can't reach it, so every group fails and
    // its rows stay queued. The #382 contract is all-or-nothing per group — a failed flush
    // never drops the backlog.
    assert.equal(await flush(), 0, "nothing flushes to a down mind");
    assert.equal((await queuedRows()).length, 3, "a failed flush leaves the backlog queued");

    // Bring the mind's process up and flush again. The two-message channel is delivered
    // first, to a freshly-live mind, so its group flushes as ONE atomic batch (2 messages,
    // not 2 turns) and its rows are deleted together. (The keyless CI mind exits once that
    // batch's turn starts, so a later channel's group may not reach it — which itself shows
    // the per-group isolation: a group that can't be delivered stays queued. Its status also
    // reads "sleeping" not "running", so wait on the port instead of status.)
    const startRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/start`, { method: "POST" });
    assert.ok(
      startRes.status === 200 || startRes.status === 409,
      `start: ${startRes.status} ${await startRes.clone().text()}`,
    );
    const entry = await findMind(TEST_MIND);
    assert.ok(entry, "test mind must be registered");
    await waitForListeningPid(entry.port, 30000);

    const flushed = await flush();
    assert.ok(flushed >= 2, `the two-message group must flush atomically; flushed ${flushed}`);
    const remaining = await queuedRows();
    assert.ok(
      !remaining.some((r) => r.channel === twoMsgChannel),
      "the delivered channel's whole group was removed",
    );
    assert.ok(
      remaining.length <= 1,
      `at most the other channel's message remains: ${remaining.length}`,
    );

    await daemonRequest(`/api/v1/minds/${TEST_MIND}/stop`, { method: "POST" });
  });

  it("mind defaults: GET returns empty object when not configured", async () => {
    const res = await daemonRequest("/api/v1/system/mind-defaults");
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepStrictEqual(body, {});
  });

  it("mind defaults: PUT saves and GET returns saved values", async () => {
    const defaults = {
      cognition: {
        model: "claude-sonnet-4-20250514",
        thinkingLevel: "medium" as const,
        spendCap: 5,
        spendCapPeriodMinutes: 1440,
      },
      sleep: {
        enabled: true,
        schedule: { sleep: "0 23 * * *", wake: "0 7 * * *" },
        wakeTriggers: { mentions: true, dms: false },
      },
      schedules: [
        {
          id: "morning",
          cron: "0 9 * * *",
          message: "Good morning",
          enabled: true,
          whileSleeping: "skip" as const,
        },
      ],
    };
    const putRes = await daemonRequest("/api/v1/system/mind-defaults", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(defaults),
    });
    assert.equal(putRes.status, 200);

    const getRes = await daemonRequest("/api/v1/system/mind-defaults");
    assert.equal(getRes.status, 200);
    const saved = await getRes.json();
    assert.equal(saved.cognition.model, "claude-sonnet-4-20250514");
    assert.equal(saved.cognition.thinkingLevel, "medium");
    assert.equal(saved.cognition.spendCap, 5);
    assert.equal(saved.cognition.spendCapPeriodMinutes, 1440);
    assert.equal(saved.sleep.enabled, true);
    assert.equal(saved.sleep.schedule.sleep, "0 23 * * *");
    assert.equal(saved.sleep.wakeTriggers.mentions, true);
    assert.equal(saved.schedules.length, 1);
    assert.equal(saved.schedules[0].id, "morning");

    // Clean up: reset to empty
    await daemonRequest("/api/v1/system/mind-defaults", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
  });

  // The default thinking level used to land only in volute.json, which the template
  // never reads — the mind ran on the SDK default while its settings page showed the
  // configured level.
  it("mind defaults: a new mind runs the default thinking level", async () => {
    const name = "e2e-defaults-mind";
    await daemonRequest("/api/v1/system/mind-defaults", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cognition: { thinkingLevel: "medium" } }),
    });
    try {
      const createRes = await daemonRequest("/api/v1/minds", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, template: "claude" }),
      });
      assert.ok(createRes.ok, `Create mind: ${createRes.status} ${await createRes.text()}`);

      const dir = mindDir(name);
      const sdk = JSON.parse(readFileSync(resolve(dir, "home/.config/config.json"), "utf-8"));
      assert.equal(sdk.effort, "medium");
      const volute = JSON.parse(readFileSync(resolve(dir, "home/.config/volute.json"), "utf-8"));
      assert.equal(volute.thinkingLevel, undefined);
    } finally {
      await daemonRequest(`/api/v1/minds/${name}?force=true`, { method: "DELETE" });
      await daemonRequest("/api/v1/system/mind-defaults", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
    }
  });

  describe("backup API e2e", () => {
    it("configures, initializes, runs, and lists a backup end-to-end", async (t) => {
      // Requires the restic binary; skip (like the unit round-trip) when absent.
      try {
        execFileSync("restic", ["version"], { stdio: "ignore" });
      } catch {
        return t.skip("restic not installed");
      }

      const repo = resolve(voluteSystemDir(), "e2e-restic-repo");
      rmSync(repo, { recursive: true, force: true });

      const putRes = await daemonRequest("/api/v1/backup/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repository: repo }),
      });
      assert.equal(putRes.status, 200);

      // Init generates a passphrase and returns it exactly once.
      const initRes = await daemonRequest("/api/v1/backup/init", { method: "POST" });
      assert.equal(initRes.status, 200, await initRes.clone().text());
      const initBody = (await initRes.json()) as { password: string | null };
      assert.ok(initBody.password, "generated passphrase must be returned at init");

      const runRes = await daemonRequest("/api/v1/backup/run", { method: "POST" });
      assert.equal(runRes.status, 200, await runRes.clone().text());
      const summary = (await runRes.json()) as { snapshotId: string; totalFilesProcessed: number };
      assert.ok(summary.snapshotId);
      assert.ok(summary.totalFilesProcessed > 0);

      const listRes = await daemonRequest("/api/v1/backup/snapshots");
      assert.equal(listRes.status, 200);
      const snapshots = (await listRes.json()) as { short_id: string }[];
      assert.equal(snapshots.length, 1);

      const statusRes = await daemonRequest("/api/v1/backup/status");
      assert.equal(statusRes.status, 200);
      const status = (await statusRes.json()) as {
        resticInstalled: boolean;
        config: { hasPassword: boolean };
        state: { lastSnapshotId?: string };
      };
      assert.equal(status.resticInstalled, true);
      assert.equal(status.config.hasPassword, true);
      assert.equal(status.state.lastSnapshotId, summary.snapshotId);

      rmSync(repo, { recursive: true, force: true });
    });
  });

  describe("history API cross-tenant authorization", () => {
    const ALICE = "e2e-hist-alice";
    const BOB = "e2e-hist-bob";
    const BOB_SECRET = "BOB-PRIVATE-DM-SECRET";
    const ALICE_SECRET = "ALICE-PRIVATE-DM-SECRET";
    let aliceSession: string;
    let bobSummaryId: number;

    // Request as mind Alice using a DB-backed session (the daemon shares this
    // test's VOLUTE_HOME, so a session created here resolves to Alice's
    // non-admin mind user inside the daemon).
    function aliceRequest(path: string): Promise<Response> {
      return fetch(`${BASE_URL}${path}`, {
        headers: { Authorization: `Bearer ${aliceSession}`, Origin: BASE_URL },
      });
    }

    before(async () => {
      const db = await getDb();
      const alice = await getOrCreateMindUser(ALICE);
      await getOrCreateMindUser(BOB);
      aliceSession = await createSession(alice.id);

      // Seed a turn + private DM content + summary + activity for each mind.
      for (const [mind, secret] of [
        [ALICE, ALICE_SECRET],
        [BOB, BOB_SECRET],
      ] as const) {
        const turnId = `${mind}-turn-1`;
        await db.insert(turns).values({ id: turnId, mind, status: "done" });
        await db.insert(mindHistory).values({
          mind,
          channel: "@partner",
          sender: "partner",
          type: "inbound",
          content: secret,
          turn_id: turnId,
        });
        await db
          .insert(summaries)
          .values({ mind, period: "turn", period_key: turnId, content: `${secret} summary` });
        await db.insert(activity).values({ type: "message", mind, summary: `${secret} activity` });
      }

      const bobSummary = await db
        .select({ id: summaries.id })
        .from(summaries)
        .where(eq(summaries.mind, BOB))
        .get();
      bobSummaryId = bobSummary!.id;
    });

    // A mind naming another mind is refused, never answered with its own history
    // wearing the other mind's name (#1269). The 403 names the mind asked for, and
    // carries none of its data.
    async function assertRefused(res: Response) {
      assert.equal(res.status, 403);
      const text = await res.text();
      assert.ok(text.includes(BOB), `the refusal should name ${BOB}: ${text}`);
      assert.ok(!text.includes(BOB_SECRET), "a refusal must not carry Bob's data");
    }

    it("/turns refuses a mind principal naming another mind, and never leaks it", async () => {
      await assertRefused(await aliceRequest(`/api/v1/history/turns?mind=${BOB}`));

      // Unscoped, Alice reads her own turns and only hers.
      const res = await aliceRequest("/api/v1/history/turns");
      assert.equal(res.status, 200);
      const body = (await res.json()) as Array<Record<string, unknown>>;
      assert.ok(!JSON.stringify(body).includes(BOB_SECRET), "Alice must not see Bob's DM content");
      assert.ok(
        body.every((t) => t.mind === ALICE),
        "Alice's turn query must only return Alice's turns",
      );
      assert.ok(
        body.some((t) => t.id === `${ALICE}-turn-1`),
        "Alice should see her own turn",
      );
    });

    it("/summaries refuses a mind principal naming another mind", async () => {
      await assertRefused(await aliceRequest(`/api/v1/history/summaries?mind=${BOB}&period=turn`));

      const res = await aliceRequest(`/api/v1/history/summaries?mind=${ALICE}&period=turn`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as Array<Record<string, unknown>>;
      assert.ok(
        body.every((s) => s.mind === ALICE),
        "Alice must only receive her own summaries",
      );
      assert.ok(!JSON.stringify(body).includes(BOB_SECRET));
    });

    it("/summaries by ids cannot reach another mind's summary", async () => {
      const res = await aliceRequest(`/api/v1/history/summaries?ids=${bobSummaryId}`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as Array<Record<string, unknown>>;
      assert.equal(body.length, 0, "Alice must not fetch Bob's summary by id");
    });

    it("/activity refuses a mind principal naming another mind", async () => {
      await assertRefused(await aliceRequest(`/api/v1/history/activity?mind=${BOB}`));

      const res = await aliceRequest("/api/v1/history/activity");
      assert.equal(res.status, 200);
      const body = (await res.json()) as Array<Record<string, unknown>>;
      assert.ok(
        body.every((a) => a.mind === ALICE),
        "Alice must only receive her own activity",
      );
      assert.ok(!JSON.stringify(body).includes(BOB_SECRET));
    });

    it("admin/daemon token may still query another mind (behavior preserved)", async () => {
      const res = await daemonRequest(`/api/v1/history/turns?mind=${BOB}`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as Array<Record<string, unknown>>;
      assert.ok(
        body.some((t) => t.mind === BOB),
        "Admin should still be able to read Bob's turns",
      );
    });

    // Open an SSE connection to /api/v1/events, return the first `snapshot`
    // event, then abort. The snapshot's `activity` array is the vector at risk
    // of a cross-tenant leak.
    async function readEventsSnapshot(
      authHeader: string,
    ): Promise<{ activity: Array<{ mind: string }> }> {
      const controller = new AbortController();
      const res = await fetch(`${BASE_URL}/api/v1/events`, {
        headers: { Authorization: authHeader, Origin: BASE_URL },
        signal: controller.signal,
      });
      assert.equal(res.status, 200, "events stream should connect");
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          for (;;) {
            const sep = buf.indexOf("\n\n");
            if (sep === -1) break;
            const frame = buf.slice(0, sep);
            buf = buf.slice(sep + 2);
            const dataLine = frame.split("\n").find((l) => l.startsWith("data:"));
            if (!dataLine) continue;
            const json = dataLine.slice(dataLine.indexOf(":") + 1).trim();
            if (!json) continue;
            const parsed = JSON.parse(json);
            if (parsed.event === "snapshot") return parsed;
          }
        }
      } finally {
        controller.abort();
        try {
          await reader.cancel();
        } catch {}
      }
      throw new Error("no snapshot event received");
    }

    it("/api/v1/events snapshot scopes activity to the caller's own mind", async () => {
      const snap = await readEventsSnapshot(`Bearer ${aliceSession}`);
      assert.ok(
        snap.activity.every((a) => a.mind === ALICE),
        "Alice's snapshot must only contain her own activity",
      );
      assert.ok(
        !JSON.stringify(snap.activity).includes(BOB_SECRET),
        "Alice's snapshot must not leak Bob's activity",
      );
      assert.ok(
        snap.activity.some((a) => a.mind === ALICE),
        "Alice should still see her own activity",
      );
    });

    it("/api/v1/events snapshot keeps the global feed for admin/system", async () => {
      const snap = await readEventsSnapshot(`Bearer ${TOKEN}`);
      assert.ok(
        snap.activity.some((a) => a.mind !== ALICE),
        "Admin snapshot should include activity beyond a single mind (global feed)",
      );
    });
  });

  it("extension command endpoint ignores body.mind for non-admin callers", async () => {
    // Register a seed admin first so subsequent registrations are non-admin.
    // (The first brain user always becomes admin.)
    await daemonRequest("/api/v1/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "e2e-seed-admin", password: "seed-pass-123" }),
    });

    // Register attacker + victim as non-admin (pending) brain users, then approve.
    async function registerAndApprove(username: string): Promise<void> {
      const regRes = await daemonRequest("/api/v1/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password: "attack-pass-123" }),
      });
      const regBody = (await regRes.json()) as { id: number; role: string };
      assert.equal(regRes.status, 200, `register ${username}: ${JSON.stringify(regBody)}`);
      assert.notEqual(regBody.role, "admin", `${username} must not be the first (admin) user`);
      // Approve via daemon token (admin).
      const apRes = await daemonRequest(`/api/v1/auth/users/${regBody.id}/approve`, {
        method: "POST",
      });
      assert.equal(apRes.status, 200, `approve ${username}: ${apRes.status}`);
    }
    await registerAndApprove("e2e-cmd-attacker");

    // Log in as attacker to obtain a non-admin session token.
    const loginRes = await daemonRequest("/api/v1/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "e2e-cmd-attacker", password: "attack-pass-123" }),
    });
    const loginBody = (await loginRes.json()) as { sessionId: string };
    assert.equal(loginRes.status, 200, `login: ${JSON.stringify(loginBody)}`);
    const { sessionId } = loginBody;
    assert.ok(sessionId, "login should return a session token");

    // The victim is TEST_MIND, a real mind with a pages directory. (The merged
    // `pages write` writes into the acting mind's home, so the target has to be a
    // mind rather than the bare brain user the notes version could get away with.)
    const attackTitle = "Impersonation Attempt";

    // Attacker attempts to publish a page authored as TEST_MIND via body.mind.
    const attackRes = await fetch(`${BASE_URL}/api/ext/pages/commands/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${sessionId}`,
        Origin: BASE_URL,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ mind: TEST_MIND, args: [attackTitle, "body"] }),
    });
    // body.mind is refused, not ignored (#907). Silently substituting the caller made a
    // denied identity request indistinguishable from an honoured one: three minds read
    // `pages list --mind <other>` returning their own list as a fact about the interface.
    assert.equal(attackRes.status, 403, `write: ${await attackRes.clone().text()}`);
    const attackBody = (await attackRes.json()) as { output?: string; error?: string };

    // The refusal names both halves: what was refused, and whose identity the daemon
    // actually resolved — so the caller can tell a denial from a result.
    assert.match(
      attackBody.error ?? "",
      new RegExp(`cannot act as '${TEST_MIND}'`),
      `refusal should name the requested mind, got ${JSON.stringify(attackBody)}`,
    );
    assert.match(
      attackBody.error ?? "",
      /e2e-cmd-attacker/,
      `refusal should name the caller, got ${JSON.stringify(attackBody)}`,
    );
    assert.doesNotMatch(
      attackBody.error ?? attackBody.output ?? "",
      new RegExp(`Published: ${TEST_MIND}/`),
      "attacker must not publish as TEST_MIND",
    );

    // The load-bearing check: nothing was written into the victim's site. An
    // impersonation that produced no output would still be a breach.
    const victimPagesRes = await daemonRequest(`/api/ext/pages/commands/list`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mind: TEST_MIND, args: [] }),
    });
    const victimPages = (await victimPagesRes.json()) as { output?: string };
    assert.doesNotMatch(
      victimPages.output ?? "",
      /impersonation-attempt/,
      "the attacker's page must not exist in the victim's site",
    );

    // An admin (daemon token) can still target a specific mind via body.mind.
    const adminRes = await daemonRequest("/api/ext/pages/commands/write", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mind: TEST_MIND, args: ["Admin Targeted", "body"] }),
    });
    assert.equal(adminRes.status, 200, `admin write: ${await adminRes.clone().text()}`);
    const adminBody = (await adminRes.json()) as { output?: string; error?: string };
    assert.ok(adminBody.output, `expected output, got ${JSON.stringify(adminBody)}`);
    assert.match(adminBody.output, new RegExp(`Published: ${TEST_MIND}/notes/admin-targeted\\.md`));
  });

  // The wake path runs the mind's own `wake-context.sh`. It used to be a raw spawn
  // carrying the daemon's environment with an unguarded write to the hook's stdin:
  // a hook that never read its input could EPIPE and kill the daemon outright —
  // every mind with it, 16 times in 9 days on one production host, all inside the
  // wake window (#864). And the hook ran wherever the daemon ran, as root on a
  // --system install, whatever isolation was configured (#871).
  //
  // This drives the real cross-process wake with the shipped hook's shape (comments
  // only, never reads stdin). The EPIPE itself is a race the daemon usually wins, so
  // the deterministic reproduction lives in test/wake-context-hook.test.ts; what this
  // pins is that a real wake still runs the hook, survives it, and does not hand it
  // the daemon's admin token.
  it("wake runs the mind's hook without the daemon's identity — or its life", {
    timeout: 120000,
  }, async () => {
    await ensureTestMind();

    const hooksDir = resolve(mindDir(TEST_MIND), "home", ".local", "hooks");
    const hookPath = resolve(hooksDir, "wake-context.sh");
    const markerPath = resolve(mindDir(TEST_MIND), ".mind", "e2e-wake-hook.txt");
    const original = existsSync(hookPath) ? readFileSync(hookPath, "utf-8") : null;

    async function isSleeping(): Promise<boolean> {
      const res = await daemonRequest(`/api/v1/minds/${TEST_MIND}/sleep`);
      return ((await res.json()) as { sleeping: boolean }).sleeping;
    }

    async function waitForSleeping(sleeping: boolean, timeoutMs = 30000): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if ((await isSleeping()) === sleeping) return;
        await new Promise((r) => setTimeout(r, 300));
      }
      throw new Error(`mind did not reach sleeping=${sleeping}`);
    }

    try {
      rmSync(markerPath, { force: true });
      mkdirSync(hooksDir, { recursive: true });
      mkdirSync(resolve(mindDir(TEST_MIND), ".mind"), { recursive: true });
      // Never reads stdin, exactly like the shipped default. Installed before the
      // wake, since the wake is what runs it.
      writeFileSync(
        hookPath,
        "#!/bin/bash\n" +
          `printf 'admin=[%s]\\ntoken=[%s]\\n' "$VOLUTE_DAEMON_TOKEN" "$VOLUTE_MIND_TOKEN" > ${markerPath}\n` +
          "exit 0\n",
      );

      // Get the mind asleep without assuming what earlier tests left behind — some
      // of them leave it sleeping. Sleep from a stopped state so no model turn runs
      // (CI has no real key).
      if (!(await isSleeping())) {
        await daemonRequest(`/api/v1/minds/${TEST_MIND}/stop`, { method: "POST" });
        const sleepRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/sleep`, {
          method: "POST",
        });
        assert.equal(sleepRes.status, 200, `sleep: ${await sleepRes.clone().text()}`);
        await waitForSleeping(true);
      }

      const wakeRes = await daemonRequest(`/api/v1/minds/${TEST_MIND}/wake`, { method: "POST" });
      assert.equal(wakeRes.status, 200, `wake: ${await wakeRes.clone().text()}`);
      await waitForSleeping(false);

      const deadline = Date.now() + 30000;
      while (!existsSync(markerPath) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 300));
      }
      assert.ok(existsSync(markerPath), "the wake path should have run the mind's hook");

      // The daemon is still alive to answer — the whole point of #864.
      const health = await fetch(`${BASE_URL}/api/health`);
      assert.ok(health.ok, "daemon must survive a hook that ignores its stdin");

      const marker = readFileSync(markerPath, "utf-8");
      assert.match(marker, /admin=\[\]/, "the daemon's admin token must never reach the hook");
      assert.doesNotMatch(marker, new RegExp(TOKEN), "admin token leaked into the hook env");
      assert.doesNotMatch(marker, /token=\[\]/, "the hook should get the mind's own token");
    } finally {
      rmSync(markerPath, { force: true });
      if (original !== null) writeFileSync(hookPath, original);
      else rmSync(hookPath, { force: true });
    }
  });
});
