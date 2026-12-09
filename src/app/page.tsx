import Link from "next/link";
import { Suspense } from "react";
import { connection } from "next/server";
import type { Severity } from "@prisma/client";
import { db } from "@/lib/db";
import { can, requireUser } from "@/lib/auth";
import { SEV_LABEL, SEVERITIES } from "@/lib/ui";
import { createProject } from "./actions";

const SEV_VAR: Record<Severity, string> = { BLOCKER: "var(--blocker)", CRITICAL: "var(--critical)", MAJOR: "var(--major)", MINOR: "var(--minor)", TRIVIAL: "var(--trivial)" };
const AGENT: Record<string, string> = { Mobile: "Android", iOS: "iOS", Web: "Web", API: "API", Design: "Figma · Android", "iOS design": "Figma · iOS", "Web design": "Figma · web" };
const ago = (d: Date) => {
  const m = Math.round((Date.now() - d.getTime()) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};

async function Overview() {
  await connection();
  const me = await requireUser();
  const [projects, issues, runs, liveRuns, runCount] = await Promise.all([
    db.project.findMany({ orderBy: { createdAt: "desc" }, include: { modules: { select: { id: true } } } }),
    db.issue.groupBy({ by: ["moduleId", "severity"], where: { status: { not: "FALSE_POSITIVE" } }, _count: true }),
    db.run.findMany({ orderBy: { createdAt: "desc" }, take: 8, include: { module: { select: { id: true, name: true, project: { select: { name: true } } } } } }),
    db.run.count({ where: { status: { in: ["QUEUED", "RUNNING"] } } }),
    db.run.count(),
  ]);
  const lastRuns = await db.run.findMany({ orderBy: { createdAt: "desc" }, distinct: ["moduleId"], select: { moduleId: true, agent: true, status: true, createdAt: true } });

  const moduleCount = projects.reduce((n, p) => n + p.modules.length, 0);
  const openTotal = issues.reduce((n, i) => n + i._count, 0);
  const blockers = issues.filter((i) => i.severity === "BLOCKER" || i.severity === "CRITICAL").reduce((n, i) => n + i._count, 0);
  const sevOf = (moduleIds: string[]) =>
    SEVERITIES.map((s) => [s, issues.filter((i) => moduleIds.includes(i.moduleId) && i.severity === s).reduce((n, i) => n + i._count, 0)] as const);

  return (
    <div className="grid gap-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="text-[13px] text-muted">Workspace</div>
          <h1 className="mt-1 text-[22px] font-semibold">Projects</h1>
          <p className="mt-0.5 text-[13.5px] text-muted">Every project and module, what was found and what ran last.</p>
        </div>
      </header>

      <div className="card grid grid-cols-2 overflow-hidden md:grid-cols-4">
        {(
          [
            ["Projects", projects.length, ""],
            ["Modules", moduleCount, ""],
            ["Open issues", openTotal, blockers ? `${blockers} blocker or critical` : "none blocking"],
            ["Runs", runCount, liveRuns ? `${liveRuns} running now` : "none running"],
          ] as const
        ).map(([label, n, sub]) => (
          <div key={label} className="border-line px-4 py-3 md:border-r md:last:border-r-0">
            <div className="text-[12.5px] text-muted">{label}</div>
            <div className="mt-1 text-2xl font-semibold tabular-nums tracking-tight">{n}</div>
            {sub && <div className={`text-xs ${label === "Open issues" && blockers ? "text-blocker" : label === "Runs" && liveRuns ? "text-ok" : "text-faint"}`}>{sub}</div>}
          </div>
        ))}
      </div>

      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_300px]">
        <div className="grid gap-6">
          {projects.length === 0 ? (
            <div className="card grid justify-items-start gap-1 p-6">
              <h2 className="text-[15px] font-semibold">Start your first project</h2>
              <p className="text-sm text-muted">
                A project holds the modules of one app. Create one on the right, or run <code className="font-mono">npm run db:seed</code> to load the FoodGo demo.
              </p>
            </div>
          ) : (
            <section className="grid gap-3 sm:grid-cols-2">
              {projects.map((p) => {
                const ids = p.modules.map((m) => m.id);
                const sev = sevOf(ids);
                const open = sev.reduce((n, [, c]) => n + c, 0);
                const last = lastRuns.find((r) => ids.includes(r.moduleId));
                return (
                  <Link key={p.id} href={`/projects/${p.id}`} className="card grid content-start gap-3 p-4 hover:bg-hover">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="text-[15px] font-semibold">{p.name}</div>
                        <div className="text-xs text-muted">
                          {p.modules.length} module{p.modules.length === 1 ? "" : "s"} · {open} open issue{open === 1 ? "" : "s"}
                        </div>
                      </div>
                      <span className="text-faint" aria-hidden>
                        ›
                      </span>
                    </div>
                    {/* Severity mix of the open issues */}
                    <div className="flex h-2 overflow-hidden rounded-full bg-surface-2">
                      {sev.map(([s, n]) => (n ? <span key={s} style={{ width: `${(n / open) * 100}%`, background: SEV_VAR[s] }} title={`${n} ${SEV_LABEL[s]}`} /> : null))}
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {sev.filter(([, n]) => n).map(([s, n]) => (
                        <span key={s} className={`badge b-${s.toLowerCase()}`}>
                          {n} {SEV_LABEL[s]}
                        </span>
                      ))}
                      {!open && <span className="badge b-ok">No open issues</span>}
                    </div>
                    <div className="border-t border-line pt-2.5 text-xs text-muted">
                      {last ? (
                        <>
                          Last run: {AGENT[last.agent] ?? last.agent} ·{" "}
                          <span className={last.status === "FAILED" ? "text-blocker" : last.status === "DONE" ? "" : "text-ok"}>{last.status.toLowerCase()}</span> · {ago(last.createdAt)}
                        </>
                      ) : (
                        "No runs yet"
                      )}
                    </div>
                  </Link>
                );
              })}
            </section>
          )}

          <section className="card overflow-hidden">
            <div className="flex items-center justify-between border-b border-line px-4 py-3">
              <h2 className="text-sm font-semibold">Recent runs</h2>
              <span className="text-xs text-muted">Across all projects</span>
            </div>
            {runs.length === 0 && <p className="px-4 py-6 text-sm text-muted">No runs yet. Open a module and start an agent from its Run tab.</p>}
            {runs.map((r) => (
              <Link
                key={r.id}
                href={`/runs/${r.id}?m=${r.module.id}`}
                className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-4 border-b border-line px-4 py-2.5 last:border-b-0 hover:bg-hover"
              >
                <span className={`badge ${r.status === "DONE" ? "b-ok" : r.status === "FAILED" ? "b-blocker" : "b-accent"}`}>
                  {r.status === "DONE" ? "Done" : r.status === "FAILED" ? "Failed" : r.status === "QUEUED" ? "Queued" : "Running"}
                </span>
                <span className="min-w-0">
                  <span className="block truncate text-[13.5px] font-medium">
                    {AGENT[r.agent] ?? r.agent} · {r.module.name}
                  </span>
                  <span className="block truncate text-xs text-muted">
                    {r.module.project.name} · {r.log.trim().split("\n").at(-1)?.replace(/^\S+\s+/, "")}
                  </span>
                </span>
                <span className="text-xs text-muted">{ago(r.createdAt)}</span>
              </Link>
            ))}
          </section>
        </div>

        {can(me, "QA") && (
          <form action={createProject} className="card grid content-start gap-3 p-4">
            <h2 className="text-[15px] font-semibold">New project</h2>
            <p className="-mt-1 text-xs text-muted">One project per app. Add its modules (features or stories) next.</p>
            <label className="grid gap-1 text-sm">
              Name
              <input id="project-name" name="name" required className="field" placeholder="FoodGo" />
            </label>
            <button className="btn btn-primary">Create project</button>
          </form>
        )}
      </div>
    </div>
  );
}

export default function Home() {
  return (
    <Suspense fallback={<p className="text-muted">Loading projects…</p>}>
      <Overview />
    </Suspense>
  );
}
