import { db } from "@/lib/db";
import { apiUser } from "@/lib/auth";
import { loadReportHtml } from "@/lib/load-report-html";
import type { LoadReport } from "@/lib/load";
import { REVIEW_THRESHOLD, SEV_LABEL } from "@/lib/ui";

/** The full load test report as one HTML page. ?download=1 saves it as a file to share or archive. */
export async function GET(req: Request, ctx: RouteContext<"/api/runs/[id]/load-report">) {
  const user = await apiUser();
  if (user instanceof Response) return user;
  const { id } = await ctx.params;
  const run = await db.run.findUnique({
    where: { id },
    include: {
      module: { select: { id: true, name: true, project: { select: { name: true } } } },
      issues: { orderBy: [{ severity: "asc" }, { code: "asc" }], select: { code: true, title: true, severity: true, confidence: true, status: true } },
    },
  });
  const report = run?.results as unknown as LoadReport | null;
  if (!run || !report || Array.isArray(report) || report.kind !== "load") return new Response("This run has no load report.", { status: 404 });

  const url = new URL(req.url);
  const origin = url.origin;
  const html = loadReportHtml(report, {
    project: run.module.project.name,
    module: run.module.name,
    runId: run.id,
    status: run.status,
    error: run.status === "CANCELLED" ? "Stopped by you before the end; the numbers cover the time it ran." : run.error,
    finishedAt: run.finishedAt,
    issues: run.issues.map((i) => ({ ...i, severity: SEV_LABEL[i.severity] })),
    links: {
      run: `${origin}/runs/${run.id}`,
      csv: `${origin}/api/runs/${run.id}/load-samples.csv`,
      issues: `${origin}/modules/${run.module.id}?tab=issues&surf=API+load`,
    },
    reviewThreshold: REVIEW_THRESHOLD,
  });
  const name = `${run.module.name}-${report.preset}-test-${run.createdAt.toISOString().slice(0, 10)}`.replace(/[^a-z0-9]+/gi, "-").toLowerCase();
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "private, no-store",
      ...(url.searchParams.get("download") ? { "content-disposition": `attachment; filename="${name}.html"` } : {}),
    },
  });
}
