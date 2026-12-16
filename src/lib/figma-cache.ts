/** Disk cache for Figma frame trees — shared by the worker and the Figma stub route. */
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fetchFrames, type FrameKind } from "./figma";
import { STORAGE_DIR } from "./storage";

const TTL_MS = 6 * 3600_000;

export async function cachedFrames(
  url: string,
  kind: FrameKind = "phone",
): Promise<{ fileKey: string; frames: Awaited<ReturnType<typeof fetchFrames>>["frames"]; cached: boolean }> {
  const key = createHash("sha1").update(`v2|${kind}|${url}`).digest("hex").slice(0, 16);
  const file = path.join(STORAGE_DIR, "figma-cache", `${key}.json`);
  try {
    const st = await stat(file);
    if (Date.now() - st.mtimeMs < TTL_MS) return { ...JSON.parse(await readFile(file, "utf8")), cached: true };
  } catch {
    /* miss */
  }
  const data = await fetchFrames(url, kind);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(data));
  return { ...data, cached: false };
}
