import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  startEventLoopLagMonitor,
  trackInFlight,
} from "../packages/daemon/src/lib/util/event-loop-lag.js";
import log from "../packages/daemon/src/lib/util/logger.js";
import app from "../packages/daemon/src/web/app.js";

// #1433: minds' pre-prompt hooks timed out in bursts on bardo and nothing in the daemon's
// log could say why. These are the two measures that would have.

let lines: string[];

beforeEach(() => {
  lines = [];
  log.setOutput((line) => lines.push(line));
});

afterEach(() => {
  log.setOutput((line) => process.stderr.write(`${line}\n`));
});

function entries(msg: string) {
  return lines.map((l) => JSON.parse(l)).filter((e) => e.msg === msg);
}

function block(ms: number) {
  const until = Date.now() + ms;
  while (Date.now() < until) {}
}

describe("event loop lag monitor", () => {
  it("logs a stall with the requests that were in flight", async () => {
    const timer = startEventLoopLagMonitor(50, 200);
    const done = trackInFlight("GET /api/v1/minds/pip/history/notices");
    try {
      await new Promise((r) => setTimeout(r, 60));
      block(500);
      await new Promise((r) => setTimeout(r, 120));
    } finally {
      done();
      clearInterval(timer);
    }
    const stalls = entries("event loop stalled");
    assert.ok(stalls.length >= 1, `log was: ${lines.join("\n")}`);
    assert.ok(stalls[0].data.lagMs >= 250, JSON.stringify(stalls[0]));
    assert.deepEqual(stalls[0].data.inFlight, ["GET /api/v1/minds/pip/history/notices"]);
  });

  it("stays quiet when the loop keeps time", async () => {
    const timer = startEventLoopLagMonitor(50, 200);
    await new Promise((r) => setTimeout(r, 300));
    clearInterval(timer);
    assert.equal(entries("event loop stalled").length, 0);
  });
});

describe("request logging", () => {
  // Registered after the logging middleware, so it passes through it like any route.
  app.get("/__test/slow", async (c) => {
    await new Promise((r) => setTimeout(r, 1100));
    return c.json({ ok: true });
  });
  app.get("/__test/fast", (c) => c.json({ ok: true }));

  it("logs a slow request even when it succeeds", async () => {
    const res = await app.request("/__test/slow");
    assert.equal(res.status, 200);
    const slow = entries("slow request");
    assert.equal(slow.length, 1, `log was: ${lines.join("\n")}`);
    assert.equal(slow[0].data.path, "/__test/slow");
    assert.ok(slow[0].data.duration >= 1000);
  });

  it("doesn't log a long-poll, which is slow by design", async () => {
    const res = await app.request("/__test/slow?wait=1");
    assert.equal(res.status, 200);
    assert.equal(entries("slow request").length, 0);
  });

  it("doesn't log a fast one", async () => {
    await app.request("/__test/fast");
    assert.equal(entries("slow request").length, 0);
  });
});
