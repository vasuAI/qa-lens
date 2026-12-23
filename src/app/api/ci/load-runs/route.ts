import { db } from "@/lib/db";
import { ciDenied } from "@/lib/ci-auth";
import { loadRunSummary, queueLoadRun } from "@/lib/load-runs";

/**
 * Starts an API load test from CI, for example after a deploy to staging.
 * POST { "moduleId": "...", "preset": "smoke" } with Authorization: Bearer $QA_LENS_CI_TOKEN.
 * The module's saved load settings and guardrails apply. Poll GET /api/ci/load-runs/<runId> for the result.
 */
export async function POST(req: Request) {
  const denied = ciDenied(req);
  if (denied) return denied;
  let body: { moduleId?: unknown; preset?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return Response.json({ error: 'Send JSON: { "moduleId": "...", "preset": "smoke" }' }, { status: 400 });
  }
  const moduleId = typeof body.moduleId === "string" ? body.moduleId : "";
  if (!moduleId) return Response.json({ error: "moduleId is required." }, { status: 400 });
  const runId = await queueLoadRun(moduleId, typeof body.preset === "string" ? body.preset : undefined);
  if (!runId) return Response.json({ error: "Module not found." }, { status: 404 });
  const run = await db.run.findUniqueOrThrow({ where: { id: runId } });
  return Response.json(loadRunSummary(run, new URL(req.url).origin, 0), { status: 202 });
}
