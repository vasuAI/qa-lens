import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { db } from "@/lib/db";
import { createModule, deleteProject } from "@/app/actions";
import { can, requireUser } from "@/lib/auth";
import { SEV_LABEL, SEVERITIES } from "@/lib/ui";
import { DeleteButton } from "@/app/delete-button";

const AGENT: Record<string, string> = { Mobile: "Android", iOS: "iOS", Web: "Web", API: "API", "API load": "API load", Design: "Figma · Android", "iOS design": "Figma · iOS", "Web design": "Figma · web" };
const ago = (d: Date) => {
  const m = Math.round((Date.now() - d.getTime()) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};

async function ProjectView({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const me = await requireUser();
  const project = await db.project.findUnique({
    where: { id },
    include: {
      modules: {
        orderBy: { createdAt: "asc" },
        include: {
          _count: { select: { testCases: true } },
          runs: { orderBy: { createdAt: "desc" }, take: 1, select: { id: true, agent: true, status: true, createdAt: true } },
        },
      },
    },
  });
  if (!project) notFound();
  const ids = project.modules.map((m) => m.id);
  const issues = await db.issue.groupBy({ by: ["moduleId", "severity"], where: { moduleId: { in: ids }, status: { not: "FALSE_POSITIVE" } }, _count: true });
  const count = (moduleId: string, sev?: string) => issues.filter((i) => i.moduleId === moduleId && (!sev || i.severity === sev)).reduce((n, i) => n + i._count, 0);
  const open = ids.reduce((n, m) => n + count(m), 0);
  const tested = project.modules.filter((m) => m.runs.length).length;

  return (
    <div className="grid gap-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="text-[13px] text-muted">
            <Link href="/" className="hover:text-ink">
              Projects
            </Link>{" "}
            / <span className="text-ink">{project.name}</span>
          </div>
          <h1 className="mt-1 text-[22px] font-semibold">{project.name}</h1>
          <p className="mt-0.5 text-[13.5px] text-muted">
            {project.modules.length} module{project.modules.length === 1 ? "" : "s"} · {open} open issue{open === 1 ? "" : "s"} · {tested} of {project.modules.length} tested
          </p>
        </div>
        {me.role === "ADMIN" && <DeleteButton action={deleteProject} field="projectId" id={project.id} name={project.name} what="project" />}
      </header>

      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_300px]">
        {project.modules.length ? (
          <section className="card overflow-x-auto">
            <table className="w-full min-w-[640px] text-[13.5px]">
              <thead>
                <tr className="border-b border-line bg-surface-2 text-left text-xs text-muted">
                  <th className="px-4 py-2.5 font-medium">Module</th>
                  <th className="whitespace-nowrap px-3 py-2.5 font-medium">Test cases</th>
                  <th className="px-3 py-2.5 font-medium">Open issues</th>
                  <th className="whitespace-nowrap px-3 py-2.5 font-medium">Last run</th>
                  <th className="w-6" />
                </tr>
              </thead>
              <tbody>
                {project.modules.map((m) => {
                  const last = m.runs[0];
                  const total = count(m.id);
                  return (
                    <tr key={m.id} className="border-b border-line last:border-b-0 hover:bg-hover">
                      <td className="px-4 py-3">
                        <Link href={`/modules/${m.id}`} className="font-medium hover:underline">
                          {m.name}
                        </Link>
                        {m.storyKey && <span className="tag ml-2">{m.storyKey}</span>}
                        {m.story && <div className="max-w-md truncate text-xs text-muted">{m.story}</div>}
                      </td>
                      <td className="px-3 py-3 font-mono text-xs text-muted">{m._count.testCases || "—"}</td>
                      <td className="px-3 py-3">
                        <div className="flex flex-wrap gap-1">
                          {SEVERITIES.filter((s) => count(m.id, s)).map((s) => (
                            <span key={s} className={`badge b-${s.toLowerCase()}`} title={SEV_LABEL[s]}>
                              {count(m.id, s)} {SEV_LABEL[s]}
                            </span>
                          ))}
                          {!total && <span className="text-xs text-faint">None</span>}
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-3 py-3 text-xs">
                        {last ? (
                          <Link href={`/runs/${last.id}?m=${m.id}`} className="hover:underline">
                            <span className={last.status === "FAILED" ? "text-blocker" : last.status === "DONE" ? "text-ink" : "text-ok"}>
                              {AGENT[last.agent] ?? last.agent} · {last.status.toLowerCase()}
                            </span>
                            <span className="block text-muted">{ago(last.createdAt)}</span>
                          </Link>
                        ) : (
                          <span className="text-faint">Not run yet</span>
                        )}
                      </td>
                      <td className="pr-4 text-faint">
                        <Link href={`/modules/${m.id}`} aria-label={`Open ${m.name}`}>
                          ›
                        </Link>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </section>
        ) : (
          <div className="card grid justify-items-start gap-1 p-6">
            <h2 className="text-[15px] font-semibold">Add the first module</h2>
            <p className="text-sm text-muted">A module is one feature or user story, like &quot;Login&quot; or &quot;Checkout &amp; Payment&quot;. Each gets its own setup, test cases, runs and issues.</p>
          </div>
        )}

        {can(me, "QA") && (
          <form action={createModule} className="card grid content-start gap-3 p-4">
            <h2 className="text-[15px] font-semibold">New module</h2>
            <p className="-mt-1 text-xs text-muted">One feature or user story. You add the story, builds and Figma link next.</p>
            <input type="hidden" name="projectId" value={project.id} />
            <label className="grid gap-1 text-sm">
              Name
              <input id="module-name" name="name" required className="field" placeholder="Checkout and payment" />
            </label>
            <button className="btn btn-primary">Create module</button>
          </form>
        )}
      </div>
    </div>
  );
}

export default function ProjectPage({ params }: PageProps<"/projects/[id]">) {
  return (
    <Suspense fallback={<p className="text-muted">Loading project…</p>}>
      <ProjectView params={params} />
    </Suspense>
  );
}
