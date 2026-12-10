"use client";

import { logout } from "./auth-actions";
import { clearRememberedStories } from "./story-memory";

export function SignOutButton() {
  return (
    <form action={logout}>
      <button className="btn btn-ghost !h-7 !px-2 text-xs text-muted" title="Sign out" onClick={() => clearRememberedStories()}>
        Sign out
      </button>
    </form>
  );
}
