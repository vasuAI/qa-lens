/**
 * API load run: plan from the module's API setup and load settings, run it on k6 or the built-in
 * engine, log live numbers, stop on Stop or a runaway error rate, then save the report and file
 * failed limits as Performance issues.
 */
import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { Prisma } from "@prisma/client";
import { db } from "../src/lib/db";
import { runDir } from "../src/lib/storage";
import {
  buildLoadPlan,
  evaluateLoad,
  fmtMinutes,
  inWindow,
  isTestHost,
  LoadCollector,
  loadCaps,
  normaliseLoadSettings,
  parseLoadSettings,
  PRESET_INFO,
  stageAt,
  type LoadPreset,
  type LoadReport,
} from "../src/lib/load";
import { k6Binary, k6Version, startBuiltin, startK6, type Batch, type Created, type Engine } from "./load-engines";
import { CLEANUP_MAX, cleanupCreated } from "./load-cleanup";
import { preflight } from "./load-preflight";

import { LOAD_AGENT } from "../src/lib/load-runs";
export { LOAD_AGENT };
export type RunApiLoadJob = { runId: string; moduleId: string; preset?: LoadPreset };

/** Every request of a run, as CSV, next to its screenshots folder. */
export const LOAD_SAMPLES_FILE = "load-samples.csv";

/** A failed check seen in the last comparable run too is confirmed; seen once, it waits for review. */
const CONFIRMED = 90;
const SEEN_ONCE = 70;
const findingKey = (title: string) => title.split(":")[0].replace(/\d[\d,.]*\s*(ms|s|%|users)?/g, "#").trim();

const stamp = () => new Date().toISOString().slice(11, 19);
const fmtMs = (ms: number) => (ms >= 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);
const clock = (sec: number) => `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(Math.floor(sec % 60)).padStart(2, "0")}`;

async function nextIssueCode(moduleId: string) {
  const rows = await db.issue.findMany({ where: { moduleId }, select: { code: true } });
  const max = rows.reduce((m, r) => Math.max(m, Number(r.code.split("-")[1]) || 0), 0);
  return (n: number) => `QL-${String(max + n).padStart(3, "0")}`;
}

export async function runApiLoad({ runId, moduleId, preset }: RunApiLoadJob) {
  const log: string[] = [];
  const write = async (line: string | null, data: Prisma.RunUpdateInput = {}) => {
    if (line) log.push(`${stamp()}  ${line}`);
    await db.run.update({ where: { id: runId }, data: { ...data, log: log.join("\n") } });
  };
  const status = async () => (await db.run.findUnique({ where: { id: runId }, select: { status: true } }))?.status;

  let engine: Engine | null = null;
  try {
    if ((await status()) === "CANCELLED") return;
    await write("Started", { status: "RUNNING", startedAt: new Date() });
    const mod = await db.module.findUniqueOrThrow({ where: { id: moduleId } });
    const saved = parseLoadSettings(mod.apiLoad);
    const settings = normaliseLoadSettings({ ...saved, ...(preset ? { preset } : {}) });
    const caps = loadCaps();

    const built = buildLoadPlan(mod, settings);
    if (!built.plan) throw new Error(built.errors.join(" "));
    let plan = built.plan;
    const host = new URL(plan.baseUrl).hostname;
    const guarded = !isTestHost(plan.baseUrl);
    if (guarded && !inWindow(settings.window)) throw new Error(`${host} may only take load between ${settings.window} (worker time). Start the run inside that window.`);
    // Tags every request, so the backend team can find this run's traffic and test data in their logs.
    plan.headers = { ...plan.headers, "X-QA-Lens-Run": runId };
    await write(`${PRESET_INFO[settings.preset].label} test: ${PRESET_INFO[settings.preset].question}`);
    await write(`Target ${plan.baseUrl}${guarded ? ` (approved by ${settings.approvedBy}, ${settings.window})` : ""}; every request carries X-QA-Lens-Run: ${runId}`);
    await write(
      `${plan.mode === "flow" ? `Flow of ${plan.steps.length} steps` : `${plan.steps.length} endpoints`}: ${plan.steps.map((s) => s.key).join(" · ")}`,
    );
    for (const st of plan.stages) await write(`Stage: ${st.label}, ${fmtMinutes(st.seconds)}`);
    await write(
      `Limits: p95 under ${fmtMs(settings.p95Ms)}, errors under ${settings.errorPct}%. Caps: ${caps.users} users, ${caps.rps} requests/s; the run stops itself when ${caps.abortErrorPct}% of requests fail for 15 s.`,
    );
    for (const note of plan.notes) await write(note);
    if ((await status()) === "CANCELLED") throw new Error("Stopped by you");
    const checked = await preflight(plan, (line) => write(line));
    if (!checked.plan) {
      if (checked.created.length) await cleanupCreated(plan, checked.created);
      throw new Error(checked.error);
    }
    plan = checked.plan;

    const k6 = settings.engine === "builtin" ? null : k6Binary();
    if (settings.engine === "k6" && !k6) throw new Error("Setup asks for k6, but k6 is not installed on the worker machine (see the README), or set K6_PATH.");
    const collector = new LoadCollector(plan);
    let lastT = 0;
    const created: Created[] = [...checked.created];
    let createdDropped = 0;
    const onBatch = (b: Batch) => {
      for (const s of b.samples) collector.add(s);
      for (const x of b.examples ?? []) collector.addExample(x);
      if (b.bytes) collector.addBytes(b.bytes);
      for (const c of b.created ?? []) {
        if (created.length < CLEANUP_MAX) created.push(c);
        else createdDropped++;
      }
      collector.setUsers(b.t, b.users);
      lastT = Math.max(lastT, b.t);
    };
    const workDir = path.join(runDir(runId), "load");
    engine = k6 ? await startK6(k6, plan, workDir, onBatch) : startBuiltin(plan, onBatch);
    await write(
      k6
        ? `Engine: ${k6Version(k6) || "k6"}`
        : `Engine: built-in (Node, on this machine). Install k6 for bigger loads and numbers closer to the server.`,
      { total: plan.seconds, completed: 0 },
    );

    const startedAt = new Date();
    const began = Date.now();
    let stopped: string | undefined;
    let cancelled = false;
    let badSince: number | null = null;
    let lastLog = 0;
    let finished = false;
    void engine.done.then(() => (finished = true));

    while (!finished) {
      await new Promise((r) => setTimeout(r, 1000));
      const elapsed = (Date.now() - began) / 1000;
      const st = await status();
      if (st === "CANCELLED" && !cancelled) {
        cancelled = true;
        stopped = "Stopped by you";
        engine.stop();
        log.push(`${stamp()}  Stopping: waiting for requests in flight`);
      } else if (st === "PAUSED") {
        // A load test cannot pause without skewing its numbers; the UI hides Pause for it.
        await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
      }
      // Runaway rule: after warm-up, a run where most requests fail is stopped so it does not hammer a broken server.
      const live = collector.live(lastT, 5000);
      if (!stopped && elapsed > 30 && live.count >= 20 && live.errorPct >= caps.abortErrorPct) {
        badSince ??= Date.now();
        if (Date.now() - badSince >= 15_000) {
          stopped = `${live.errorPct}% of requests failed for 15 s, above the ${caps.abortErrorPct}% safety limit`;
          engine.stop();
          log.push(`${stamp()}  Stopping: ${stopped}`);
        }
      } else badSince = null;
      if (!stopped && guarded && !inWindow(settings.window)) {
        stopped = `the approved window ${settings.window} ended`;
        engine.stop();
        log.push(`${stamp()}  Stopping: ${stopped}`);
      }

      if (elapsed - lastLog >= 5 && !cancelled) {
        lastLog = elapsed;
        const stage = stageAt(plan.stages, elapsed)?.stage;
        const users = collector.usersAt(lastT);
        await write(
          `${clock(elapsed)}  ${users} users · ${live.rps} req/s · p95 ${fmtMs(live.p95)} · errors ${live.errorPct}% · ${collector.size} requests${stage ? ` · ${stage.label}` : ""}`,
          { completed: Math.min(plan.seconds, Math.round(elapsed)) },
        );
      } else {
        await write(null, { completed: Math.min(plan.seconds, Math.round(elapsed)) });
      }
    }
    const result = await engine.done;
    engine = null;
    if (result.error && !collector.size) throw new Error(result.error);
    if (result.error) stopped ??= result.error;

    // Records the run created are deleted before the report, so the report says what was left behind.
    if (created.length || createdDropped) {
      await write(`Cleanup: deleting ${created.length} records the run created`);
      const results = await cleanupCreated(plan, created);
      for (const r of results) {
        const failed = Object.entries(r.failed).map(([k, n]) => `${k} × ${n}`).join(", ");
        const line = `Cleanup ${r.step}: deleted ${r.deleted} of ${r.created} records it created${failed ? `; not deleted: ${failed}` : ""}.`;
        plan.notes.push(line);
        await write(line);
      }
      if (createdDropped) {
        const line = `Cleanup: ${createdDropped} more records were created than one run deletes (${CLEANUP_MAX}); find them by the X-QA-Lens-Run header.`;
        plan.notes.push(line);
        await write(line);
      }
    }

    const report: LoadReport = collector.report({
      engine: k6 ? "k6" : "builtin",
      settings,
      startedAt,
      // Sample times are relative to the engine's own start, so its last timestamp is the run length.
      elapsedMs: lastT > 0 ? lastT : Date.now() - began,
      stopped,
    });
    const prevRun = await db.run.findFirst({
      where: { moduleId, agent: LOAD_AGENT, status: "DONE", id: { not: runId } },
      orderBy: { createdAt: "desc" },
      select: { id: true, createdAt: true, results: true },
    });
    const prev = prevRun?.results as unknown as LoadReport | undefined;
    const comparable = prev?.kind === "load" && prev.preset === report.preset && prev.settings.users === report.settings.users && prev.baseUrl === report.baseUrl;
    const evaluation = evaluateLoad(report, comparable && prevRun ? { ...prev, runId: prevRun.id, at: prevRun.createdAt.toISOString() } : undefined);
    report.verdicts = evaluation.verdicts;
    // A run you stopped is partial: it neither files issues nor replaces those of a complete run.
    // Load numbers vary: a problem the last comparable run also showed is confirmed; one seen once waits for review.
    const before = new Set(comparable && prev ? (prev.findings ?? []).map((f) => findingKey(f.title)) : []);
    report.findings = cancelled
      ? []
      : evaluation.findings.map((f) =>
          before.has(findingKey(f.title))
            ? { ...f, confidence: Math.max(f.confidence, CONFIRMED), reasoning: `${f.reasoning} The last comparable run showed it too.` }
            : { ...f, confidence: Math.min(f.confidence, SEEN_ONCE), reasoning: `${f.reasoning} Seen in this run only: run the same test again; if it repeats, the Issue is confirmed.` },
        );
    if (comparable && prevRun && prev) {
      report.previous = { runId: prevRun.id, at: prevRun.createdAt.toISOString(), p95: prev.total.p95, errorPct: prev.total.errorPct, rps: prev.total.rps };
    }

    // Every request as CSV, for a spreadsheet or another tool; the report page links it.
    try {
      await mkdir(runDir(runId), { recursive: true });
      const file = createWriteStream(path.join(runDir(runId), LOAD_SAMPLES_FILE));
      for (const line of collector.csvLines(startedAt.getTime())) if (!file.write(`${line}\n`)) await new Promise<void>((r) => file.once("drain", () => r()));
      await new Promise<void>((resolve, reject) => file.end((err?: Error | null) => (err ? reject(err) : resolve())));
    } catch (err) {
      await write(`Could not save the per-request CSV: ${(err as Error).message}`);
    }

    await write(
      `Done: ${report.total.count} requests in ${fmtMinutes(report.seconds)} · ${report.total.rps} req/s · p95 ${fmtMs(report.total.p95)} · errors ${report.total.errorPct}% · peak ${report.peakUsers} users`,
      { results: report as unknown as Prisma.InputJsonValue },
    );
    const failedVerdicts = report.verdicts.filter((v) => v.status === "FAIL");
    for (const v of failedVerdicts) await write(`Failed: ${v.title} (${v.detail})`);

    // Only unreviewed load issues from earlier runs are replaced; confirmed ones stay.
    const replaced = cancelled
      ? { count: 0 }
      : await db.issue.deleteMany({ where: { moduleId, surface: LOAD_AGENT, status: "OPEN", runId: { not: runId } } });
    if (replaced.count) await write(`Replaced ${replaced.count} unreviewed load issues from earlier runs`);
    const code = await nextIssueCode(moduleId);
    let n = 0;
    for (const f of report.findings) {
      const step = report.steps.find((s) => s.key === f.step);
      n += 1;
      await db.issue.create({
        data: {
          moduleId,
          runId,
          code: code(n),
          title: f.title,
          severity: f.severity,
          category: f.category,
          surface: LOAD_AGENT,
          expected: f.expected,
          actual: f.actual,
          steps: [
            `Open the module's Run tab and start an API load test with the ${PRESET_INFO[report.preset].label} preset`,
            `${report.settings.users} users, ${fmtMinutes(report.settings.minutes * 60)} at peak, ${report.settings.thinkMs} ms between requests`,
            ...(f.step ? [`Watch ${f.step}`] : []),
          ],
          evidence: {
            type: "api",
            request: [
              `${report.preset} test on ${host} with ${report.engine === "k6" ? "k6" : "the built-in engine"}`,
              f.step ?? `${report.steps.length} endpoints`,
              ...report.stages.map((s) => `${s.label}: ${fmtMinutes(s.seconds)}`),
            ].join("\n"),
            response: step
              ? [
                  "Whole run, ramps included:",
                  `${step.count} requests · ${step.rps} req/s`,
                  `p50 ${fmtMs(step.p50)} · p95 ${fmtMs(step.p95)} · p99 ${fmtMs(step.p99)} · max ${fmtMs(step.max)}`,
                  `errors ${step.errorPct}% · ${Object.entries(step.statuses).map(([c, k]) => `${c} × ${k}`).join(", ")}`,
                  ...Object.entries(step.errorKinds).map(([kind, k]) => `${kind} × ${k}`),
                ].join("\n")
              : `${report.total.count} requests · p95 ${fmtMs(report.total.p95)} · errors ${report.total.errorPct}%`,
          },
          confidence: Math.max(0, Math.min(100, Math.round(f.confidence))),
          reasoning: f.reasoning,
        },
      });
    }
    const pass = report.verdicts.filter((v) => v.status === "PASS").length;
    await write(
      `${cancelled ? "Stopped" : "Finished"}: ${pass} passed, ${failedVerdicts.length} failed, ${report.findings.length} issues`,
      cancelled
        ? { status: "CANCELLED", error: "Stopped by you", finishedAt: new Date() }
        : { status: "DONE", finishedAt: new Date(), completed: plan.seconds, ...(stopped ? { error: `Stopped early: ${stopped}` } : {}) },
    );
  } catch (err) {
    engine?.stop();
    console.error("[run-api-load]", err);
    const message = (err as Error).message;
    try {
      const st = await status();
      await write(`Failed: ${message}`, st === "CANCELLED" ? { finishedAt: new Date() } : { status: "FAILED", error: message, finishedAt: new Date() });
    } catch {
      // The run row is gone (module deleted); nothing to record.
    }
  }
}
