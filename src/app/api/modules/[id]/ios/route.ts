import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { iosAppDir, unpackIosApp } from "@/lib/ios";
import { STORAGE_DIR, safeId } from "@/lib/storage";
import { apiUser } from "@/lib/auth";

const MAX_BYTES = 1024 * 1024 * 1024;

/** Upload an iOS build: an .ipa (converted for the simulator) or a .zip of a simulator .app (raw request body, streamed to disk). */
export async function PUT(req: Request, ctx: RouteContext<"/api/modules/[id]/ios">) {
  const user = await apiUser("QA");
  if (user instanceof Response) return user;
  const { id } = await ctx.params;
  const mod = await db.module.findUnique({ where: { id }, select: { id: true } });
  if (!mod) return Response.json({ error: "Module not found" }, { status: 404 });
  if (!req.body) return Response.json({ error: "No file received" }, { status: 400 });

  const tmp = path.join(STORAGE_DIR, "ios", `${safeId(id)}.uploading.zip`);
  await mkdir(path.dirname(tmp), { recursive: true });
  let size = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      size += chunk.length;
      cb(size > MAX_BYTES ? new Error("Build is larger than 1 GB") : null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(req.body as import("node:stream/web").ReadableStream), limit, createWriteStream(tmp));
    const info = await unpackIosApp(tmp, iosAppDir(safeId(id)));
    const name = decodeURIComponent((req.headers.get("x-file-name") || "app.zip").slice(0, 200));
    await db.module.update({
      where: { id },
      data: { iosName: name, iosBundleId: info.bundleId, iosVersion: info.version, iosUploadedAt: new Date() },
    });
    revalidatePath(`/modules/${id}`);
    return Response.json({ ok: true, label: info.label, package: info.bundleId, version: info.version, converted: !!info.converted });
  } catch (err) {
    return Response.json({ error: (err as Error).message }, { status: 400 });
  } finally {
    await rm(tmp, { force: true });
  }
}
