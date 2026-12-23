import { existsSync } from "node:fs";
import path from "node:path";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import type { Issue, Run, Severity, TestCase } from "@prisma/client";
import { db } from "@/lib/db";
import { aiMode } from "@/lib/ai";
import { REVIEW_THRESHOLD, SEVERITIES, SEV_LABEL, SEV_VAR } from "@/lib/ui";
import {
  approveAllCases,
  deleteRejectedCases,
  generateCases,
  setCaseStatus,
  setIssueSeverity,
  setIssueStatus,
  startApiRun,
  startApiLoadRun,
  startMobileRun,
  startAccessibilityRun,
  startDesignCompare,
  startWebDesignCompare,
  startWebRun,
  startIosRun,
  deleteModule,
} from "@/app/actions";
import { DeleteButton } from "@/app/delete-button";
import { catalogOf, requestKey, tryParseApiCollection } from "@/lib/api-collection";
import { isFigmaStubUrl } from "@/lib/figma-stub";
import { jiraConfigured } from "@/lib/jira";
import { runDir, runFileUrl } from "@/lib/storage";
import { parseSpec } from "@/lib/openapi";
import { fmtMinutes, LOAD_PRESETS, parseLoadSettings, PRESET_INFO, stagesFor, totalSeconds } from "@/lib/load";
import { readStoryParts } from "@/lib/story-text";
import { can, requireUser } from "@/lib/auth";
import { AutoRefresh, InputsForm, JiraButton, RunCheck } from "./client";
import { RunControls } from "./run-controls";

type Tab = "inputs" | "cases" | "run" | "issues";
const TABS: { key: Tab; label: string }[] = [
  { key: "inputs", label: "Setup" },
  { key: "cases", label: "Test cases" },
  { key: "run", label: "Run" },
  { key: "issues", label: "Issues report" },
];

type Search = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

async function ModuleView({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Search> }) {
  const { id } = await params;
  const sp = await searchParams;
  const me = await requireUser();
  const readOnly = !can(me, "QA");
  const mod = await db.module.findUnique({
    where: { id },
    include: {
      project: true,
      testCases: { orderBy: { code: "asc" } },
      runs: { orderBy: { createdAt: "desc" }, take: 5 },
      issues: { orderBy: [{ severity: "asc" }, { code: "asc" }] },
      jobs: { orderBy: { createdAt: "desc" }, take: 1 },
    },
  });
  if (!mod) notFound();
  // Not from mod.runs: that list only holds the latest few runs.
  const hasMobileRun = (await db.run.count({ where: { moduleId: id, agent: "Mobile", status: "DONE" } })) > 0;
  const hasWebRun = (await db.run.count({ where: { moduleId: id, agent: "Web", status: "DONE" } })) > 0;
  const hasIosRun = (await db.run.count({ where: { moduleId: id, agent: "iOS", status: "DONE" } })) > 0;

  const openIssues = mod.issues.filter((i) => i.status !== "FALSE_POSITIVE");
  const storyLead = readStoryParts({ story: mod.story, acceptanceCriteria: mod.acceptanceCriteria, testData: mod.testData }).story;
  const savedCollection = tryParseApiCollection(mod.project.apiCollection);
  const apiCatalog = savedCollection ? catalogOf(savedCollection.requests) : [];
  let apiPicked: string[] = [];
  try {
    const known = new Set(apiCatalog.map((request) => request.key));
    apiPicked = parseSpec(mod.apiSpec)
      .map((endpoint) => requestKey(endpoint.method, endpoint.path))
      .filter((key) => known.has(key));
  } catch {
    apiPicked = [];
  }
  const fallbackTab: Tab = openIssues.length ? "issues" : mod.testCases.length ? "cases" : "inputs";
  const tab = (TABS.some((t) => t.key === one(sp.tab)) ? one(sp.tab) : fallbackTab) as Tab;
  const job = mod.jobs[0];
  const busy =
    (job && (job.status === "QUEUED" || job.status === "RUNNING" || job.status === "PAUSED")) ||
    mod.runs.some((r) => r.status === "QUEUED" || r.status === "RUNNING" || r.status === "PAUSED");

  return (
    <div className="grid gap-5">
      <AutoRefresh active={busy} />
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[13px] text-muted">
            <Link href={`/projects/${mod.projectId}`} className="hover:text-ink">
              {mod.project.name}
            </Link>{" "}
            / <span className="text-ink">{mod.name}</span>
            {mod.storyKey && <span className="tag ml-2">{mod.storyKey}</span>}
          </div>
          <h1 className="mt-1 text-[22px] font-semibold">{mod.name}</h1>
          {storyLead && <p className="mt-0.5 max-w-3xl text-[13.5px] leading-relaxed text-muted">{storyLead}</p>}
        </div>
        <div className="flex items-center gap-2">
          <span
            className="inline-flex h-6 items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 text-xs text-muted"
            title="Set ANTHROPIC_API_KEY in .env to use Claude; otherwise rule-based mock responses are used."
          >
            {busy && <span className="dot-live" />}
            AI: {aiMode() === "live" ? "Claude" : "mock mode"}
          </span>
          {me.role === "ADMIN" && <DeleteButton action={deleteModule} field="moduleId" id={mod.id} name={mod.name} what="module" />}
        </div>
      </header>

      <nav className="tabbar" aria-label="Module sections">
        {TABS.map((t) => {
          const count =
            t.key === "cases" ? mod.testCases.length : t.key === "issues" ? openIssues.length : t.key === "run" ? mod.runs.length : null;
          return (
            <Link key={t.key} href={`/modules/${mod.id}?tab=${t.key}`} aria-current={tab === t.key ? "page" : undefined}>
              {t.label}
              {count ? <span className="ml-1.5 font-mono text-xs text-faint">{count}</span> : null}
            </Link>
          );
        })}
      </nav>

      {readOnly && (
        <p className="rounded-lg border border-line bg-surface-2 p-3 text-sm text-muted">
          You have view-only access. Ask an admin for the QA role to edit the setup, run agents or review issues.
        </p>
      )}
      {/* A disabled fieldset turns off every form control inside it for viewers; links still work. */}
      <fieldset disabled={readOnly} className="contents">
      {tab === "inputs" && (
        <>
          {one(sp.error) === "story" && (
            <p className="rounded-lg border border-blocker/40 bg-surface p-3 text-sm text-blocker">
              Add a user story or acceptance criteria before generating test cases.
            </p>
          )}
          <InputsForm
            mod={mod}
            catalog={apiCatalog}
            picked={apiPicked}
            initial={one(sp.error) === "story" ? "story" : one(sp.in)}
            builds={{
              android: { name: mod.apkName, id: mod.apkPackage, version: mod.apkVersion, uploadedAt: mod.apkUploadedAt },
              ios: { name: mod.iosName, id: mod.iosBundleId, version: mod.iosVersion, uploadedAt: mod.iosUploadedAt },
            }}
          />
        </>
      )}
      {tab === "cases" && <CasesPanel moduleId={mod.id} cases={mod.testCases} job={job} />}
      {tab === "run" && <RunPanel
          moduleId={mod.id}
          runs={mod.runs}
          cases={mod.testCases}
          hasSpec={!!mod.apiSpec.trim()}
          hasBase={!!mod.apiBaseUrl.trim()}
          apiLoad={mod.apiLoad}
          apk={mod.apkPackage ? `${mod.apkName} · ${mod.apkPackage} v${mod.apkVersion}` : ""}
          figma={mod.figmaUrl}
          hasMobileRun={hasMobileRun}
          webUrl={mod.webUrl}
          hasWebRun={hasWebRun}
          ios={mod.iosBundleId ? `${mod.iosName} · ${mod.iosBundleId} v${mod.iosVersion}` : ""}
          hasIosRun={hasIosRun}
          a11yReports={{ android: await latestA11yReport(mod.id, "Accessibility"), ios: await latestA11yReport(mod.id, "iOS accessibility") }}
        />}
      {tab === "issues" && (
        <IssuesPanel
          moduleId={mod.id}
          issues={mod.issues}
          sp={sp}
          a11yReports={{ android: await latestA11yReport(mod.id, "Accessibility"), ios: await latestA11yReport(mod.id, "iOS accessibility") }}
        />
      )}
      </fieldset>
    </div>
  );
}

// ---------- Test cases ----------

function CasesPanel({
  moduleId,
  cases,
  job,
}: {
  moduleId: string;
  cases: TestCase[];
  job?: { status: string; error: string | null };
}) {
  const running = job && (job.status === "QUEUED" || job.status === "RUNNING" || job.status === "PAUSED");
  const review = cases.filter((c) => c.status === "REVIEW").length;
  const approved = cases.filter((c) => c.status === "APPROVED").length;
  const rejected = cases.filter((c) => c.status === "REJECTED").length;

  return (
    <section className="grid gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted">
          {cases.length
            ? `${cases.length} cases · ${approved} approved · ${review} waiting for review${rejected ? ` · ${rejected} rejected` : ""}`
            : "No test cases yet. The AI drafts them from the story, acceptance criteria and API spec."}
        </p>
        <div className="flex flex-wrap gap-2">
          {rejected > 0 && (
            <form action={deleteRejectedCases}>
              <input type="hidden" name="moduleId" value={moduleId} />
              <button className="btn">Delete rejected</button>
            </form>
          )}
          {review > 0 && (
            <form action={approveAllCases}>
              <input type="hidden" name="moduleId" value={moduleId} />
              <button className="btn">Approve all {review}</button>
            </form>
          )}
          <form action={generateCases}>
            <input type="hidden" name="moduleId" value={moduleId} />
            <button className="btn btn-primary" disabled={!!running}>
              {running ? "Generating…" : cases.length ? "Generate more" : "Generate test cases"}
            </button>
          </form>
        </div>
      </div>

      {running && (
        <p className="rounded-lg border border-line bg-surface p-3 text-sm">AI is writing test cases. This page updates by itself.</p>
      )}
      {job?.status === "FAILED" && (
        <p className="rounded-lg border border-blocker/40 bg-surface p-3 text-sm text-blocker">Generation failed: {job.error}</p>
      )}

      {cases.length > 0 && (
        <div className="card overflow-x-auto">
          <table className="w-full min-w-[760px] text-sm">
            <thead className="bg-surface-2 text-left">
              <tr className="label">
                <th className="px-3 py-2">ID</th>
                <th className="px-3 py-2">Scenario</th>
                <th className="px-3 py-2">Type</th>
                <th className="px-3 py-2">Covers</th>
                <th className="px-3 py-2">Surface</th>
                <th className="px-3 py-2">Review</th>
              </tr>
            </thead>
            <tbody>
              {cases.map((c) => (
                <tr key={c.id} className={`border-t border-line align-top ${c.status === "REJECTED" ? "opacity-50" : ""}`}>
                  <td className="whitespace-nowrap px-3 py-2 font-mono text-xs">{c.code}</td>
                  <td className="px-3 py-2">
                    <details>
                      <summary className="cursor-pointer">{c.title}</summary>
                      <ol className="mt-2 list-decimal pl-5 text-muted">
                        {(c.steps as string[]).map((s, i) => (
                          <li key={i}>{s}</li>
                        ))}
                      </ol>
                      <p className="mt-1 text-muted">
                        <b className="text-ink">Expected:</b> {c.expected}
                      </p>
                    </details>
                  </td>
                  <td className="px-3 py-2">
                    <span className="rounded border border-line px-1.5 py-0.5 text-xs capitalize">{c.type.toLowerCase()}</span>
                  </td>
                  <td className="px-3 py-2 text-muted">{c.covers || "—"}</td>
                  <td className="px-3 py-2 text-muted">{c.surface}</td>
                  <td className="px-3 py-2">
                    <div className="flex gap-1">
                      {(["APPROVED", "REJECTED"] as const).map((s) => (
                        <form key={s} action={setCaseStatus}>
                          <input type="hidden" name="caseId" value={c.id} />
                          <input type="hidden" name="status" value={c.status === s ? "REVIEW" : s} />
                          <button
                            className={`rounded-md border px-2 py-0.5 text-xs font-semibold ${
                              c.status === s
                                ? s === "APPROVED"
                                  ? "border-ok bg-ok text-surface"
                                  : "border-blocker bg-blocker text-surface"
                                : "border-line text-muted hover:border-accent"
                            }`}
                            aria-pressed={c.status === s}
                          >
                            {s === "APPROVED" ? "Approve" : "Reject"}
                          </button>
                        </form>
                      ))}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

// ---------- Run ----------

function RunPanel({
  moduleId,
  runs,
  cases,
  hasSpec,
  hasBase,
  apiLoad,
  apk,
  figma,
  hasMobileRun,
  webUrl,
  hasWebRun,
  ios,
  hasIosRun,
  a11yReports,
}: {
  moduleId: string;
  runs: Run[];
  cases: TestCase[];
  hasSpec: boolean;
  hasBase: boolean;
  apiLoad: string;
  apk: string;
  figma: string;
  hasMobileRun: boolean;
  webUrl: string;
  hasWebRun: boolean;
  ios: string;
  hasIosRun: boolean;
  a11yReports: { android: string | null; ios: string | null };
}) {
  const apiApproved = cases.filter((c) => c.status === "APPROVED" && /api/i.test(c.surface)).length;
  const load = parseLoadSettings(apiLoad);
  // Stub mode: web URL points at /api/figma-stub/…, or URL empty + Figma set — compare builds pages from frame text.
  const stubMode = isFigmaStubUrl(webUrl) || (!webUrl.trim() && !!figma.trim());
  // Each agent has its own queue and device, so they run side by side; only a second run of the same
  // agent (and its Figma compare) has to wait.
  const busy = (...agents: string[]) =>
    runs.some((r) => agents.includes(r.agent) && (r.status === "QUEUED" || r.status === "RUNNING" || r.status === "PAUSED"));
  const BUSY: Record<string, string[]> = { "Web design": ["Web", "Web design"], Mobile: ["Mobile", "Design", "Accessibility"], iOS: ["iOS", "iOS design", "iOS accessibility"] };
  const inputs = (
    <Link href={`/modules/${moduleId}?tab=inputs`} className="text-accent underline">
      Setup
    </Link>
  );
  const check = (
    agent: "web" | "mobile" | "ios",
    name: string,
    label: string,
    on: boolean,
    disabled = false,
    title = "",
  ) => (
    <RunCheck
      moduleId={moduleId}
      agent={agent}
      name={name}
      label={label}
      defaultOn={on}
      disabled={disabled}
      title={title}
    />
  );
  const figmaCheck = (agent: "web" | "mobile" | "ios", what: string) =>
    check(agent, "compareFigma", `Compare ${what} with Figma`, !!figma, !figma, figma ? "" : "Add the Figma link in Setup to turn this on");
  const again = (action: (fd: FormData) => Promise<void>, show: boolean, agent: string, source?: string, label?: string) =>
    figma && show ? (
      <form action={action}>
        <input type="hidden" name="moduleId" value={moduleId} />
        {source && <input type="hidden" name="source" value={source} />}
        <button className="text-xs text-muted underline hover:text-ink disabled:opacity-50" disabled={busy(...BUSY[agent])}>
          {label ?? "Figma changed? Compare the last run again"}
        </button>
      </form>
    ) : null;
  const card = "card grid content-start gap-3 p-4";
  const icon = "grid size-8 place-items-center rounded-lg border border-line bg-surface-2 font-mono text-xs text-muted";

  return (
    <section className="grid gap-5">
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-5">
        <form action={startApiRun} className={card}>
          <input type="hidden" name="moduleId" value={moduleId} />
          <span className={icon}>{"{ }"}</span>
          <div>
            <h2 className="text-[14.5px] font-semibold">API agent</h2>
            <p className="mt-0.5 text-[12.5px] text-muted">
              {!hasSpec ? (
                <>Add an API spec in {inputs} first.</>
              ) : !hasBase ? (
                <>Add the API base URL in {inputs} first.</>
              ) : apiApproved === 0 ? (
                "The APIs saved in Setup are tested directly."
              ) : (
                `${apiApproved} approved API cases become requests and are checked.`
              )}
            </p>
          </div>
          <label className="flex items-center gap-2 text-[12.5px]" title="Responses checked against the spec's schemas; missing or invalid auth, malformed and oversized bodies, parallel calls, and (with two test users) another user's records">
            <input type="checkbox" name="securityChecks" defaultChecked />
            Contract and security checks
          </label>
          <button className="btn" disabled={!hasSpec || !hasBase || busy("API")}>
            {busy("API") ? "Running…" : "Run API agent"}
          </button>
        </form>

        <form action={startApiLoadRun} className={card}>
          <input type="hidden" name="moduleId" value={moduleId} />
          <span className={icon}>RPS</span>
          <div>
            <h2 className="text-[14.5px] font-semibold">API load test</h2>
            <p className="mt-0.5 text-[12.5px] text-muted">
              {!hasBase ? (
                <>Add the API base URL in {inputs} first.</>
              ) : !hasSpec && !load.flow.trim() ? (
                <>Pick the module&apos;s APIs in {inputs} first.</>
              ) : (
                <>
                  {load.users} users, p95 under {load.p95Ms} ms, errors under {load.errorPct}%.{" "}
                  <Link href={`/modules/${moduleId}?tab=inputs&in=api`} className="underline">
                    Change
                  </Link>
                </>
              )}
            </p>
          </div>
          <select name="preset" defaultValue={load.preset} className="field h-8 text-[12.5px]" aria-label="Test type">
            {LOAD_PRESETS.map((p) => (
              <option key={p} value={p}>
                {PRESET_INFO[p].label} · about {fmtMinutes(totalSeconds(stagesFor({ ...load, preset: p })))}
              </option>
            ))}
          </select>
          <button className="btn" disabled={!hasBase || (!hasSpec && !load.flow.trim()) || busy("API load")}>
            {busy("API load") ? "Running…" : "Run load test"}
          </button>
        </form>

        <form action={startWebRun} className={card}>
          <input type="hidden" name="moduleId" value={moduleId} />
          <span className={icon}>www</span>
          <div>
            <h2 className="text-[14.5px] font-semibold">Web agent</h2>
            <p className="mt-0.5 text-[12.5px] text-muted">
              {webUrl ? (
                <span className="break-all">{webUrl}</span>
              ) : stubMode ? (
                <>No web URL — Figma stub will build throwaway pages on compare (or set a URL in {inputs}).</>
              ) : (
                <>Add the web app URL in {inputs} first.</>
              )}
            </p>
          </div>
          {check("web", "useTestAccount", "Log in with the test account", true)}
          {figmaCheck("web", "pages")}
          <button className="btn" disabled={!webUrl || busy(...BUSY["Web design"])}>
            {busy(...BUSY["Web design"]) ? "Running…" : "Run web agent"}
          </button>
        </form>

        <form action={startMobileRun} className={card}>
          <input type="hidden" name="moduleId" value={moduleId} />
          <span className={icon}>APK</span>
          <div>
            <h2 className="text-[14.5px] font-semibold">Android agent</h2>
            <p className="mt-0.5 text-[12.5px] text-muted">{apk || <>Upload an APK in {inputs} first.</>}</p>
          </div>
          {check("mobile", "useTestAccount", "Log in with the test account", true)}
          {check(
            "mobile",
            "freshInstall",
            "Fresh install (clear login / app data)",
            true,
            false,
            "On by default for a clean start. Untick to keep the current login and continue from Home on re-runs.",
          )}
          {figmaCheck("mobile", "screens")}
          {check(
            "mobile",
            "runFunctionalTests",
            "Functional testing",
            true,
            false,
            "Screen probes (content, nav, optional video/search/menus) plus form checks. Story/AC extras when present. Same session when path is set or Fresh install is off.",
          )}
          <button className="btn" disabled={!apk || busy(...BUSY.Mobile)}>
            {busy(...BUSY.Mobile) ? "Running…" : "Run Android agent"}
          </button>
        </form>

        <form action={startIosRun} className={card}>
          <input type="hidden" name="moduleId" value={moduleId} />
          <span className={icon}>iOS</span>
          <div>
            <h2 className="text-[14.5px] font-semibold">iOS agent</h2>
            <p className="mt-0.5 text-[12.5px] text-muted">{ios || <>Upload the .ipa or a simulator build in {inputs} first.</>}</p>
          </div>
          {check("ios", "useTestAccount", "Log in with the test account", true)}
          {check(
            "ios",
            "freshInstall",
            "Fresh install (clear login / app data)",
            true,
            false,
            "On by default for a clean start. Untick to keep the current login and continue from Home on re-runs.",
          )}
          {figmaCheck("ios", "screens")}
          {check(
            "ios",
            "runFunctionalTests",
            "Functional testing",
            true,
            false,
            "Screen probes (content, nav, optional video/search/menus) plus form checks. Story/AC extras when present. Same session when path is set or Fresh install is off.",
          )}
          <button className="btn" disabled={!ios || busy(...BUSY.iOS)}>
            {busy(...BUSY.iOS) ? "Running…" : "Run iOS agent"}
          </button>
        </form>

        {/* Accessibility scan: started by hand, on either platform. Each shares its platform agent's device. */}
        <form action={startAccessibilityRun} className={`${card} sm:col-span-2 xl:col-span-4`}>
          <input type="hidden" name="moduleId" value={moduleId} />
          <span className={icon}>A11Y</span>
          <div>
            <h2 className="text-[14.5px] font-semibold">Accessibility scan</h2>
            <p className="mt-0.5 text-[12.5px] text-muted">
              Screen reader names, tap sizes, contrast, labels and large text on this module&apos;s screens, with a PDF report.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              className="btn"
              name="platform"
              value="Android"
              disabled={!apk || busy(...BUSY.Mobile)}
              title={!apk ? "Upload an APK in Setup first" : busy(...BUSY.Mobile) ? "The Android device is in use" : "Scan on the Android emulator"}
            >
              {busy("Accessibility") ? "Scanning Android…" : busy(...BUSY.Mobile) ? "Android busy…" : "Scan Android"}
            </button>
            <button
              className="btn"
              name="platform"
              value="iOS"
              disabled={!ios || busy(...BUSY.iOS)}
              title={!ios ? "Upload an iOS simulator build in Setup first" : busy(...BUSY.iOS) ? "The iOS simulator is in use" : "Scan on the iOS simulator"}
            >
              {busy("iOS accessibility") ? "Scanning iOS…" : busy(...BUSY.iOS) ? "iOS busy…" : "Scan iOS"}
            </button>
            <span className="flex-1" />
            {a11yReports.android && (
              <a href={a11yReports.android} target="_blank" rel="noreferrer" className="text-[12.5px] text-accent underline">
                Latest Android PDF
              </a>
            )}
            {a11yReports.ios && (
              <a href={a11yReports.ios} target="_blank" rel="noreferrer" className="text-[12.5px] text-accent underline">
                Latest iOS PDF
              </a>
            )}
          </div>
        </form>
      </div>
      <div className="flex flex-wrap justify-end gap-4">
        {again(
          startWebDesignCompare,
          hasWebRun || stubMode,
          "Web design",
          undefined,
          stubMode && !hasWebRun
            ? "Compare Figma stub pages with the design"
            : stubMode
              ? "Figma changed? Rebuild stub pages and compare again"
              : undefined,
        )}
        {again(startDesignCompare, hasMobileRun, "Mobile", "Mobile")}
        {again(startDesignCompare, hasIosRun, "iOS", "iOS")}
      </div>

      <div className="card overflow-hidden">
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <h2 className="text-sm font-semibold">Runs</h2>
          <span className="text-xs text-muted">Latest {runs.length}</span>
        </div>
        {runs.length === 0 && <p className="px-4 py-6 text-sm text-muted">No runs yet. Start an agent above.</p>}
        {runs.map((r) => {
          const pct = r.total ? Math.round((r.completed / r.total) * 100) : r.status === "DONE" ? 100 : 0;
          const tone =
            r.status === "FAILED" || r.status === "CANCELLED"
              ? "b-blocker"
              : r.status === "DONE"
                ? "b-ok"
                : r.status === "PAUSED"
                  ? "b-major"
                  : "b-accent";
          const label =
            r.status === "DONE"
              ? "Done"
              : r.status === "FAILED"
                ? "Failed"
                : r.status === "CANCELLED"
                  ? "Stopped"
                  : r.status === "QUEUED"
                    ? "Queued"
                    : r.status === "PAUSED"
                      ? "Paused"
                      : "Running";
          const steps = r.steps as { file: string }[];
          const last = (r.log.trim().split("\n").at(-1)?.replace(/^\S+\s+/, "") ?? "").replace(
            /^Figma compare skipped:/,
            "Figma compare could not finish:",
          );
          const live = r.status === "RUNNING" || r.status === "QUEUED" || r.status === "PAUSED";
          return (
            <div
              key={r.id}
              className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 border-b border-line px-4 py-3 last:border-b-0 hover:bg-hover sm:grid-cols-[auto_minmax(0,1fr)_120px_auto_auto]"
            >
              <Link href={`/runs/${r.id}?m=${moduleId}`} className="contents">
                <span className={`badge ${tone}`}>{label}</span>
                <span className="min-w-0">
                  <span className="block text-[13.5px] font-medium">
                    {r.agent === "Mobile" ? "Android" : r.agent} run ·{" "}
                    {r.createdAt.toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}
                  </span>
                  <span className="block truncate text-xs text-muted">{last}</span>
                </span>
                <span className={`prog hidden sm:block ${live && r.status !== "PAUSED" ? "live" : ""}`}>
                  <i
                    style={{
                      width: `${pct}%`,
                      background:
                        r.status === "FAILED" || r.status === "CANCELLED"
                          ? "var(--blocker)"
                          : r.status === "DONE"
                            ? "var(--ok)"
                            : r.status === "PAUSED"
                              ? "var(--major)"
                              : "var(--accent)",
                    }}
                  />
                </span>
              </Link>
              <RunControls runId={r.id} moduleId={moduleId} status={r.status} canPause={r.agent !== "API load"} />
              <Link href={`/runs/${r.id}?m=${moduleId}`} className="flex items-center gap-3 text-xs text-muted">
                {steps.length > 0 && <span className="font-mono">{steps.length} shots</span>}
                <span aria-hidden>›</span>
              </Link>
            </div>
          );
        })}
      </div>
    </section>
  );
}

// ---------- Issues ----------

const SEV_BADGE: Record<Severity, string> = { BLOCKER: "b-blocker", CRITICAL: "b-critical", MAJOR: "b-major", MINOR: "b-minor", TRIVIAL: "b-trivial" };

const A11Y_REPORT = "accessibility-report.pdf";

/** PDF of the newest finished accessibility scan of this module on one platform, if it wrote one. */
async function latestA11yReport(moduleId: string, agent: "Accessibility" | "iOS accessibility") {
  const run = await db.run.findFirst({ where: { moduleId, agent, status: "DONE" }, orderBy: { createdAt: "desc" }, select: { id: true } });
  return run && existsSync(path.join(runDir(run.id), A11Y_REPORT)) ? runFileUrl(run.id, A11Y_REPORT) : null;
}

function IssuesPanel({
  moduleId,
  issues,
  sp,
  a11yReports,
}: {
  moduleId: string;
  issues: Issue[];
  sp: Search;
  a11yReports: { android: string | null; ios: string | null };
}) {
  const filter = one(sp.sev) ?? "all";
  const surf = one(sp.surf) ?? "all";
  const visibleBase = issues.filter((i) => (filter === "false" ? i.status === "FALSE_POSITIVE" : i.status !== "FALSE_POSITIVE"));
  const visible = visibleBase
    .filter((i) => (filter === "all" || filter === "false" ? true : filter === "review" ? i.confidence < REVIEW_THRESHOLD : i.severity === filter))
    .filter((i) => surf === "all" || i.surface === surf);
  const selected = visible.find((i) => i.id === one(sp.issue)) ?? visible[0];
  const open = issues.filter((i) => i.status !== "FALSE_POSITIVE");
  const link = (next: { sev?: string; surf?: string; issue?: string }) => {
    const q = { tab: "issues", sev: next.sev ?? filter, surf: next.surf ?? surf, ...(next.issue ? { issue: next.issue } : {}) };
    return `/modules/${moduleId}?${new URLSearchParams(Object.entries(q).filter(([, v]) => v !== "all") as [string, string][])}`;
  };

  if (!issues.length) {
    return (
      <div className="card grid justify-items-start gap-1 p-6">
        <h2 className="text-[15px] font-semibold">No issues yet</h2>
        <p className="text-sm text-muted">Run the API, web or mobile agent from the Run tab; what they find shows up here.</p>
      </div>
    );
  }

  const surfaces = [...new Set(open.map((i) => i.surface))].sort();
  const review = open.filter((i) => i.confidence < REVIEW_THRESHOLD).length;
  const chip = (on: boolean) =>
    `inline-flex h-7 items-center gap-1.5 rounded-lg border px-2.5 text-[12.5px] ${on ? "border-ink bg-ink text-surface" : "border-line bg-surface text-ink-2 hover:bg-hover"}`;

  return (
    <section className="grid gap-4">
      {/* Severity strip: click a number to filter by it */}
      <div className="card grid grid-cols-2 overflow-hidden sm:grid-cols-5">
        {SEVERITIES.map((s) => (
          <Link
            key={s}
            href={link({ sev: filter === s ? "all" : s })}
            className={`border-line px-4 py-3 hover:bg-hover sm:border-r sm:last:border-r-0 ${filter === s ? "bg-surface-2" : ""}`}
          >
            <span className="flex items-center gap-2 text-[12.5px] text-muted">
              <span className="size-2 rounded-[2px]" style={{ background: SEV_VAR[s] }} />
              {SEV_LABEL[s]}
            </span>
            <span className="mt-1 block text-2xl font-semibold tabular-nums tracking-tight">{open.filter((i) => i.severity === s).length}</span>
          </Link>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Link href={link({ surf: "all", sev: filter === "false" || filter === "review" ? "all" : filter })} className={chip(surf === "all" && filter !== "false" && filter !== "review")}>
          All <span className="font-mono text-xs opacity-70">{open.length}</span>
        </Link>
        {surfaces.map((x) => (
          <Link key={x} href={link({ surf: surf === x ? "all" : x })} className={chip(surf === x)}>
            {x} <span className="font-mono text-xs opacity-70">{open.filter((i) => i.surface === x).length}</span>
          </Link>
        ))}
        <Link href={link({ sev: filter === "review" ? "all" : "review" })} className={chip(filter === "review")}>
          Needs review <span className="font-mono text-xs opacity-70">{review}</span>
        </Link>
        <Link href={link({ sev: filter === "false" ? "all" : "false" })} className={chip(filter === "false")}>
          False positives
        </Link>
        <span className="flex-1" />
        {a11yReports.android && (
          <a href={a11yReports.android} target="_blank" rel="noreferrer" className="btn" title="PDF report of the latest Android accessibility scan">
            Android PDF
          </a>
        )}
        {a11yReports.ios && (
          <a href={a11yReports.ios} target="_blank" rel="noreferrer" className="btn" title="PDF report of the latest iOS accessibility scan">
            iOS PDF
          </a>
        )}
        <a href={`/api/modules/${moduleId}/issues.csv`} className="btn">
          Export CSV
        </a>
        {jiraConfigured() ? (
          <JiraButton moduleId={moduleId} label={`Send confirmed to Jira (${issues.filter((i) => i.status === "CONFIRMED" && !i.jiraKey).length})`} />
        ) : (
          <span className="text-xs text-muted" title="Add JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN and JIRA_PROJECT_KEY to .env">
            Jira not set up
          </span>
        )}
      </div>

      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
        <ul className="card overflow-hidden">
          {visible.map((i) => (
            <li key={i.id} className="border-b border-line last:border-b-0">
              <Link
                href={link({ issue: i.id })}
                className={`grid grid-cols-[72px_minmax(0,1fr)_auto] items-center gap-3 px-3.5 py-2.5 ${selected?.id === i.id ? "bg-accent-soft" : "hover:bg-hover"}`}
              >
                <span>
                  <span className={`badge ${SEV_BADGE[i.severity]}`}>{SEV_LABEL[i.severity]}</span>
                </span>
                <span className="min-w-0">
                  <span className={`block truncate text-[13.5px] font-medium ${selected?.id === i.id ? "text-accent-text" : ""}`}>{i.title}</span>
                  <span className="mt-0.5 flex flex-wrap gap-2.5 text-xs text-muted">
                    <span className="font-mono">{i.code}</span>
                    <span>{i.surface}</span>
                    <span>{i.category}</span>
                    {i.status === "CONFIRMED" && <span className="text-ok">✓ Confirmed</span>}
                    {i.confidence < REVIEW_THRESHOLD && i.status === "OPEN" && <span className="text-major">Needs review</span>}
                    {i.jiraKey && <span className="font-mono text-accent">{i.jiraKey}</span>}
                  </span>
                </span>
                <span className={`font-mono text-xs ${i.confidence < REVIEW_THRESHOLD ? "text-major" : "text-faint"}`}>{i.confidence}%</span>
              </Link>
            </li>
          ))}
          {!visible.length && <li className="px-4 py-6 text-sm text-muted">No issues in this filter.</li>}
        </ul>
        {selected && <IssueDetail issue={selected} />}
      </div>
    </section>
  );
}

function IssueDetail({ issue }: { issue: Issue }) {
  const ev = issue.evidence as {
    type?: string;
    request?: string;
    response?: string;
    screenshot?: string | null;
    log?: string | null;
    device?: string;
    build?: string;
    figma?: string | null;
    app?: string;
    diff?: string | null;
    frame?: string;
    figmaLink?: string;
    mismatch?: number | null;
    rows?: { text: string; property: string; design: string; app: string }[];
    url?: string;
    browser?: string;
  };
  const steps = issue.steps as string[];
  const lowConf = issue.confidence < REVIEW_THRESHOLD;
  return (
    <article className="card grid content-start gap-4 p-5">
      <header className="grid gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-mono text-xs text-muted">{issue.code}</span>
          <div className="flex flex-wrap gap-1.5">
            <span className={`badge ${SEV_BADGE[issue.severity]}`}>{SEV_LABEL[issue.severity]}</span>
            <span className="badge b-neutral">{issue.category}</span>
            <span className="badge b-neutral">{issue.surface}</span>
            {lowConf && issue.status === "OPEN" && <span className="badge b-major">Needs review</span>}
            {issue.status === "CONFIRMED" && <span className="badge b-ok">Confirmed</span>}
            {issue.status === "FALSE_POSITIVE" && <span className="badge b-neutral">False positive</span>}
          </div>
        </div>
        <h2 className="text-[17px] font-semibold leading-snug">{issue.title}</h2>
      </header>

      <dl className="grid grid-cols-[84px_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[13.5px]">
        <dt className="text-muted">Expected</dt>
        <dd>{issue.expected}</dd>
        <dt className="text-muted">Actual</dt>
        <dd>{issue.actual}</dd>
      </dl>

      {steps.length > 0 && (
        <div>
          <div className="label mb-2">Steps to reproduce</div>
          <ol className="grid gap-1.5">
            {steps.map((s, i) => (
              <li key={i} className="flex gap-2.5 text-[13.5px]">
                <span className="grid size-5 shrink-0 place-items-center rounded-md border border-line bg-surface-2 font-mono text-[11px] text-muted">{i + 1}</span>
                <span>{s}</span>
              </li>
            ))}
          </ol>
        </div>
      )}

      {ev.type === "api" && (
        <div className="grid gap-2 sm:grid-cols-2">
          {(["request", "response"] as const).map((k) => (
            <div key={k} className="min-w-0">
              <div className="label mb-1">{k}</div>
              <pre className="overflow-x-auto rounded-md border border-line bg-surface-2 p-2.5 font-mono text-xs leading-relaxed">
                {ev[k] || "(empty)"}
              </pre>
            </div>
          ))}
        </div>
      )}

      {ev.type === "design" && (
        <div className="grid gap-3">
          <div className={`grid gap-2 ${ev.diff ? "grid-cols-3" : "grid-cols-2"}`}>
            {(
              [
                ["Figma", ev.figma],
                ["App", ev.app],
                ...(ev.diff ? [["Difference", ev.diff] as const] : []),
              ] as const
            ).map(([name, src]) => (
              <figure key={name} className="min-w-0">
                <figcaption className="label mb-1">{name}</figcaption>
                {src ? (
                  <a href={src} target="_blank" rel="noreferrer">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={src} alt={`${name} for ${issue.title}`} className="w-full rounded-md border border-line" />
                  </a>
                ) : (
                  <div className="aspect-[9/19] rounded-md border border-dashed border-line" />
                )}
              </figure>
            ))}
          </div>
          {!!ev.rows?.length && (
            <div className="overflow-x-auto rounded-md border border-line">
              <table className="w-full text-xs">
                <thead className="bg-surface-2 text-left">
                  <tr>
                    <th className="px-2 py-1.5">Element</th>
                    <th className="px-2 py-1.5">Property</th>
                    <th className="px-2 py-1.5">Figma</th>
                    <th className="px-2 py-1.5">App</th>
                  </tr>
                </thead>
                <tbody>
                  {ev.rows.map((r, i) => (
                    <tr key={i} className="border-t border-line">
                      <td className="px-2 py-1.5">{r.text}</td>
                      <td className="px-2 py-1.5 text-muted">{r.property}</td>
                      <td className="px-2 py-1.5 font-mono">
                        {/colour/i.test(r.property) && <Swatch c={r.design} />}
                        {r.design}
                      </td>
                      <td className="px-2 py-1.5 font-mono">
                        {/colour/i.test(r.property) && <Swatch c={r.app} />}
                        {r.app}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {ev.figmaLink && (
            <a href={ev.figmaLink} target="_blank" rel="noreferrer" className="text-xs text-accent underline">
              Open &quot;{ev.frame}&quot; in Figma
            </a>
          )}
        </div>
      )}

      {ev.type === "web" && (
        <div className="grid gap-3">
          <div className="grid gap-1 text-xs">
            {ev.url && (
              <p className="break-all">
                <span className="label">Page</span>{" "}
                <a href={ev.url} target="_blank" rel="noreferrer" className="font-mono text-accent underline">
                  {ev.url}
                </a>
              </p>
            )}
            {ev.browser && (
              <p>
                <span className="label">Browser</span> <span className="font-mono">{ev.browser}</span>
              </p>
            )}
          </div>
          {ev.screenshot && (
            <a href={ev.screenshot} target="_blank" rel="noreferrer">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={ev.screenshot} alt="Page where the issue was seen" className="max-h-96 w-full rounded-md border border-line object-cover object-top" />
            </a>
          )}
          {ev.log && <pre className="max-h-64 overflow-auto rounded-md border border-line bg-surface-2 p-2.5 font-mono text-xs leading-relaxed">{ev.log}</pre>}
        </div>
      )}

      {ev.type === "mobile" && (
        <div className="grid gap-3 sm:grid-cols-[160px_minmax(0,1fr)]">
          {ev.screenshot ? (
            <a href={ev.screenshot} target="_blank" rel="noreferrer">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={ev.screenshot} alt="Screen where the issue was seen" className="w-full rounded-md border border-line" />
            </a>
          ) : (
            <div className="hidden sm:block" />
          )}
          <div className="grid content-start gap-2 text-xs">
            {ev.build && (
              <p>
                <span className="label">Build</span> <span className="font-mono">{ev.build}</span>
              </p>
            )}
            {ev.device && (
              <p>
                <span className="label">Device</span> <span className="font-mono">{ev.device}</span>
              </p>
            )}
            {ev.log && (
              <pre className="max-h-64 overflow-auto rounded-md border border-line bg-surface-2 p-2.5 font-mono leading-relaxed">{ev.log}</pre>
            )}
          </div>
        </div>
      )}

      <div className="grid gap-1">
        <div className="prog">
          <i style={{ width: `${issue.confidence}%`, background: lowConf ? "var(--major)" : "var(--accent)" }} />
        </div>
        <span className="text-xs text-muted">
          AI confidence {issue.confidence}%{lowConf ? ` · below ${REVIEW_THRESHOLD}%, confirm before sharing` : ""}
          {issue.reasoning ? ` · ${issue.reasoning}` : ""}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
        {issue.status !== "CONFIRMED" && (
          <form action={setIssueStatus}>
            <input type="hidden" name="issueId" value={issue.id} />
            <input type="hidden" name="status" value="CONFIRMED" />
            <button className="btn btn-primary">Confirm bug</button>
          </form>
        )}
        <form action={setIssueStatus}>
          <input type="hidden" name="issueId" value={issue.id} />
          <input type="hidden" name="status" value={issue.status === "FALSE_POSITIVE" ? "OPEN" : "FALSE_POSITIVE"} />
          <button className="btn">{issue.status === "FALSE_POSITIVE" ? "Reopen" : "Mark false positive"}</button>
        </form>
        <form action={setIssueSeverity} className="flex items-center gap-1.5">
          <input type="hidden" name="issueId" value={issue.id} />
          <label htmlFor={`sev-${issue.id}`} className="text-xs text-muted">
            Severity
          </label>
          <select id={`sev-${issue.id}`} name="severity" defaultValue={issue.severity} className="field !w-auto !py-1.5">
            {SEVERITIES.map((s: Severity) => (
              <option key={s} value={s}>
                {SEV_LABEL[s]}
              </option>
            ))}
          </select>
          <button className="btn">Save</button>
        </form>
        {(issue.jiraKey || jiraConfigured()) && (
          <JiraButton issueId={issue.id} jiraKey={issue.jiraKey} jiraUrl={issue.jiraUrl} label="Send to Jira" />
        )}
      </div>
    </article>
  );
}

function Swatch({ c }: { c: string }) {
  const colours = c.match(/#[0-9a-f]{6}/gi) ?? [];
  return (
    <>
      {colours.map((h) => (
        <span key={h} className="mr-1 inline-block size-3 rounded-sm border border-line align-[-2px]" style={{ background: h }} />
      ))}
    </>
  );
}

export default function ModulePage({ params, searchParams }: PageProps<"/modules/[id]">) {
  return (
    <Suspense fallback={<p className="text-muted">Loading module…</p>}>
      <ModuleView params={params} searchParams={searchParams} />
    </Suspense>
  );
}
