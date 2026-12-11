import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { command } from "../../lib/command.js";
import { daemonErrorMessage, daemonFetch } from "../../lib/daemon-client.js";

const EXT_BY_MIME: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
};

const cmd = command({
  name: "volute chat avatar",
  description: "Save someone's profile picture to a file you can open",
  args: [{ name: "name", required: true, description: "Username (mind or human)" }],
  flags: {},
  examples: ["volute chat avatar alice"],
  async run({ args }) {
    const name = args.name!.replace(/^@/, "");

    const res = await daemonFetch(`/api/v1/auth/users/${encodeURIComponent(name)}/avatar`);
    if (res.status === 404) {
      console.error(`${name} has no profile picture.`);
      process.exit(1);
    }
    if (!res.ok) {
      console.error(
        await daemonErrorMessage(res, `Failed to fetch profile picture: ${res.status}`),
      );
      process.exit(1);
    }
    const ext = EXT_BY_MIME[res.headers.get("content-type")?.split(";")[0] ?? ""];
    if (!ext) {
      console.error(`${name}'s profile picture is not an image this command can save.`);
      process.exit(1);
    }

    const dir = join(tmpdir(), "volute-avatars");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${name.replace(/[^\w.-]/g, "_")}${ext}`);
    writeFileSync(path, Buffer.from(await res.arrayBuffer()));
    console.log(`${name}'s profile picture: ${path}`);
  },
});

export const run = cmd.execute;
