import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { apiUser } from "@/lib/auth";
import { runDir } from "@/lib/storage";

/** Every request of a load run as CSV (timeStamp, elapsed, label, responseCode, success, failureMessage, allThreads). */
export async function GET(_req: Request, ctx: RouteContext<"/api/runs/[id]/load-samples.csv">) {
  const user = await apiUser();
  if (user instanceof Response) return user;
  const { id } = await ctx.params;
  let file: string;
  try {
    file = path.join(runDir(id), "load-samples.csv");
    await stat(file);
  } catch {
    return new Response("This run has no per-request CSV.", { status: 404 });
  }
  return new Response(Readable.toWeb(createReadStream(file)) as ReadableStream, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="load-run-${id}-requests.csv"`,
      "cache-control": "private, no-store",
    },
  });
}
