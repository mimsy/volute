import { readdir, readFile, writeFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { mindFileOwner } from "../mind/isolation.js";
import { readMindFileBytes, writeMindFile } from "../mind/mind-file-write.js";
import { getBaseName, mindDir, readAllMinds, voluteHome } from "../mind/registry.js";
import { readVoluteConfig } from "../mind/volute-config.js";
import log from "./logger.js";
import { safeResolveWithinBase } from "./paths.js";

const alog = log.child("avatar-image");

/** Max avatar dimension — covers the largest display size (96px) at retina density. */
export const AVATAR_DIM = 256;

// Fire the "sharp unavailable" warning once per process rather than per avatar.
let warnedSharpUnavailable = false;

async function loadSharp(): Promise<any | null> {
  try {
    const mod = await import("sharp");
    return mod.default ?? mod;
  } catch (err) {
    if (!warnedSharpUnavailable) {
      warnedSharpUnavailable = true;
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "MODULE_NOT_FOUND" || code === "ERR_MODULE_NOT_FOUND") {
        alog.warn(
          "sharp is not installed — avatars will not be downscaled. Install the 'sharp' dependency to restore avatar image support.",
        );
      } else {
        alog.warn("sharp import failed, avatar image support disabled", log.errorData(err));
      }
    }
    return null;
  }
}

/**
 * Downscale an uploaded avatar to AVATAR_DIM and re-encode as webp.
 * Returns null when sharp is unavailable or processing fails — the caller
 * should fall back to storing the original bytes.
 */
export async function normalizeAvatar(
  buffer: Buffer,
): Promise<{ buffer: Buffer; ext: ".webp"; mime: "image/webp" } | null> {
  const sharp = await loadSharp();
  if (!sharp) return null;
  try {
    const out = await sharp(buffer, { animated: true })
      .resize(AVATAR_DIM, AVATAR_DIM, { fit: "cover", withoutEnlargement: true })
      .webp({ quality: 85 })
      .toBuffer();
    return { buffer: out, ext: ".webp", mime: "image/webp" };
  } catch (err) {
    alog.warn("avatar normalize failed, keeping original", log.errorData(err));
    return null;
  }
}

/** Downscaled bytes (same format) for an avatar that exceeds AVATAR_DIM, else null. */
async function downscaled(sharp: any, data: Buffer): Promise<Buffer | null> {
  const image = sharp(data, { animated: true });
  const meta = await image.metadata();
  if (!meta.format || ((meta.width ?? 0) <= AVATAR_DIM && (meta.height ?? 0) <= AVATAR_DIM)) {
    return null;
  }
  return image.resize(AVATAR_DIM, AVATAR_DIM, { fit: "cover" }).toFormat(meta.format).toBuffer();
}

/** Largest pre-resize avatar the daemon will read back from a mind. */
const MAX_AVATAR_READ_BYTES = 16 * 1024 * 1024;

/**
 * One-time daemon-startup migration: downscale oversized avatars uploaded
 * before resize-on-upload existed. Re-encodes in place, preserving format and
 * filename so no DB or volute.json references change. Idempotent.
 *
 * A mind's avatar lives in a tree the mind owns, and the daemon may be root: it is
 * read and rewritten through the mind-file helpers, so a link, hard link or FIFO
 * planted there refuses instead of aiming the rewrite elsewhere.
 */
export async function migrateAvatarSizes(): Promise<void> {
  const sharp = await loadSharp();
  if (!sharp) return;

  const userAvatarsDir = resolve(voluteHome(), "avatars");
  let userAvatars: string[] = [];
  try {
    userAvatars = (await readdir(userAvatarsDir)).map((f) => resolve(userAvatarsDir, f));
  } catch {
    // no avatars dir yet
  }
  for (const filePath of userAvatars) {
    try {
      const out = await downscaled(sharp, await readFile(filePath));
      if (out) {
        await writeFile(filePath, out);
        alog.info(`downscaled oversized avatar ${filePath}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        alog.warn(`failed to downscale avatar ${filePath}`, log.errorData(err));
      }
    }
  }

  let minds: Awaited<ReturnType<typeof readAllMinds>> = [];
  try {
    minds = await readAllMinds();
  } catch (err) {
    alog.warn("failed to enumerate mind avatars for migration", log.errorData(err));
  }
  for (const mind of minds) {
    const dir = mind.dir ?? mindDir(mind.name);
    const avatar = readVoluteConfig(dir)?.profile?.avatar;
    const avatarPath = avatar && safeResolveWithinBase(resolve(dir, "home"), avatar);
    if (!avatarPath) continue;
    const rel = relative(dir, avatarPath);
    try {
      const owner = await mindFileOwner(await getBaseName(mind.name));
      const data = await readMindFileBytes(dir, rel, {
        owner,
        maxBytes: MAX_AVATAR_READ_BYTES,
      });
      const out = data && (await downscaled(sharp, data));
      if (out && (await writeMindFile(dir, rel, out, { owner, create: false }))) {
        alog.info(`downscaled oversized avatar ${resolve(dir, rel)}`);
      }
    } catch (err) {
      alog.warn(`failed to downscale avatar ${resolve(dir, rel)}`, log.errorData(err));
    }
  }
}
