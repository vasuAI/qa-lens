import { Suspense } from "react";
import { ThemeSwitch } from "../theme-switch";
import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { getUser } from "@/lib/auth";
import { LoginForm } from "../auth-forms";

async function Login({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  if ((await db.user.count()) === 0) redirect("/setup");
  if (await getUser()) redirect("/");
  const next = (await searchParams).next;
  return <LoginForm next={typeof next === "string" ? next : "/"} />;
}

export default function LoginPage({ searchParams }: PageProps<"/login">) {
  return (
    <div className="card mx-auto mt-[12vh] grid w-full max-w-sm gap-5 p-7">
      <div className="flex items-center justify-between"><div className="flex items-center gap-2.5 font-semibold tracking-tight">
        <span className="grid size-[22px] place-items-center rounded-md bg-ink">
          <span className="size-[9px] rounded-full border-2 border-surface" />
        </span>
        QA Lens
      </div><ThemeSwitch /></div>
      <div>
        <h1 className="text-[22px] font-semibold">Sign in</h1>
        <p className="mt-1 text-sm text-muted">Use your work account.</p>
      </div>
      <Suspense fallback={<p className="text-muted">Loading…</p>}>
        <Login searchParams={searchParams} />
      </Suspense>
      <p className="text-xs text-muted">No account? Ask your QA Lens admin to add you.</p>
    </div>
  );
}
