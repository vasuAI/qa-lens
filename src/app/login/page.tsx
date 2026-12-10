import { Suspense } from "react";
import { ThemeSwitch } from "../theme-switch";
import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { getUser } from "@/lib/auth";
import { LoginForm } from "../auth-forms";
import { TestSheet } from "./test-sheet";

async function Login({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  if ((await db.user.count()) === 0) redirect("/setup");
  if (await getUser()) redirect("/");
  const next = (await searchParams).next;
  return <LoginForm next={typeof next === "string" ? next : "/"} />;
}

export default function LoginPage({ searchParams }: PageProps<"/login">) {
  return (
    <div className="login-page grid min-h-screen lg:grid-cols-[7fr_minmax(400px,5fr)]">
      {/* First in the page for keyboards and phones; on the right on wide screens. */}
      <div className="flex flex-col justify-between gap-12 bg-surface px-5 py-8 sm:px-12 lg:order-2 lg:px-16 lg:py-10">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2.5 text-base font-semibold">
            <span className="grid size-[22px] place-items-center rounded-md bg-ink">
              <span className="size-[9px] rounded-full border-2 border-surface" />
            </span>
            QA Lens
          </div>
          <ThemeSwitch />
        </div>
        <div className="grid w-full max-w-[360px] gap-6">
          <h1 className="text-[28px] leading-tight font-medium">Sign in</h1>
          <Suspense fallback={<p className="text-muted">Loading…</p>}>
            <Login searchParams={searchParams} />
          </Suspense>
          <p className="text-[13px] text-muted">No account, or forgot your password? Ask your QA Lens admin</p>
        </div>
        <p className="text-[13px] text-muted">Test on staging only, with test accounts</p>
      </div>
      <div className="grid place-items-center overflow-hidden bg-surface-2 px-5 py-10 sm:px-12">
        <TestSheet />
      </div>
    </div>
  );
}
