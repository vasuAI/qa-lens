import { db } from "@/lib/db";
import { ciDenied } from "@/lib/ci-auth";
import { LOAD_AGENT, loadRunSummary } from "@/lib/load-runs";

/** A load run's state for CI: done, and result "pass", "fail", "not judged" or "error". */
export async function GET(req: Request, ctx: RouteContext<"/api/ci/load-runs/[id]">) {
  const denied = ciDenied(req);
  if (denied) return denied;
  const { id } = await ctx.params;
  const run = await db.run.findUnique({ where: { id }, include: { _count: { select: { issues: true } } } });
  if (!run || run.agent !== LOAD_AGENT) return Response.json({ error: "Load run not found." }, { status: 404 });
  return Response.json(loadRunSummary(run, new URL(req.url).origin, run._count.issues));
}
