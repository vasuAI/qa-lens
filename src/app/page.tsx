import Link from "next/link";
import { Suspense } from "react";
import { connection } from "next/server";
import { db } from "@/lib/db";
import { can, requireUser } from "@/lib/auth";
import { SEV_LABEL, SEV_VAR, SEVERITIES } from "@/lib/ui";
import { createModule, createProject } from "./actions";

const AGENT: Record<string, string> = { Mobile: "Android", iOS: "iOS", Web: "Web", API: "API", "API load": "API load", Design: "Figma · Android", "iOS design": "Figma · iOS", "Web design": "Figma · web" };
const ago = (d: Date) => {
  const m = Math.round((Date.now() - d.getTime()) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};
const RUN = {
  QUEUED: "Queued",
  RUNNING: "Running now",
  PAUSED: "Paused",
  DONE: "Finished",
  FAILED: "Failed",
  CANCELLED: "Stopped",
};

/** A button that opens a one-field form in the browser's own popover (Esc or a click outside closes it). */
function AddForm({ id, action, title, hint, placeholder, projectId, primary }: { id: string; action: (fd: FormData) => Promise<void>; title: string; hint: string; placeholder: string; projectId?: string; primary?: boolean }) {
  return (
    <>
      <button type="button" popoverTarget={id} className={`btn ${primary ? "btn-primary" : ""}`}>
        {title}
      </button>
      <div id={id} popover="auto" role="dialog" aria-label={title} className="card m-auto w-[min(360px,calc(100vw-32px))] p-5 text-ink backdrop:bg-black/40">
        <form action={action} className="grid gap-4">
          <div>
            <h2 className="text-[17px] font-medium">{title}</h2>
            <p className="mt-1 text-[13px] text-muted">{hint}</p>
          </div>
          {projectId && <input type="hidden" name="projectId" value={projectId} />}
          <label className="grid gap-1.5 text-sm font-medium">
            Name
            <input name="name" required autoFocus className="field font-normal" placeholder={placeholder} />
          </label>
          <div className="flex justify-end gap-2">
            <button type="button" popoverTarget={id} popoverTargetAction="hide" className="btn">
              Cancel
            </button>
            <button className="btn btn-primary">Create</button>
          </div>
        </form>
      </div>
    </>
  );
}

async function Overview() {
  await connection();
  const me = await requireUser();
  const [projects, issues, runs] = await Promise.all([
    db.project.findMany({
      orderBy: { createdAt: "desc" },
      include: {
        modules: {
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            name: true,
            story: true,
            _count: { select: { testCases: true } },
            runs: { orderBy: { createdAt: "desc" }, take: 1, select: { id: true, agent: true, status: true, createdAt: true } },
          },
        },
      },
    }),
    db.issue.groupBy({ by: ["moduleId", "severity"], where: { status: { not: "FALSE_POSITIVE" } }, _count: true }),
    db.run.findMany({ orderBy: { createdAt: "desc" }, take: 8, include: { module: { select: { id: true, name: true, project: { select: { name: true } } } } } }),
  ]);
  const open = issues.reduce((n, i) => n + i._count, 0);
  const urgent = issues.filter((i) => i.severity === "BLOCKER" || i.severity === "CRITICAL").reduce((n, i) => n + i._count, 0);
  const canEdit = can(me, "QA");

  return (
    <div className="grid gap-8">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-[24px] leading-tight font-medium">Projects</h1>
          <p className="mt-1 text-ink-2">
            {open} open issue{open === 1 ? "" : "s"}
            {urgent > 0 && `, ${urgent} blocker or critical`}
          </p>
        </div>
        {canEdit && <AddForm id="new-project" action={createProject} title="New project" hint="One project per app. You add its modules next" placeholder="FoodGo" primary />}
      </header>

      {projects.length === 0 && (
        <div className="card p-6">
          <h2 className="text-[17px] font-medium">Start your first project</h2>
          <p className="mt-1 text-ink-2">
            A project holds the modules of one app. To try it with sample data, run <code className="font-mono">npm run db:seed</code>
          </p>
        </div>
      )}

      {projects.map((p) => (
        <section key={p.id} className="grid gap-3">
          <div className="flex items-center justify-between gap-3">
            <h2 className="min-w-0 truncate text-[17px] font-medium">
              <Link href={`/projects/${p.id}`} className="hover:underline">
                {p.name}
              </Link>
            </h2>
            {canEdit && <AddForm id={`new-module-${p.id}`} action={createModule} title="Add module" hint={`One feature or user story of ${p.name}`} placeholder="Checkout and payment" projectId={p.id} />}
          </div>
          {p.modules.length === 0 ? (
            <p className="card p-4 text-ink-2">No modules yet. A module is one feature, like login or checkout</p>
          ) : (
            <div className="card overflow-hidden">
              <table className="w-full table-fixed">
                <thead>
                  <tr className="border-b border-line text-left text-[13px] text-muted">
                    <th className="px-4 py-2.5 font-normal">Module</th>
                    <th className="hidden w-[110px] px-4 py-2.5 font-normal md:table-cell">Test cases</th>
                    <th className="w-[120px] px-4 py-2.5 font-normal sm:w-[160px]">Open issues</th>
                    <th className="hidden w-[190px] px-4 py-2.5 font-normal sm:table-cell">Last run</th>
                  </tr>
                </thead>
                <tbody>
                  {p.modules.map((m) => {
                    const mine = issues.filter((i) => i.moduleId === m.id);
                    const total = mine.reduce((n, i) => n + i._count, 0);
                    const worst = SEVERITIES.map((s) => mine.find((i) => i.severity === s)).find(Boolean);
                    const last = m.runs[0];
                    return (
                      <tr key={m.id} className="border-b border-line last:border-b-0 hover:bg-hover">
                        <td className="px-4 py-3">
                          <Link href={`/modules/${m.id}`} className="font-medium hover:underline">
                            {m.name}
                          </Link>
                          {m.story && <div className="truncate text-[13px] text-muted">{m.story}</div>}
                        </td>
                        <td className="hidden px-4 py-3 tabular-nums md:table-cell">{m._count.testCases}</td>
                        <td className="px-4 py-3">
                          {worst ? (
                            <>
                              <span className="flex items-center gap-2">
                                <span className="size-2 shrink-0 rounded-[2px]" style={{ background: SEV_VAR[worst.severity] }} />
                                {worst._count} {SEV_LABEL[worst.severity].toLowerCase()}
                              </span>
                              {total > worst._count && <span className="pl-4 text-[13px] text-muted">{total - worst._count} more</span>}
                            </>
                          ) : (
                            <span className="text-muted">None</span>
                          )}
                        </td>
                        <td className="hidden px-4 py-3 sm:table-cell">
                          {last ? (
                            <Link href={`/runs/${last.id}?m=${m.id}`} className="hover:underline">
                              {AGENT[last.agent] ?? last.agent}, {ago(last.createdAt)}
                              {last.status !== "DONE" && <span className={`block text-[13px] ${last.status === "FAILED" ? "text-blocker" : "text-ok"}`}>{RUN[last.status]}</span>}
                            </Link>
                          ) : (
                            <span className="text-muted">Not run yet</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ))}

      {runs.length > 0 && (
        <section className="grid gap-3">
          <h2 className="text-[17px] font-medium">Recent runs</h2>
          <div className="card overflow-hidden">
            {runs.map((r) => (
              <Link
                key={r.id}
                href={`/runs/${r.id}?m=${r.module.id}`}
                className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-4 border-b border-line px-4 py-3 last:border-b-0 hover:bg-hover"
              >
                <span className="min-w-0">
                  <span className="block truncate">
                    <span className="font-medium">{AGENT[r.agent] ?? r.agent}</span> on {r.module.name}
                  </span>
                  <span className="block truncate text-[13px] text-muted">
                    {r.module.project.name} · {r.log.trim().split("\n").at(-1)?.replace(/^\S+\s+/, "")}
                  </span>
                </span>
                <span className="text-right text-[13px]">
                  <span className={`block ${r.status === "DONE" ? "" : r.status === "FAILED" ? "text-blocker" : "text-ok"}`}>{RUN[r.status]}</span>
                  <span className="text-muted">{ago(r.createdAt)}</span>
                </span>
              </Link>
            ))}
          </div>
        </section>
      )}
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
