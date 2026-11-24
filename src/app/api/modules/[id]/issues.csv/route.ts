import { db } from "@/lib/db";
import { SEV_LABEL } from "@/lib/ui";
import { apiUser } from "@/lib/auth";

const cell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;

export async function GET(_req: Request, ctx: RouteContext<"/api/modules/[id]/issues.csv">) {
  const user = await apiUser();
  if (user instanceof Response) return user;
  const { id } = await ctx.params;
  const mod = await db.module.findUnique({ where: { id }, include: { issues: { orderBy: [{ severity: "asc" }, { code: "asc" }] } } });
  if (!mod) return new Response("Module not found", { status: 404 });

  const header = ["ID", "Title", "Severity", "Category", "Surface", "Expected", "Actual", "Steps", "Confidence", "Status"];
  const rows = mod.issues.map((i) => [
    i.code,
    i.title,
    SEV_LABEL[i.severity],
    i.category,
    i.surface,
    i.expected,
    i.actual,
    (i.steps as string[]).map((s, n) => `${n + 1}. ${s}`).join("\n"),
    `${i.confidence}%`,
    i.status,
  ]);
  const csv = [header, ...rows].map((r) => r.map(cell).join(",")).join("\r\n");
  const name = mod.name.replace(/[^a-z0-9]+/gi, "-").toLowerCase();
  return new Response(csv, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${name}-issues.csv"`,
    },
  });
}
