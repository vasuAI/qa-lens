import Link from "next/link";
import { Suspense } from "react";
import { connection } from "next/server";
import { db } from "@/lib/db";
import { createProject } from "./actions";
import { can, requireUser } from "@/lib/auth";

async function ProjectList() {
  await connection();
  await requireUser();
  const projects = await db.project.findMany({
    orderBy: { createdAt: "desc" },
    include: { modules: { select: { id: true, _count: { select: { issues: { where: { status: { not: "FALSE_POSITIVE" } } } } } } } },
  });
  if (!projects.length) {
    return (
      <p className="card p-6 text-muted">
        No projects yet. Create one on the right, or run <code className="font-mono">npm run db:seed</code> to load the
        FoodGo demo.
      </p>
    );
  }
  return (
    <ul className="grid gap-3">
      {projects.map((p) => {
        const issues = p.modules.reduce((n, m) => n + m._count.issues, 0);
        return (
          <li key={p.id}>
            <Link
              href={`/projects/${p.id}`}
              className="flex items-center justify-between gap-4 card px-4 py-3 hover:bg-hover"
            >
              <span className="font-semibold">{p.name}</span>
              <span className="text-sm text-muted">
                {p.modules.length} modules · {issues} open issues
              </span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

export default function Home() {
  return (
    <div className="grid gap-8 md:grid-cols-[minmax(0,1fr)_300px]">
      <section className="grid content-start gap-4">
        <div>
          <div className="label">Workspace</div>
          <h1 className="text-[22px] font-semibold">Projects</h1>
        </div>
        <Suspense fallback={<p className="text-muted">Loading projects…</p>}>
          <ProjectList />
        </Suspense>
      </section>
      <Suspense fallback={null}>
        <NewProject />
      </Suspense>
    </div>
  );
}

async function NewProject() {
  if (!can(await requireUser(), "QA")) return null;
  return (
      <form action={createProject} className="grid content-start gap-3 card p-4">
        <h2 className="text-[15px] font-semibold">New project</h2>
        <label className="grid gap-1 text-sm">
          Name
          <input id="project-name" name="name" required className="field" placeholder="e.g. FoodGo" />
        </label>
        <button className="btn btn-primary justify-center">Create project</button>
      </form>
  );
}
