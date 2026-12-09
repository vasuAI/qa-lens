import { Suspense } from "react";
import { ThemeSwitch } from "../theme-switch";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { db } from "@/lib/db";
import { SetupForm } from "../auth-forms";

async function Setup() {
  await connection();
  if ((await db.user.count()) > 0) redirect("/login");
  return <SetupForm />;
}

export default function SetupPage() {
  return (
    <div className="card mx-auto mt-[12vh] grid w-full max-w-sm gap-5 p-7">
      <div className="flex items-center justify-between"><div className="flex items-center gap-2.5 font-semibold tracking-tight">
        <span className="grid size-[22px] place-items-center rounded-md bg-ink">
          <span className="size-[9px] rounded-full border-2 border-surface" />
        </span>
        QA Lens
      </div><ThemeSwitch /></div>
      <div>
        <h1 className="text-[22px] font-semibold">Set up QA Lens</h1>
        <p className="text-sm text-muted">Create the first admin account. You can add your team after this.</p>
      </div>
      <Suspense fallback={<p className="text-muted">Loading…</p>}>
        <Setup />
      </Suspense>
    </div>
  );
}
