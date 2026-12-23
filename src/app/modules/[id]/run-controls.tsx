"use client";

import { useRouter } from "next/navigation";
import { useTransition } from "react";
import { pauseRun, resumeRun, stopRun } from "@/app/actions";

/** Pause / Resume / Stop for a live agent run. */
export function RunControls({
  runId,
  moduleId,
  status,
  canPause = true,
}: {
  runId: string;
  moduleId: string;
  status: string;
  /** Load runs cannot pause without skewing their numbers. */
  canPause?: boolean;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  if (status !== "QUEUED" && status !== "RUNNING" && status !== "PAUSED") return null;

  const btn =
    "rounded-md border border-line bg-surface px-2 py-1 text-[12px] font-medium text-ink hover:bg-hover disabled:opacity-50";

  const run = (action: (fd: FormData) => Promise<void>) => {
    startTransition(async () => {
      const fd = new FormData();
      fd.set("runId", runId);
      fd.set("moduleId", moduleId);
      await action(fd);
      router.refresh();
    });
  };

  return (
    <div
      className="flex shrink-0 items-center gap-1.5"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      {status === "PAUSED" ? (
        <button type="button" className={btn} disabled={pending} title="Continue this run" onClick={() => run(resumeRun)}>
          {pending ? "…" : "Resume"}
        </button>
      ) : !canPause ? null : (
        <button
          type="button"
          className={btn}
          disabled={pending}
          title="Pause between steps (worker waits)"
          onClick={() => run(pauseRun)}
        >
          {pending ? "…" : "Pause"}
        </button>
      )}
      <button
        type="button"
        className="rounded-md border px-2 py-1 text-[12px] font-medium hover:bg-hover disabled:opacity-50"
        style={{ borderColor: "var(--blocker)", color: "var(--blocker)" }}
        disabled={pending}
        title="Cancel this run"
        onClick={() => run(stopRun)}
      >
        {pending ? "…" : "Stop"}
      </button>
    </div>
  );
}
