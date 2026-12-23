import { readFile } from "node:fs/promises";
import path from "node:path";
import { runDir } from "@/lib/storage";
import { apiUser } from "@/lib/auth";

/** Serves run screenshots (step-01.png …) and PDF reports. Only plain file names inside the run folder are allowed. */
export async function GET(_req: Request, ctx: RouteContext<"/api/files/runs/[runId]/[file]">) {
  const user = await apiUser();
  if (user instanceof Response) return user;
  const { runId, file } = await ctx.params;
  const ext = file.match(/^[a-z0-9-]+\.(png|pdf)$/i)?.[1]?.toLowerCase();
  if (!ext) return new Response("Not found", { status: 404 });
  try {
    const data = await readFile(path.join(runDir(runId), file));
    return new Response(new Uint8Array(data), {
      headers:
        ext === "pdf"
          ? { "content-type": "application/pdf", "content-disposition": `inline; filename="${file}"`, "cache-control": "private, no-cache" }
          : { "content-type": "image/png", "cache-control": "private, max-age=86400, immutable" },
    });
  } catch {
    return new Response("Not found", { status: 404 });
  }
}
