import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { command } from "../lib/command.js";

const cmd = command({
  name: "volute mind auth",
  description: "Authenticate an Antigravity mind with Google AI Ultra (`agy acp --login`)",
  args: [{ name: "name", required: true, description: "Name of the mind to authenticate" }],
  flags: {},
  async run({ args }) {
    const name = args.name!;
    const { findMind, getBaseName, mindDir } = await import("@volute/daemon/lib/mind/registry.js");
    const { chownMindDir, isIsolationEnabled, wrapForIsolation } = await import(
      "@volute/daemon/lib/mind/isolation.js"
    );
    const { isAgyAvailable, ANTIGRAVITY_PROVIDER_ID } = await import(
      "@volute/daemon/lib/antigravity-catalog.js"
    );
    const { getAiConfig, getEnabledModels, saveProviderConfig, setEnabledModels } = await import(
      "@volute/daemon/lib/ai-service.js"
    );

    const entry = await findMind(name);
    if (!entry) {
      console.error(`Unknown mind: ${name}`);
      process.exit(1);
    }
    if (entry.template !== "antigravity") {
      console.error(
        `Mind "${name}" uses the "${entry.template ?? "claude"}" template — \`volute mind auth\` is only for antigravity minds.`,
      );
      process.exit(1);
    }
    if (!isAgyAvailable()) {
      console.error(
        "The `agy` (Antigravity) CLI was not found on PATH. Install Antigravity CLI first.",
      );
      process.exit(1);
    }

    const baseName = await getBaseName(name);
    const baseDir = mindDir(baseName);
    const geminiDir = resolve(baseDir, ".mind", "gemini");
    mkdirSync(geminiDir, { recursive: true, mode: 0o700 });
    if (isIsolationEnabled()) {
      await chownMindDir(resolve(baseDir, ".mind"), baseName);
    }

    let spawnCmd = "agy";
    let spawnArgs = ["acp", "--login", "--gemini-dir", geminiDir];
    if (isIsolationEnabled()) {
      [spawnCmd, spawnArgs] = await wrapForIsolation(spawnCmd, spawnArgs, baseName);
    }

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    };
    if (isIsolationEnabled()) {
      env.HOME = resolve(baseDir, "home");
    }

    console.log(`Signing into Antigravity for mind "${baseName}" (state: ${geminiDir})...\n`);

    const code = await new Promise<number>((resolveExit, reject) => {
      const child = spawn(spawnCmd, spawnArgs, {
        cwd: resolve(baseDir, "home"),
        env,
        stdio: "inherit",
      });
      child.on("error", reject);
      child.on("exit", (exitCode) => resolveExit(exitCode ?? 1));
    });

    if (code !== 0) {
      console.error(`\nAntigravity login exited with code ${code}.`);
      process.exit(code);
    }

    // Ensure the synthetic `antigravity` provider is enabled in global AI config so UI pickers stay in sync.
    const ai = getAiConfig();
    if (!ai?.providers[ANTIGRAVITY_PROVIDER_ID]) {
      saveProviderConfig(ANTIGRAVITY_PROVIDER_ID, { cli: true });
    }
    const enabled = getEnabledModels();
    if (!enabled.some((m) => m.startsWith(`${ANTIGRAVITY_PROVIDER_ID}:`))) {
      setEnabledModels([...enabled, `${ANTIGRAVITY_PROVIDER_ID}:gemini-4-neon`]);
    }

    console.log(`\nAuthenticated Antigravity for "${baseName}".`);
  },
});

export const run = cmd.execute;
