import { spawn } from "node:child_process";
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
    const { isIsolationEnabled, mindFileOwner, wrapForIsolation } = await import(
      "@volute/daemon/lib/mind/isolation.js"
    );
    const { ensureMindDir } = await import("@volute/daemon/lib/mind/mind-file-write.js");
    const { buildMindBaseEnv } = await import("@volute/daemon/lib/util/mind-env.js");
    const { isAgyAvailable, ANTIGRAVITY_PROVIDER_ID } = await import(
      "@volute/daemon/lib/antigravity-catalog.js"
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
    if (!(await isAgyAvailable())) {
      console.error(
        "The `agy` (Antigravity) CLI was not found on PATH. Install Antigravity CLI first.",
      );
      process.exit(1);
    }

    const baseName = await getBaseName(name);
    const baseDir = mindDir(baseName);
    // Through the mind-file walk, not a bare mkdir: on a system install this runs as root
    // in a tree the mind can plant links in.
    const geminiDir = await ensureMindDir(baseDir, ".mind/gemini", await mindFileOwner(baseName));

    let spawnCmd = "agy";
    let spawnArgs = ["acp", "--login", "--gemini-dir", geminiDir];
    if (isIsolationEnabled()) {
      [spawnCmd, spawnArgs] = await wrapForIsolation(spawnCmd, spawnArgs, baseName);
    }

    // agy runs in the mind's home with the mind's own state dir, so it gets the mind
    // allowlist — never the invoking (often root) shell's environment.
    const env: NodeJS.ProcessEnv = {
      ...buildMindBaseEnv(),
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

    console.log(`\nAuthenticated Antigravity for "${baseName}".`);

    // Make sure the `antigravity` provider and one of its models are enabled, so pickers
    // offer it. Through the daemon, which owns the global AI config.
    try {
      const { daemonFetch } = await import("../lib/daemon-client.js");
      const call = async (path: string, body?: unknown) => {
        const res = await daemonFetch(`/api/v1/system/ai/${path}`, {
          ...(body !== undefined && {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      };
      const providers = (await call("providers")) as { id: string; configured: boolean }[];
      if (!providers.some((p) => p.id === ANTIGRAVITY_PROVIDER_ID && p.configured)) {
        await call(`providers/${ANTIGRAVITY_PROVIDER_ID}`, { cli: true });
      }
      const models = (await call("models")) as { qualifiedId: string; enabled: boolean }[];
      const enabled = models.filter((m) => m.enabled).map((m) => m.qualifiedId);
      if (!enabled.some((m) => m.startsWith(`${ANTIGRAVITY_PROVIDER_ID}:`))) {
        await call("models", { models: [...enabled, `${ANTIGRAVITY_PROVIDER_ID}:gemini-4-neon`] });
      }
    } catch (err) {
      console.error(
        `Could not enable the Antigravity provider (${(err as Error).message}). ` +
          "Enable it under Settings → AI once the daemon is running.",
      );
    }
  },
});

export const run = cmd.execute;
