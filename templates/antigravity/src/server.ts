import { resolve } from "node:path";
import { createMind } from "./agent.js";
import { drainFileChanges } from "./lib/auto-commit.js";
import { log, setLevel } from "./lib/logger.js";
import { createRouter } from "./lib/router.js";
import {
  loadConfig,
  loadPackageInfo,
  loadSystemPrompt,
  parseArgs,
  setPrivateUmask,
  setupShutdown,
} from "./lib/startup.js";
import { createVoluteServer } from "./lib/volute-server.js";

setPrivateUmask();
const { port } = parseArgs();
const config = loadConfig();
if (config.logLevel) setLevel(config.logLevel);
if (config.model) log("server", `using model: ${config.model}`);
if (config.thinkingLevel) log("server", `thinking level: ${config.thinkingLevel}`);

const mindDir = resolve(".");
const cwd = resolve("home");
const sessionsDir = resolve(".mind/agy-sessions");
const pkg = loadPackageInfo();

const mind = createMind({
  loadSystemPrompt: () => loadSystemPrompt(config),
  cwd,
  mindDir,
  model: config.model,
  thinkingLevel: config.thinkingLevel,
  sessionsDir,
  maxContextTokens: config.compaction?.maxContextTokens,
  sessionIdleMinutes: config.sessionIdleMinutes,
  seedTokens: config.continuity?.seedTokens,
  coldResetMinutes: config.memory?.recollection?.coldResetMinutes,
  recollection: config.memory?.recollection?.enabled !== false,
  subagents: config.subagents,
});

const router = createRouter({
  configPath: resolve("home/.config/routes.json"),
  mindHandler: mind.resolve,
});

const server = createVoluteServer({
  router,
  port,
  name: pkg.name,
  version: pkg.version,
  getContextInfo: mind.getContextInfo,
  getContextMessages: mind.getContextMessages,
});

server.listen(port, () => {
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  log("server", `listening on :${actualPort}`);
});

setupShutdown(async () => {
  server.close();
  const drain = () =>
    drainFileChanges(cwd).catch((err) => log("server", "shutdown commit failed:", err));
  await Promise.all([drain(), mind.reapAllSessions()]);
  await drain();
});
