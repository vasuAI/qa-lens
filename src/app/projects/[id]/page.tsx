import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { db } from "@/lib/db";
import { createModule } from "@/app/actions";
import { can, requireUser } from "@/lib/auth";

async function ProjectView({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const me = await requireUser();
  const project = await db.project.findUnique({
    where: { id },
    include: {
      modules: {
        orderBy: { createdAt: "asc" },
        include: {
          _count: {
            select: {
              testCases: true,
              issues: { where: { status: { not: "FALSE_POSITIVE" } } },
            },
          },
        },
      },
    },
  });
  if (!project) notFound();

  return (
    <div className="grid gap-8 md:grid-cols-[minmax(0,1fr)_300px]">
      <section className="grid content-start gap-4">
        <div>
          <Link href="/" className="text-sm text-muted hover:text-accent">
            ← Projects
          </Link>
          <h1 className="text-[22px] font-semibold">{project.name}</h1>
        </div>
        {project.modules.length ? (
          <ul className="grid gap-3">
            {project.modules.map((m) => (
              <li key={m.id}>
                <Link
                  href={`/modules/${m.id}`}
                  className="flex flex-wrap items-center justify-between gap-3 card px-4 py-3 hover:bg-hover"
                >
                  <span>
                    <span className="font-semibold">{m.name}</span>
                    {m.storyKey && <span className="ml-2 font-mono text-xs text-muted">{m.storyKey}</span>}
                  </span>
                  <span className="text-sm text-muted">
                    {m._count.testCases} test cases · {m._count.issues} open issues
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <p className="card p-6 text-muted">
            No modules yet. A module is one feature or user story, for example &quot;Checkout &amp; Payment&quot;.
          </p>
        )}
      </section>
      {can(me, "QA") && <form action={createModule} className="grid content-start gap-3 card p-4">
        <h2 className="text-[15px] font-semibold">New module</h2>
        <input type="hidden" name="projectId" value={project.id} />
        <label className="grid gap-1 text-sm">
          Name
          <input id="module-name" name="name" required className="field" placeholder="e.g. Checkout & Payment" />
        </label>
        <button className="btn btn-primary justify-center">Create module</button>
      </form>}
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
