import { Suspense } from "react";
import { db } from "@/lib/db";
import { requireUser, ROLE_LABEL, ROLES } from "@/lib/auth";
import { deleteUser, setUserRole } from "../auth-actions";
import { NewUserForm, ResetPasswordForm } from "../auth-forms";

async function Users() {
  const me = await requireUser("ADMIN");
  const users = await db.user.findMany({ orderBy: { createdAt: "asc" } });
  return (
    <div className="grid gap-8 md:grid-cols-[minmax(0,1fr)_300px]">
    <div className="card overflow-x-auto self-start">
      <table className="w-full min-w-[720px] text-sm">
        <thead className="bg-surface-2 text-left">
          <tr className="label">
            <th className="px-3 py-2">User</th>
            <th className="px-3 py-2">Role</th>
            <th className="px-3 py-2">Last sign-in</th>
            <th className="px-3 py-2">Reset password</th>
            <th className="px-3 py-2" />
          </tr>
        </thead>
        <tbody>
          {users.map((u) => (
            <tr key={u.id} className="border-t border-line align-middle">
              <td className="px-3 py-2">
                <b>{u.name}</b>
                {u.id === me.id && <span className="ml-1 text-xs text-muted">(you)</span>}
                <div className="text-xs text-muted">{u.email}</div>
              </td>
              <td className="px-3 py-2">
                <form action={setUserRole} className="flex items-center gap-1.5">
                  <input type="hidden" name="userId" value={u.id} />
                  <select name="role" defaultValue={u.role} aria-label={`Role of ${u.name}`} className="field !w-auto !py-1.5" disabled={u.id === me.id}>
                    {ROLES.map((r) => (
                      <option key={r} value={r}>
                        {ROLE_LABEL[r]}
                      </option>
                    ))}
                  </select>
                  {u.id !== me.id && <button className="btn">Save</button>}
                </form>
              </td>
              <td className="px-3 py-2 text-xs text-muted">
                {u.lastLoginAt ? u.lastLoginAt.toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "Never"}
              </td>
              <td className="px-3 py-2">{u.id !== me.id && <ResetPasswordForm userId={u.id} />}</td>
              <td className="px-3 py-2 text-right">
                {u.id !== me.id && (
                  <form action={deleteUser}>
                    <input type="hidden" name="userId" value={u.id} />
                    <button className="btn !text-blocker">Remove</button>
                  </form>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
    <NewUserForm />
    </div>
  );
}

export default function UsersPage() {
  return (
      <section className="grid content-start gap-4">
        <div>
          <div className="label">Admin</div>
          <h1 className="text-[22px] font-semibold">Users</h1>
          <p className="text-sm text-muted">Admin: everything and users · QA: edit, run agents, review, Jira · Viewer: read only and CSV.</p>
        </div>
        <Suspense fallback={<p className="text-muted">Loading users…</p>}>
          <Users />
        </Suspense>
      </section>
  );
}
