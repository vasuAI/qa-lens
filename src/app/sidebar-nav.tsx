"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

type Project = { id: string; name: string; dot: string; modules: { id: string; name: string; issues: number }[] };

export function SidebarNav({ projects, live, isAdmin }: { projects: Project[]; live: number; isAdmin: boolean }) {
  const path = usePathname();
  const item = (href: string, on: boolean) =>
    `flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-[13.5px] ${on ? "bg-surface-2 font-medium text-ink" : "text-ink-2 hover:bg-hover"}`;
  const head = "px-2.5 pb-1 text-[11px] font-medium uppercase tracking-wider text-faint";
  return (
    <nav className="grid gap-5" aria-label="Main">
      <div className="grid gap-0.5">
        <div className={head}>Workspace</div>
        <Link href="/" className={item("/", path === "/")}>
          Projects
          {live > 0 && (
            <span className="ml-auto inline-flex items-center gap-1.5 rounded-full px-2 text-[11px] font-medium text-ok" style={{ background: "var(--ok-bg)" }}>
              <span className="dot-live !size-1.5 !shadow-none" />
              {live} live
            </span>
          )}
        </Link>
      </div>
      <div className="grid gap-0.5">
        <div className={head}>Projects</div>
        {projects.length === 0 && <p className="px-2.5 text-xs text-muted">No projects yet.</p>}
        {projects.map((p) => (
          <div key={p.id} className="grid gap-0.5">
            <Link href={`/projects/${p.id}`} className={item(`/projects/${p.id}`, path === `/projects/${p.id}`)}>
              <span className="size-2 shrink-0 rounded-[3px]" style={{ background: p.dot }} />
              <span className="truncate">{p.name}</span>
            </Link>
            {p.modules.map((m) => {
              const on = path === `/modules/${m.id}`;
              return (
                <Link key={m.id} href={`/modules/${m.id}`} className={`${item(`/modules/${m.id}`, on)} !pl-8`}>
                  <span className="truncate">{m.name}</span>
                  {m.issues > 0 && <span className="ml-auto font-mono text-xs text-faint">{m.issues}</span>}
                </Link>
              );
            })}
          </div>
        ))}
      </div>
      {isAdmin && (
        <div className="grid gap-0.5">
          <div className={head}>Admin</div>
          <Link href="/users" className={item("/users", path === "/users")}>
            Users
          </Link>
        </div>
      )}
    </nav>
  );
}
