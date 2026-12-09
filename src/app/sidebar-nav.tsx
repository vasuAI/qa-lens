"use client";

import Link from "next/link";
import { useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";

type Project = { id: string; name: string; dot: string; modules: { id: string; name: string; issues: number }[] };

export function SidebarNav({ projects, live, isAdmin }: { projects: Project[]; live: number; isAdmin: boolean }) {
  const path = usePathname();
  // Run pages carry their module in ?m= so the sidebar can keep the module selected.
  const search = useSearchParams();
  const runOf = path.startsWith("/runs/") ? search.get("m") : null;
  // Projects fold away: the first (newest) one and the one being viewed start open, the rest closed.
  // A click on the arrow overrides that until the page is reloaded.
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const activeProject = projects.find(
    (p) => path === `/projects/${p.id}` || p.modules.some((m) => path === `/modules/${m.id}` || runOf === m.id),
  )?.id;
  const isOpen = (id: string, i: number) => toggled[id] ?? (i === 0 || id === activeProject);
  const item = (href: string, on: boolean) =>
    `relative flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-[13.5px] ${on ? "bg-accent-soft font-medium text-accent-text before:absolute before:inset-y-1.5 before:-left-3 before:w-[3px] before:rounded-r before:bg-accent" : "text-ink-2 hover:bg-hover"}`;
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
        {projects.map((p, i) => {
          const open = isOpen(p.id, i);
          return (
            <div key={p.id} className="grid gap-0.5">
              <div className="group relative">
                <Link href={`/projects/${p.id}`} className={`${item(`/projects/${p.id}`, path === `/projects/${p.id}`)} pr-8`}>
                  <span className="size-2 shrink-0 rounded-[3px]" style={{ background: p.dot }} />
                  <span className="truncate">{p.name}</span>
                </Link>
                {p.modules.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setToggled((t) => ({ ...t, [p.id]: !open }))}
                    aria-expanded={open}
                    aria-label={`${open ? "Collapse" : "Expand"} ${p.name}`}
                    className="absolute inset-y-0 right-1 my-auto grid size-6 place-items-center rounded-md text-faint hover:bg-hover hover:text-ink"
                  >
                    <svg viewBox="0 0 16 16" className={`size-3.5 transition-transform duration-200 ${open ? "rotate-90" : ""}`} aria-hidden>
                      <path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </button>
                )}
              </div>
              {open &&
                p.modules.map((m) => {
                  const on = path === `/modules/${m.id}` || runOf === m.id;
                  return (
                    <Link key={m.id} href={`/modules/${m.id}`} className={`${item(`/modules/${m.id}`, on)} !pl-8`}>
                      <span className="truncate">{m.name}</span>
                      {m.issues > 0 && <span className="ml-auto font-mono text-xs text-faint">{m.issues}</span>}
                    </Link>
                  );
                })}
            </div>
          );
        })}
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
