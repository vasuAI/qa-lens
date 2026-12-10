"use client";

import { useActionState, useState } from "react";
import { changeOwnPassword, createUser, login, resetPassword, setupAdmin, type FormState } from "./auth-actions";

function Status({ state }: { state: FormState }) {
  if (!state) return null;
  return (
    <p role="status" className={`text-sm ${state.ok ? "text-ok" : "text-blocker"}`}>
      {state.message}
    </p>
  );
}

export function LoginForm({ next }: { next: string }) {
  const [state, action, pending] = useActionState<FormState, FormData>(login, null);
  const [shown, setShown] = useState(false);
  return (
    <form action={action} className="grid gap-5">
      <input type="hidden" name="next" value={next} />
      <label className="grid gap-1.5 text-sm font-medium">
        Work email
        <input name="email" type="email" required autoComplete="username" className="field !h-11 font-normal" placeholder="name@company.com" autoFocus />
      </label>
      <div className="grid gap-1.5 text-sm font-medium">
        <label htmlFor="login-password">Password</label>
        <div className="relative">
          <input
            id="login-password"
            name="password"
            type={shown ? "text" : "password"}
            required
            autoComplete="current-password"
            className="field !h-11 !pr-16 font-normal"
          />
          <button
            type="button"
            onClick={() => setShown(!shown)}
            aria-label={shown ? "Hide password" : "Show password"}
            className="absolute inset-y-1 right-1 rounded-md px-3 text-[13px] text-ink-2 hover:bg-hover"
          >
            {shown ? "Hide" : "Show"}
          </button>
        </div>
      </div>
      <button className="btn btn-primary !h-11 !text-sm" disabled={pending}>
        {pending ? "Signing in…" : "Sign in"}
      </button>
      <Status state={state} />
    </form>
  );
}

export function SetupForm() {
  const [state, action, pending] = useActionState<FormState, FormData>(setupAdmin, null);
  return (
    <form action={action} className="grid gap-3">
      <label className="grid gap-1 text-sm">
        Your name
        <input name="name" required autoComplete="name" className="field" autoFocus />
      </label>
      <label className="grid gap-1 text-sm">
        Work email
        <input name="email" type="email" required autoComplete="username" className="field" />
      </label>
      <label className="grid gap-1 text-sm">
        Password (10+ characters, letters and numbers)
        <input name="password" type="password" required minLength={10} autoComplete="new-password" className="field" />
      </label>
      <button className="btn btn-primary justify-center" disabled={pending}>
        {pending ? "Creating…" : "Create admin account"}
      </button>
      <Status state={state} />
    </form>
  );
}

export function NewUserForm() {
  const [state, action, pending] = useActionState<FormState, FormData>(createUser, null);
  return (
    <form action={action} className="grid content-start gap-3 card p-4">
      <h2 className="text-[15px] font-semibold">Add user</h2>
      <label className="grid gap-1 text-sm">
        Name
        <input name="name" required className="field" />
      </label>
      <label className="grid gap-1 text-sm">
        Email
        <input name="email" type="email" required className="field" autoComplete="off" />
      </label>
      <label className="grid gap-1 text-sm">
        Role
        <select name="role" defaultValue="QA" className="field">
          <option value="QA">QA: runs agents, reviews issues</option>
          <option value="VIEWER">Viewer: read only</option>
          <option value="ADMIN">Admin: also manages users</option>
        </select>
      </label>
      <label className="grid gap-1 text-sm">
        Temporary password
        <input name="password" type="password" required minLength={10} className="field" autoComplete="new-password" />
      </label>
      <button className="btn btn-primary justify-center" disabled={pending}>
        {pending ? "Adding…" : "Add user"}
      </button>
      <Status state={state} />
    </form>
  );
}

export function ResetPasswordForm({ userId }: { userId: string }) {
  const [state, action, pending] = useActionState<FormState, FormData>(resetPassword, null);
  return (
    <form action={action} className="flex flex-wrap items-center gap-2">
      <input type="hidden" name="userId" value={userId} />
      <input name="password" type="password" required minLength={10} placeholder="New password" aria-label="New password" className="field !w-40 !py-1.5" autoComplete="new-password" />
      <button className="btn" disabled={pending}>
        Set
      </button>
      {state && <span className={`text-xs ${state.ok ? "text-ok" : "text-blocker"}`}>{state.message}</span>}
    </form>
  );
}

export function ChangePasswordForm() {
  const [state, action, pending] = useActionState<FormState, FormData>(changeOwnPassword, null);
  return (
    <form action={action} className="grid max-w-sm gap-3">
      <label className="grid gap-1 text-sm">
        Current password
        <input name="current" type="password" required autoComplete="current-password" className="field" />
      </label>
      <label className="grid gap-1 text-sm">
        New password (10+ characters, letters and numbers)
        <input name="password" type="password" required minLength={10} autoComplete="new-password" className="field" />
      </label>
      <button className="btn btn-primary justify-center" disabled={pending}>
        {pending ? "Saving…" : "Change password"}
      </button>
      <Status state={state} />
    </form>
  );
}
