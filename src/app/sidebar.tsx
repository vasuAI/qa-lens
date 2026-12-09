import Link from "next/link";
import { db } from "@/lib/db";
import { getUser, ROLE_LABEL } from "@/lib/auth";
import { logout } from "./auth-actions";
import { SidebarNav } from "./sidebar-nav";
import { ThemeSwitch } from "./theme-switch";

// Stable colour per project, from its id.
const DOTS = ["#e11d48", "#f59e0b", "#10b981", "#6366f1", "#0ea5e9", "#d946ef", "#84cc16"];
const dot = (id: string) => DOTS[[...id].reduce((n, c) => n + c.charCodeAt(0), 0) % DOTS.length];

export async function Sidebar() {
  const user = await getUser();
  if (!user) return null;
  const [projects, live] = await Promise.all([
    // Newest first, so a project or module just added shows at the top.
    db.project.findMany({
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        name: true,
        modules: {
          orderBy: { createdAt: "desc" },
          select: { id: true, name: true, _count: { select: { issues: { where: { status: { not: "FALSE_POSITIVE" } } } } } },
        },
      },
    }),
    db.run.count({ where: { status: { in: ["QUEUED", "RUNNING"] } } }),
  ]);
  const initials = user.name.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();

  return (
    <aside className="flex shrink-0 flex-col gap-5 glass border-b border-line px-3 py-4 md:sticky md:top-0 md:h-screen md:w-[248px] md:overflow-y-auto md:border-r md:border-b-0">
      <Link href="/" className="flex items-center gap-2.5 px-2 font-semibold tracking-tight">
        <span className="grid size-[22px] place-items-center rounded-md bg-ink">
          <span className="size-[9px] rounded-full border-2 border-surface" />
        </span>
        QA Lens
      </Link>
      <SidebarNav
        live={live}
        projects={projects.map((p) => ({
          id: p.id,
          name: p.name,
          dot: dot(p.id),
          modules: p.modules.map((m) => ({ id: m.id, name: m.name, issues: m._count.issues })),
        }))}
        isAdmin={user.role === "ADMIN"}
      />
      <div className="mt-auto flex items-center justify-between px-2.5">
        <span className="text-xs text-muted">Theme</span>
        <ThemeSwitch />
      </div>
      <div className="flex items-center gap-2.5 border-t border-line px-1 pt-3">
        <Link href="/account" className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg p-1 hover:bg-hover">
          <span className="grid size-7 shrink-0 place-items-center rounded-full bg-accent-soft text-[11px] font-semibold text-accent-text">{initials}</span>
          <span className="min-w-0 leading-tight">
            <span className="block truncate text-[13px] font-medium">{user.name}</span>
            <span className="block text-xs text-muted">{ROLE_LABEL[user.role]}</span>
          </span>
        </Link>
        <form action={logout}>
          <button className="btn btn-ghost !h-7 !px-2 text-xs text-muted" title="Sign out">
            Sign out
          </button>
        </form>
      </div>
    </aside>
  );
}
