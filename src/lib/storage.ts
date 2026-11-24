import path from "node:path";

/** Uploaded builds and run screenshots live on local disk (gitignored). Swap for S3 later. */
export const STORAGE_DIR = path.resolve(process.env.STORAGE_DIR || "storage");

export const apkPath = (moduleId: string) => path.join(STORAGE_DIR, "apks", `${safeId(moduleId)}.apk`);
export const runDir = (runId: string) => path.join(STORAGE_DIR, "runs", safeId(runId));
export const runFileUrl = (runId: string, file: string) => `/api/files/runs/${runId}/${file}`;

/** IDs come from the DB (cuid), but never trust them as path segments. */
export function safeId(id: string) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id)) throw new Error("Invalid id");
  return id;
}
