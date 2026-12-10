"use client";

import { useSyncExternalStore } from "react";

type Theme = "light" | "dark";
const KEY = "qa-lens-theme";

let current: Theme | undefined;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

function read(): Theme {
  if (!current) {
    current = "light";
    try {
      if (localStorage.getItem(KEY) === "dark") current = "dark";
    } catch {}
  }
  return current;
}

function pick(t: Theme) {
  current = t;
  try {
    if (t === "light") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, t);
  } catch {}
  listeners.forEach((l) => l());
}

/** The picked theme. Astryx's root Theme (providers.tsx) writes it to <html data-theme>. */
export const useThemeMode = () => useSyncExternalStore(subscribe, read, () => "light" as const);

const ICON: Record<Theme, React.ReactNode> = {
  light: (
    <svg viewBox="0 0 24 24" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </svg>
  ),
  dark: (
    <svg viewBox="0 0 24 24" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
      <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
    </svg>
  ),
};

/** Light (default) or Dark. The choice is kept in this browser only. */
export function ThemeSwitch() {
  const theme = useThemeMode();
  return (
    <div role="radiogroup" aria-label="Theme" className="inline-flex gap-0.5 rounded-lg border border-line bg-surface-2 p-0.5">
      {(["light", "dark"] as const).map((t) => (
        <button
          key={t}
          type="button"
          role="radio"
          aria-checked={theme === t}
          title={t === "light" ? "Light" : "Dark"}
          onClick={() => pick(t)}
          className={`grid h-6 w-7 place-items-center rounded-md ${theme === t ? "bg-surface text-ink shadow-sm" : "text-muted hover:text-ink"}`}
        >
          {ICON[t]}
          <span className="sr-only">{t}</span>
        </button>
      ))}
    </div>
  );
}

/** Runs before the page paints, so a saved theme never flashes the other one first. */
export const THEME_INIT = `try{var t=localStorage.getItem("${KEY}");document.documentElement.setAttribute("data-theme",t==="dark"?t:"light")}catch(e){}`;
