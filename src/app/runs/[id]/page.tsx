import { existsSync } from "node:fs";
import path from "node:path";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import type { Severity } from "@prisma/client";
import { db } from "@/lib/db";
import { requireUser } from "@/lib/auth";
import { compareCouldNotFinish, figmaCompareShortReason, hasAttachedFigmaCompare, latestFigmaCompareLog } from "@/lib/figma-compare";
import { runDir, runFileUrl } from "@/lib/storage";
import { REVIEW_THRESHOLD } from "@/lib/ui";
import { AutoRefresh } from "@/app/modules/[id]/client";
import { RunControls } from "@/app/modules/[id]/run-controls";
import type { LoadReport } from "@/lib/load";
import { LoadResults } from "./load-view";

type Step = { n: number; file: string; action: string; screen: string; url?: string; loadMs?: number | null };
type FnResult = { id: string; screen: string; title: string; status: "PASS" | "FAIL" | "SKIP"; expected: string; actual: string; file?: string };

const AGENT_NAME: Record<string, string> = { Accessibility: "Accessibility (Android)", "iOS accessibility": "Accessibility (iOS)", Mobile: "Android", iOS: "iOS", Web: "Web", API: "API", "API load": "API load test", Design: "Figma compare (Android)", "iOS design": "Figma compare (iOS)", "Web design": "Figma compare (web)" };
const COMPARE_OF: Record<string, string> = { Mobile: "Design", iOS: "iOS design", Web: "Web design" };
// Weekday and date chips: tapping through them is rarely what a test is about.
const DATE_TAP = /^Tap "(mon|tue|wed|thu|fri|sat|sun)[a-z]*,? ?\d{0,2}"$|^Tap "\d{1,2}"$/i;

// Android and iOS name unlabelled elements by their class; that means nothing to a reader.
const nice = (action: string) => action.replace(/"(ViewGroup|View|ImageView|FrameLayout|LinearLayout|XCUIElementType\w+|Button|Image|Other)"/, "an unlabelled element");
const clock = (line: string) => line.match(/^(\d\d):(\d\d):(\d\d)/)?.slice(1).map(Number);
const secs = (t?: number[]) => (t ? t[0] * 3600 + t[1] * 60 + t[2] : 0);
const mmss = (s: number) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(Math.round(s % 60)).padStart(2, "0")}`;
const dur = (s: number) => (s >= 60 ? `${Math.floor(s / 60)} min ${Math.round(s % 60)} s` : `${Math.round(s)} s`);
const SEV_ORDER: Severity[] = ["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "TRIVIAL"];

async function RunView({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  await requireUser();
  const run = await db.run.findUnique({ where: { id }, include: { module: { include: { project: true } } } });
  if (!run) notFound();
  const mod = run.module;
  const compareAgent = COMPARE_OF[run.agent];
  const attachedCompare = hasAttachedFigmaCompare(run.log);
  const [issues, legacyCompare] = await Promise.all([
    db.issue.findMany({ where: { runId: run.id }, select: { severity: true, category: true, confidence: true, surface: true } }),
    !attachedCompare && compareAgent ? latestCompare(mod.id, run.agent, compareAgent, run.createdAt) : Promise.resolve(null),
  ]);
  const compare = attachedCompare ? run : legacyCompare;
  const compareIssues = attachedCompare
    ? issues.filter((i) => i.surface === "Design" || i.surface === "iOS design" || i.surface === "Web design")
    : compare
      ? await db.issue.findMany({ where: { runId: compare.id }, select: { severity: true, confidence: true } })
      : [];

  const steps = (run.steps as Step[]) ?? [];
  const isLoad = run.agent === "API load";
  const results = isLoad || !Array.isArray(run.results) ? [] : ((run.results as FnResult[]) ?? []);
  const lines = run.log.split("\n").filter(Boolean);
  const t0 = secs(clock(lines[0] ?? ""));
  const at = (line: string) => Math.max(0, secs(clock(line)) - t0);
  const stepTime = new Map<number, number>();
  for (const l of lines) {
    const m = l.match(/^\S+\s+(\d{2})\s/);
    if (m) stepTime.set(Number(m[1]), at(l));
  }
  const total = run.finishedAt && run.startedAt ? (run.finishedAt.getTime() - run.startedAt.getTime()) / 1000 : at(lines.at(-1) ?? "");
  const find = (re: RegExp) => lines.map((l) => l.match(re)?.[1]).find(Boolean);
  const device = find(/(?:Device|Browser): (.+)$/);
  const build = find(/Installing (.+)$/);
  const target = find(/Target (?:screen|page): "([^"]+)"/);
  const running = run.status === "QUEUED" || run.status === "RUNNING" || run.status === "PAUSED";
  const isExplore = ["Mobile", "iOS", "Web"].includes(run.agent);
  const awaitingReport = isLoad && Array.isArray(run.results) && run.status === "CANCELLED" && stoppedWithin(run.finishedAt, 60_000);

  // ----- what limited or troubled the run (from the agent's own log) -----
  const dateTaps = steps.filter((s) => DATE_TAP.test(s.action)).length;
  const warnings: string[] = [];
  if (steps.length >= 10 && dateTaps / steps.length >= 0.25) {
    warnings.push(
      `${dateTaps} of ${steps.length} steps were taps on date chips, so the explorer ran out of steps early. Add a path in Setup › Advanced, or raise the step limit, to reach the remaining screens.`,
    );
  }
  for (const l of lines) {
    const text = l.replace(/^\S+\s+/, "");
    if (/^(Stuck on|Path step|Path:|Screen kept changing|AI (review|compare) skipped|Figma compare (?:could not finish|skipped):)|could not reach|skipped; could not/i.test(text))
      warnings.push(text);
  }
  const figmaIncomplete = compareCouldNotFinish(compare);
  const compareLog = latestFigmaCompareLog(compare?.log ?? run.log);
  const unmatchedFigma = [...compareLog.matchAll(/No matching Figma frame for: (.+)$/gm)].at(-1)?.[1];
  if (figmaIncomplete) {
    for (let i = warnings.length - 1; i >= 0; i--) {
      if (warnings[i].startsWith("Figma compare skipped:") || warnings[i].startsWith("Figma compare could not finish:")) warnings.splice(i, 1);
    }
    warnings.unshift(`Figma compare could not finish: ${figmaIncomplete}`);
  }

  // ----- screens visited: the first frame of each screen, plus crashes -----
  const seen = new Set<string>();
  const frames = steps.filter((s) => (seen.has(s.screen) ? false : (seen.add(s.screen), true)));
  const crashes = lines.filter((l) => /CRASH after/.test(l)).length;

  // ----- steps, with runs of date taps folded into one row -----
  type Row = { kind: "step"; s: Step; next?: Step } | { kind: "group"; from: Step; count: number; screen: string };
  const rows: Row[] = [];
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (DATE_TAP.test(s.action)) {
      let j = i;
      while (j + 1 < steps.length && DATE_TAP.test(steps[j + 1].action) && steps[j + 1].screen === s.screen) j++;
      if (j > i) {
        rows.push({ kind: "group", from: s, count: j - i + 1, screen: s.screen });
        i = j;
        continue;
      }
    }
    rows.push({ kind: "step", s, next: steps[i + 1] });
  }

  // ----- Figma pairs, from the compare run's log -----
  const pairs = compareLog
    .split("\n")
    .map((l) => l.match(/(?:App|Page) "([^"]+)".*?↔ Figma "([^"]+)" · (\d+)% match/))
    .filter((m): m is RegExpMatchArray => !!m)
    .map((m) => {
      const done = compareLog.match(new RegExp(`Compared "${m[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}" with "[^"]+": (\\d+) text, (\\d+) UI`));
      const n = done ? Number(done[1]) + Number(done[2]) : compareLog.match(new RegExp(`"${m[1]}" with "[^"]+": \\d+ elements matched, (\\d+)`))?.[1];
      return { app: m[1], figma: m[2], match: Number(m[3]), diffs: Number(n ?? 0) };
    });

  const passed = results.filter((r) => r.status === "PASS").length;
  const failed = results.filter((r) => r.status === "FAIL").length;
  const skipped = results.filter((r) => r.status === "SKIP").length;
  const sevCount = (list: { severity: Severity }[]) => SEV_ORDER.map((s) => [s, list.filter((i) => i.severity === s).length] as const).filter(([, n]) => n);
  const runLabel = AGENT_NAME[run.agent] ?? run.agent;
  const A11Y_REPORT = "accessibility-report.pdf";
  const a11yReport = (run.agent === "Accessibility" || run.agent === "iOS accessibility") && existsSync(path.join(runDir(run.id), A11Y_REPORT)) ? runFileUrl(run.id, A11Y_REPORT) : null;
  const statusBadge =
    run.status === "DONE"
      ? "b-ok"
      : run.status === "FAILED" || run.status === "CANCELLED"
        ? "b-blocker"
        : run.status === "PAUSED"
          ? "b-major"
          : "b-accent";
  const statusLabel =
    run.status === "DONE"
      ? "Done"
      : run.status === "FAILED"
        ? "Failed"
        : run.status === "CANCELLED"
          ? "Stopped"
          : run.status === "QUEUED"
            ? "Queued"
            : run.status === "PAUSED"
              ? "Paused"
              : "Running";

  return (
    <div className="grid gap-5">
      {/* Stop marks a load run finished at once; its partial report is written a moment later. */}
      <AutoRefresh active={running || awaitingReport} />
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[13px] text-muted">
            <Link href={`/projects/${mod.projectId}`} className="hover:text-ink">
              {mod.project.name}
            </Link>{" "}
            /{" "}
            <Link href={`/modules/${mod.id}?tab=run`} className="hover:text-ink">
              {mod.name}
            </Link>{" "}
            / <span className="text-ink">Runs</span>
            <span className="tag ml-2">run {run.id.slice(-6)}</span>
          </div>
          <div className="mt-1 flex items-center gap-2.5">
            <h1 className="text-[22px] font-semibold">{runLabel} run</h1>
            <span className={`badge ${statusBadge}`}>{statusLabel}</span>
          </div>
          <p className="mt-0.5 text-[13.5px] text-muted">
            {[run.createdAt.toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }), total ? dur(total) : null, build, device]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <RunControls runId={run.id} moduleId={mod.id} status={run.status} canPause={!isLoad} />
          {a11yReport && (
            <a href={a11yReport} target="_blank" rel="noreferrer" download className="btn btn-primary">
              Download PDF report
            </a>
          )}
          <Link href={`/modules/${mod.id}?tab=run`} className="btn">
            All runs
          </Link>
          <Link href={`/modules/${mod.id}?tab=issues`} className="btn btn-primary">
            Open issues
          </Link>
        </div>
      </header>

      {run.error && (
        <p className="rounded-xl border p-3 text-sm" style={{ borderColor: "var(--blocker)", background: "var(--blocker-bg)", color: "var(--blocker)" }}>
          {run.error}
        </p>
      )}

      {isLoad && (
        <>
          <LoadResults report={Array.isArray(run.results) ? null : (run.results as unknown as LoadReport)} moduleId={mod.id} runId={run.id} running={running || awaitingReport} />
          <details className="card overflow-hidden" open={running}>
            <summary className="flex cursor-pointer list-none items-center justify-between px-4 py-3 text-[13px] text-muted hover:bg-hover">
              <span>Full log · {lines.length} lines</span>
              <span className="btn">Show log</span>
            </summary>
            <pre className="max-h-[480px] overflow-auto border-t border-line bg-surface-2 p-4 font-mono text-xs leading-relaxed">{run.log}</pre>
          </details>
        </>
      )}

      {!isLoad && (
      <>
      {/* ----- phases ----- */}
      <div className="grid gap-3 md:grid-cols-3">
        {isExplore ? (
          <Phase
            title={run.agent === "Web" ? "Crawl" : "Explore"}
            badge={crashes ? [`${crashes} crash${crashes > 1 ? "es" : ""}`, "b-blocker"] : ["No crashes", "b-ok"]}
            big={`${seen.size} ${run.agent === "Web" ? "pages" : "screens"}`}
            small={`in ${steps.length} steps`}
            pct={run.total ? (run.completed / run.total) * 100 : 100}
            color={crashes ? "var(--blocker)" : running ? "var(--accent)" : "var(--ok)"}
            live={running}
            foot={target ? `Target: "${target}"` : "No target screen found"}
            time={steps.length ? dur(stepTime.get(steps.at(-1)!.n) ?? 0) : ""}
          />
        ) : (
          <Phase
            title="Checks"
            badge={[`${issues.length} issue${issues.length === 1 ? "" : "s"}`, issues.length ? "b-major" : "b-ok"]}
            big={`${run.completed} / ${run.total || run.completed}`}
            small="done"
            pct={run.total ? (run.completed / run.total) * 100 : 100}
            color="var(--accent)"
            foot={sevCount(issues).map(([s, n]) => `${n} ${s.toLowerCase()}`).join(" · ") || "Nothing found"}
            time={total ? dur(total) : ""}
          />
        )}
        {isExplore && (
          <Phase
            title="Functional tests"
            badge={
              !results.length
                ? ["None", "b-neutral"]
                : failed
                  ? [`${failed} failed`, "b-blocker"]
                  : passed === results.length
                    ? ["All passed", "b-ok"]
                    : [`${skipped} skipped`, "b-neutral"]
            }
            big={results.length ? `${passed} / ${results.length}` : "—"}
            small={results.length ? `on ${new Set(results.map((r) => r.screen)).size} screen(s)` : "no checks run"}
            pct={results.length ? (passed / results.length) * 100 : 0}
            color={failed ? "var(--blocker)" : skipped && !passed ? "var(--major)" : "var(--ok)"}
            foot={skipped ? `${skipped} skipped` : "Screen probes, forms, story/AC checks"}
            time=""
          />
        )}
        {isExplore && (
          <Phase
            title="Figma compare"
            badge={
              compare
                ? figmaIncomplete
                  ? ["Could not compare", "b-major"]
                  : compare.status === "DONE" || (attachedCompare && compare.status !== "RUNNING" && compare.status !== "QUEUED")
                    ? [`${compareIssues.length} differences`, compareIssues.length ? "b-major" : "b-ok"]
                    : [compare.status.toLowerCase(), "b-accent"]
                : ["Not run", "b-neutral"]
            }
            big={compare ? `${pairs.length} screens` : "—"}
            small={
              compare
                ? figmaIncomplete
                  ? "matched"
                  : "matched to frames"
                : mod.figmaUrl
                  ? "turned off for this run"
                  : "no Figma link"
            }
            pct={compare && !figmaIncomplete ? 100 : 0}
            color="var(--major)"
            foot={
              compare
                ? figmaIncomplete
                  ? figmaCompareShortReason(figmaIncomplete)
                  : sevCount(compareIssues).map(([s, n]) => `${n} ${s.toLowerCase()}`).join(" · ") ||
                    "No differences"
                : ""
            }
            footTitle={figmaIncomplete}
            time={compare?.finishedAt && compare.startedAt ? dur((compare.finishedAt.getTime() - compare.startedAt.getTime()) / 1000) : ""}
          />
        )}
      </div>

      {warnings.slice(0, 4).map((w, i) => (
        <div key={i} className="flex gap-3 rounded-xl border px-4 py-3 text-[13.5px]" style={{ borderColor: "color-mix(in srgb, var(--major) 35%, var(--line))", background: "var(--major-bg)" }}>
          <span style={{ color: "var(--major)" }}>⚠</span>
          <span>{w}</span>
        </div>
      ))}

      {/* ----- screens visited ----- */}
      {frames.length > 0 && (
        <section className="card overflow-hidden">
          <div className="flex items-center justify-between border-b border-line px-4 py-3">
            <h2 className="text-sm font-semibold">{run.agent === "Web" ? "Pages visited" : "Screens visited"}</h2>
            <span className="text-xs text-muted">First frame of each, {frames.length} of {steps.length}</span>
          </div>
          <div className="flex gap-3 overflow-x-auto p-4">
            {frames.map((s) => (
              <a key={s.n} href={`#step-${s.n}`} className={`shrink-0 ${run.agent === "Web" ? "w-56" : "w-32"}`}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={runFileUrl(run.id, s.file)}
                  alt={`Step ${s.n}: ${s.screen}`}
                  loading="lazy"
                  className={`w-full rounded-lg border border-line bg-surface-2 object-cover object-top ${run.agent === "Web" ? "aspect-[16/10]" : "aspect-[9/16]"} ${s.screen === target ? "outline-2 outline-offset-2 outline-[var(--accent)]" : ""}`}
                />
                <span className="mt-1.5 flex justify-between gap-2 text-xs">
                  <b className="truncate font-medium">{s.screen}</b>
                  <span className="font-mono text-faint">#{String(s.n).padStart(2, "0")}</span>
                </span>
                <span className="block truncate text-[11.5px] text-muted">{s.screen === target ? "Target screen" : nice(s.action)}</span>
              </a>
            ))}
          </div>
        </section>
      )}

      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
        {/* ----- steps ----- */}
        <section className="card overflow-hidden">
          <div className="flex items-center justify-between border-b border-line px-4 py-3">
            <h2 className="text-sm font-semibold">Steps</h2>
            <span className="text-xs text-muted">
              {steps.length} steps · {seen.size} {run.agent === "Web" ? "pages" : "screens"}
            </span>
          </div>
          {rows.length === 0 && <p className="px-4 py-6 text-sm text-muted">{running ? "Waiting for the first step…" : "This run has no steps."}</p>}
          {rows.map((r) =>
            r.kind === "group" ? (
              <div key={`g${r.from.n}`} className="grid grid-cols-[18px_40px_minmax(0,1fr)_auto_48px] items-center gap-3 border-b border-line bg-surface-2 px-4 py-2.5 text-[13.5px] text-muted">
                <span>⋯</span>
                <span className="font-mono text-xs text-faint">#{String(r.from.n).padStart(2, "0")}</span>
                <span>{r.count} taps on date chips</span>
                <span className="tag">{r.screen}</span>
                <span className="text-right font-mono text-xs">{mmss(stepTime.get(r.from.n) ?? 0)}</span>
              </div>
            ) : (
              <details key={r.s.n} id={`step-${r.s.n}`} className="group border-b border-line last:border-b-0">
                <summary className="grid cursor-pointer list-none grid-cols-[18px_40px_minmax(0,1fr)_auto_48px] items-center gap-3 px-4 py-2.5 text-[13.5px] hover:bg-hover group-open:bg-accent-soft">
                  <span className={/^CRASH|Press Back/.test(r.s.action) ? "text-faint" : "text-ok"}>{/Press Back/.test(r.s.action) ? "↩" : "✓"}</span>
                  <span className="font-mono text-xs text-faint">#{String(r.s.n).padStart(2, "0")}</span>
                  <span className="truncate group-open:font-medium group-open:text-accent-text">
                    {nice(r.s.action)}
                    {r.next && r.next.screen !== r.s.screen && <span className="text-muted"> → {r.next.screen}</span>}
                  </span>
                  <span className="tag max-w-32 truncate">{r.s.screen}</span>
                  <span className="text-right font-mono text-xs text-muted">{mmss(stepTime.get(r.s.n) ?? 0)}</span>
                </summary>
                <div className="grid gap-4 bg-bg px-4 py-4 sm:grid-cols-[auto_auto_minmax(0,1fr)] sm:pl-[76px]">
                  {[
                    ["Before", r.s],
                    ["After", r.next],
                  ].map(([name, s]) =>
                    s ? (
                      <figure key={name as string} className="m-0">
                        <figcaption className="mb-1.5 text-xs text-muted">{name as string}</figcaption>
                        <a href={runFileUrl(run.id, (s as Step).file)} target="_blank" rel="noreferrer">
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img src={runFileUrl(run.id, (s as Step).file)} alt={`${name}: ${(s as Step).screen}`} loading="lazy" className={`rounded-lg border border-line ${run.agent === "Web" ? "w-64" : "w-32"}`} />
                        </a>
                      </figure>
                    ) : null,
                  )}
                  <dl className="grid content-start gap-1.5 text-[13px]">
                    <div>
                      <dt className="inline text-muted">Screen </dt>
                      <dd className="inline">
                        {r.s.screen}
                        {r.next && r.next.screen !== r.s.screen ? ` → ${r.next.screen}` : " (same screen)"}
                      </dd>
                    </div>
                    {r.next && stepTime.has(r.next.n) && (
                      <div>
                        <dt className="inline text-muted">Took </dt>
                        <dd className="inline font-mono">{(stepTime.get(r.next.n)! - (stepTime.get(r.s.n) ?? 0)).toFixed(0)} s</dd>
                      </div>
                    )}
                    {r.s.url && (
                      <div className="break-all">
                        <dt className="inline text-muted">URL </dt>
                        <dd className="inline font-mono text-xs">{r.s.url}</dd>
                      </div>
                    )}
                    {pairs.find((p) => p.app === r.s.screen) && (
                      <div>
                        <dt className="inline text-muted">Figma </dt>
                        <dd className="inline">
                          paired with &quot;{pairs.find((p) => p.app === r.s.screen)!.figma}&quot; · {pairs.find((p) => p.app === r.s.screen)!.match}% match
                        </dd>
                      </div>
                    )}
                  </dl>
                </div>
              </details>
            ),
          )}
        </section>

        <div className="grid gap-4">
          {/* ----- functional tests ----- */}
          {results.length > 0 && (
            <section className="card overflow-hidden">
              <div className="flex items-center justify-between border-b border-line px-4 py-3">
                <h2 className="text-sm font-semibold">Functional tests</h2>
                <span className={`badge ${failed ? "b-blocker" : "b-ok"}`}>{failed ? `${failed} failed` : `${passed} passed`}</span>
              </div>
              {results.map((r, i) => (
                <div key={i} className="grid grid-cols-[40px_minmax(0,1fr)_auto] items-center gap-3 border-b border-line px-4 py-2.5 last:border-b-0">
                  {r.file ? (
                    <a href={runFileUrl(run.id, r.file)} target="_blank" rel="noreferrer">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={runFileUrl(run.id, r.file)} alt="" loading="lazy" className="h-16 w-10 rounded-md border border-line object-cover object-top" />
                    </a>
                  ) : (
                    <span />
                  )}
                  <span className="min-w-0 text-[13px]">
                    <span className="block">{r.title}</span>
                    <span className="block truncate text-xs text-muted">
                      {r.screen} · {r.actual}
                    </span>
                  </span>
                  <span className={`badge ${r.status === "PASS" ? "b-ok" : r.status === "FAIL" ? "b-blocker" : "b-neutral"}`}>
                    {r.status === "PASS" ? "Pass" : r.status === "FAIL" ? "Fail" : "Skip"}
                  </span>
                </div>
              ))}
            </section>
          )}

          {/* ----- Figma compare could not finish ----- */}
          {figmaIncomplete && (
            <section className="card overflow-hidden">
              <div className="flex items-center justify-between border-b border-line px-4 py-3">
                <h2 className="text-sm font-semibold">Figma compare</h2>
                <span className="badge b-major">Could not compare</span>
              </div>
              <div className="grid gap-2 px-4 py-3 text-[13.5px]">
                <p>{figmaIncomplete}</p>
                {unmatchedFigma && <p className="text-muted">No matching Figma frame for: {unmatchedFigma}</p>}
                <Link href={`/modules/${mod.id}?tab=issues`} className="text-xs text-muted hover:text-ink">
                  Open the issue ›
                </Link>
              </div>
            </section>
          )}

          {/* ----- Figma pairs ----- */}
          {pairs.length > 0 && (
            <section className="card overflow-hidden">
              <div className="flex items-center justify-between border-b border-line px-4 py-3">
                <h2 className="text-sm font-semibold">Figma compare</h2>
                {compare && compare.id !== run.id ? (
                  <Link href={`/runs/${compare.id}?m=${mod.id}`} className="text-xs text-muted hover:text-ink">
                    match · differences ›
                  </Link>
                ) : (
                  <Link href={`/modules/${mod.id}?tab=issues`} className="text-xs text-muted hover:text-ink">
                    differences ›
                  </Link>
                )}
              </div>
              {pairs.map((p) => (
                <div key={p.app} className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-3 border-b border-line px-4 py-2.5 text-[13px] last:border-b-0">
                  <span className="truncate">
                    {p.app} ↔ {p.figma}
                    {p.match < 80 && <span className="ml-1.5 text-xs text-major">needs review</span>}
                  </span>
                  <span className="font-mono text-xs text-muted">{p.match}%</span>
                  <span className={`badge ${p.diffs >= 8 ? "b-major" : p.diffs ? "b-minor" : "b-ok"}`}>{p.diffs}</span>
                </div>
              ))}
              {compareIssues.some((i) => i.confidence < REVIEW_THRESHOLD) && (
                <p className="border-t border-line px-4 py-2.5 text-xs text-muted">
                  {compareIssues.filter((i) => i.confidence < REVIEW_THRESHOLD).length} differences come from screens matched below 80% and are marked Needs review.
                </p>
              )}
            </section>
          )}

          {/* ----- log ----- */}
          <details className="card overflow-hidden">
            <summary className="flex cursor-pointer list-none items-center justify-between px-4 py-3 text-[13px] text-muted hover:bg-hover">
              <span>Full log · {lines.length} lines</span>
              <span className="btn">Show log</span>
            </summary>
            <pre className="max-h-[480px] overflow-auto border-t border-line bg-surface-2 p-4 font-mono text-xs leading-relaxed">{run.log}</pre>
          </details>
        </div>
      </div>
      </>
      )}
    </div>
  );
}

/** A server page reads the clock once per request; kept out of the component body. */
function stoppedWithin(at: Date | null, ms: number) {
  return !!at && Date.now() - at.getTime() < ms;
}

/** The newest Figma compare of this run's screens: after this run, before the next run of the same agent. */
async function latestCompare(moduleId: string, agent: string, compareAgent: string, after: Date) {
  const next = await db.run.findFirst({ where: { moduleId, agent, createdAt: { gt: after } }, orderBy: { createdAt: "asc" }, select: { createdAt: true } });
  return db.run.findFirst({
    where: { moduleId, agent: compareAgent, createdAt: { gte: after, ...(next ? { lt: next.createdAt } : {}) } },
    orderBy: { createdAt: "desc" },
  });
}

function Phase(p: { title: string; badge: [string, string]; big: string; small: string; pct: number; color: string; foot: string; time: string; live?: boolean; footTitle?: string }) {
  return (
    <div className="card grid min-w-0 content-start gap-2.5 overflow-hidden p-4">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <span className="text-[13.5px] font-semibold">{p.title}</span>
        <span className={`badge shrink-0 ${p.badge[1]}`}>{p.badge[0]}</span>
      </div>
      <div className="min-w-0 text-[22px] font-semibold tracking-tight">
        <span className="align-baseline">{p.big}</span>
        {p.small ? <span className="ml-1.5 align-baseline text-[13px] font-normal text-muted">{p.small}</span> : null}
      </div>
      <div className={`prog ${p.live ? "live" : ""}`}>
        <i style={{ width: `${Math.round(p.pct)}%`, background: p.color }} />
      </div>
      <div className="flex min-w-0 justify-between gap-2 text-xs text-muted">
        <span className="min-w-0 truncate" title={p.footTitle || p.foot}>
          {p.foot}
        </span>
        <span className="shrink-0 font-mono">{p.time}</span>
      </div>
    </div>
  );
}

export default function RunPage({ params }: PageProps<"/runs/[id]">) {
  return (
    <Suspense fallback={<p className="text-muted">Loading run…</p>}>
      <RunView params={params} />
    </Suspense>
  );
}
