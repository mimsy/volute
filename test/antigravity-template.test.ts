import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import {
  buildCustomModel,
  findModel,
  providerForMindTemplate,
  resolveTemplate,
  templateCanRun,
} from "../packages/daemon/src/lib/ai-service.js";
import {
  ANTIGRAVITY_PROVIDER_ID,
  getAntigravityModels,
  saveAntigravityModels,
} from "../packages/daemon/src/lib/antigravity-catalog.js";
import { completeAsMind } from "../packages/daemon/src/lib/daemon/consolidation.js";
import { parseModelRef } from "../packages/daemon/src/lib/daemon/usage-pricing.js";
import {
  applyThinkingLevel,
  deriveThinkingLevel,
} from "../packages/daemon/src/lib/mind/thinking-config.js";
import { detectHomeTemplate, mindSkillsDir } from "../packages/daemon/src/lib/skills.js";
import {
  composeTemplate,
  findTemplatesRoot,
  isKnownTemplate,
  MECHANICS_DOCS,
} from "../packages/daemon/src/lib/template/template.js";
import { toAcpPrompt } from "../templates/antigravity/src/lib/content.js";
import {
  extractTouchedPaths,
  isWriteTool,
  normalizeToolName,
} from "../templates/antigravity/src/lib/tool-map.js";

describe("antigravity template integration", () => {
  it("registers antigravity as a known template with GEMINI.md and composes cleanly", () => {
    assert.equal(isKnownTemplate("antigravity"), true);
    assert.equal(MECHANICS_DOCS.antigravity, "GEMINI.md");

    const { composedDir } = composeTemplate(findTemplatesRoot(), "antigravity");
    try {
      assert.ok(existsSync(resolve(composedDir, ".init/GEMINI.md")));
      assert.ok(existsSync(resolve(composedDir, "src/agent.ts")));
      assert.ok(existsSync(resolve(composedDir, "src/server.ts")));
      assert.ok(existsSync(resolve(composedDir, "src/lib/acp-client.ts")));
      assert.ok(existsSync(resolve(composedDir, "home/.config/config.json")));
    } finally {
      rmSync(composedDir, { recursive: true, force: true });
    }
  });

  it("detects home/GEMINI.md as antigravity and uses .agents/skills", () => {
    const dir = mkdtempSync(resolve(tmpdir(), "volute-agy-skills-"));
    try {
      mkdirSync(resolve(dir, "home"), { recursive: true });
      writeFileSync(resolve(dir, "home", "GEMINI.md"), "# Mind Mechanics\n");
      assert.equal(detectHomeTemplate(dir), "antigravity");
      assert.equal(mindSkillsDir(dir), resolve(dir, "home", ".agents/skills"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("maps unified thinking levels for antigravity", () => {
    const cfg: Record<string, unknown> = {};
    applyThinkingLevel(cfg, "antigravity", "minimal");
    assert.equal(cfg.thinkingLevel, "low");
    assert.equal(deriveThinkingLevel(cfg), "low");

    applyThinkingLevel(cfg, "antigravity", "xhigh");
    assert.equal(cfg.thinkingLevel, "xhigh");

    applyThinkingLevel(cfg, "antigravity", "off");
    assert.equal(cfg.thinkingLevel, undefined);
  });

  it("routes antigravity provider and models cleanly in ai-service and usage-pricing", async () => {
    assert.equal(providerForMindTemplate("antigravity"), ANTIGRAVITY_PROVIDER_ID);
    assert.equal(templateCanRun("antigravity", "antigravity"), true);
    assert.equal(templateCanRun("antigravity", "google"), false);
    assert.equal(templateCanRun("pi", "antigravity"), false);
    assert.equal(await resolveTemplate("antigravity:gemini-4-neon"), "antigravity");

    const model = findModel("antigravity:gemini-4-neon");
    assert.ok(model);
    assert.equal(model.provider, "antigravity");
    assert.equal(model.id, "gemini-4-neon");

    const custom = buildCustomModel("antigravity", "gemini-4-custom", "Gemini Custom");
    assert.ok(custom);
    assert.equal(custom.id, "gemini-4-custom");
    assert.equal(custom.provider, "antigravity");

    assert.deepEqual(parseModelRef("antigravity:gemini-4-neon", "antigravity"), {
      provider: "antigravity",
      id: "gemini-4-neon",
    });
    assert.deepEqual(parseModelRef("gemini-4-neon", "antigravity"), {
      provider: "antigravity",
      id: "gemini-4-neon",
    });
  });

  it("caches and reloads discovered antigravity models", () => {
    saveAntigravityModels([
      { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
    ]);
    const list = getAntigravityModels();
    assert.ok(list.some((m) => m.id === "gemini-4-neon"));
    assert.ok(list.some((m) => m.id === "gemini-4-carbon"));
  });

  it("routes completeAsMind through withAntigravity for antigravity models", async () => {
    let calledModel: string | null = null;
    const res = await completeAsMind("test-mind", "sys", "user", {
      modelFor: async () => "antigravity:gemini-4-neon",
      withModel: async () => {
        throw new Error("should not call pi-ai withModel for antigravity");
      },
      withAntigravity: async (_mind, _sys, _user, model) => {
        calledModel = model;
        return { status: "ok", text: "summarized in own voice" };
      },
      recordCost: () => {},
      overCap: () => false,
      deadlineMs: 5000,
    });
    assert.equal(calledModel, "antigravity:gemini-4-neon");
    assert.equal(res.status, "ok");
    if (res.status === "ok") {
      assert.equal(res.text, "summarized in own voice");
    }
  });
});

describe("antigravity template helpers", () => {
  it("converts text + image content with leading prefixes to ACP prompt blocks", () => {
    const blocks = toAcpPrompt(
      [
        { type: "text", text: "hello" },
        { type: "image", media_type: "image/png", data: "AAAA" },
      ],
      ["[prefix]"],
    );
    assert.equal(blocks.length, 2);
    assert.deepEqual(blocks[0], { type: "text", text: "[prefix]\n\nhello" });
    assert.deepEqual(blocks[1], { type: "image", mimeType: "image/png", data: "AAAA" });
  });

  it("normalizes tool names and extracts touched paths", () => {
    assert.equal(normalizeToolName("read_file"), "Read");
    assert.equal(normalizeToolName("edit_file"), "Edit");
    assert.equal(normalizeToolName("run_command"), "Bash");
    assert.equal(isWriteTool({ name: "write_file", kind: "edit" }), true);
    assert.equal(isWriteTool({ name: "read_file", kind: "read" }), false);
    assert.deepEqual(
      extractTouchedPaths({
        toolCallId: "1",
        title: "Edit",
        name: "edit_file",
        locations: [{ path: "/tmp/a.md" }],
        rawInput: { Path: "/tmp/b.md" },
      }),
      ["/tmp/a.md", "/tmp/b.md"],
    );
  });

  it("persists and archives session pointers and tail turns (in composed template)", async () => {
    const { composedDir } = composeTemplate(findTemplatesRoot(), "antigravity");
    const dir = mkdtempSync(resolve(tmpdir(), "volute-agy-sess-"));
    try {
      const { createSessionStore } = await import(resolve(composedDir, "src/lib/session-store.ts"));
      const { appendTailTurn, buildSeamTranscript, readTailTurns, tailTurnsToContextMessages } =
        await import(resolve(composedDir, "src/lib/tail-log.ts"));

      const store = createSessionStore(dir);
      store.save("main", "sess-123", true, 1_700_000_000_000, "hash-1");
      assert.deepEqual(store.load("main"), {
        sessionId: "sess-123",
        committed: true,
        lastActivityAt: 1_700_000_000_000,
        promptHash: "hash-1",
      });

      const archivedAt = store.archive("main");
      assert.ok(archivedAt !== null);
      assert.equal(store.load("main"), undefined);
      assert.ok(store.latestArchivedAt("main") !== null);

      appendTailTurn(dir, "main", {
        ts: "2026-12-06T00:00:00.000Z",
        user: "hi",
        assistant: "hello there",
      });
      const turns = readTailTurns(dir, "main");
      assert.equal(turns.length, 1);

      const seam = buildSeamTranscript({
        turns,
        tokenBudget: 1000,
        recollection: [{ period: "yesterday", summary: "explored volute" }],
      });
      assert.equal(seam.hasTail, true);
      assert.equal(seam.hasRecollection, true);
      assert.match(seam.text, /\[recall: yesterday\]/);
      assert.match(seam.text, /hello there/);

      const msgs = tailTurnsToContextMessages(turns);
      assert.equal(msgs.length, 2);
      assert.equal(msgs[0].role, "user");
      assert.equal(msgs[1].role, "assistant");
    } finally {
      rmSync(composedDir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
