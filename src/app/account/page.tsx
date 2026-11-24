import { Suspense } from "react";
import { requireUser, ROLE_LABEL } from "@/lib/auth";
import { ChangePasswordForm } from "../auth-forms";

async function Account() {
  const me = await requireUser();
  return (
    <div className="grid gap-6">
      <div>
        <div className="label">Account</div>
        <h1 className="text-[22px] font-semibold">{me.name}</h1>
        <p className="text-sm text-muted">
          {me.email} · {ROLE_LABEL[me.role]}
        </p>
      </div>
      <ChangePasswordForm />
    </div>
  );
}

export default function AccountPage() {
  return (
    <Suspense fallback={<p className="text-muted">Loading…</p>}>
      <Account />
    </Suspense>
  );
}
