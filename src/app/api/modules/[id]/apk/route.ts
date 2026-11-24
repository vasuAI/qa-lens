import { createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { readApk } from "@/lib/android";
import { apkPath } from "@/lib/storage";
import { apiUser } from "@/lib/auth";

const MAX_BYTES = 500 * 1024 * 1024;

/**
 * Upload an APK as the raw request body (streamed to disk, so large builds work).
 * The client sends the original file name in the x-file-name header.
 */
export async function PUT(req: Request, ctx: RouteContext<"/api/modules/[id]/apk">) {
  const user = await apiUser("QA");
  if (user instanceof Response) return user;
  const { id } = await ctx.params;
  const mod = await db.module.findUnique({ where: { id }, select: { id: true } });
  if (!mod) return Response.json({ error: "Module not found" }, { status: 404 });
  if (!req.body) return Response.json({ error: "No file received" }, { status: 400 });

  const dest = apkPath(id);
  const tmp = `${dest}.uploading`;
  await mkdir(path.dirname(dest), { recursive: true });

  let size = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      size += chunk.length;
      cb(size > MAX_BYTES ? new Error("APK is larger than 500 MB") : null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(req.body as import("node:stream/web").ReadableStream), limit, createWriteStream(tmp));
    const info = await readApk(tmp);
    await rename(tmp, dest);
    const name = (req.headers.get("x-file-name") || "app.apk").slice(0, 200);
    await db.module.update({
      where: { id },
      data: {
        apkFile: path.basename(dest),
        apkName: decodeURIComponent(name),
        apkPackage: info.package,
        apkActivity: info.activity,
        apkVersion: info.version,
        apkUploadedAt: new Date(),
      },
    });
    revalidatePath(`/modules/${id}`);
    return Response.json({ ok: true, ...info, sizeMb: Math.round(size / 1024 / 102.4) / 10 });
  } catch (err) {
    await rm(tmp, { force: true });
    return Response.json({ error: (err as Error).message }, { status: 400 });
  }
}
