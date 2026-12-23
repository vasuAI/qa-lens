import { db } from "./db";
import { enqueue, QUEUES } from "./queue";
import { LOAD_PRESETS, measuredTotal, normaliseLoadSettings, parseLoadSettings, stagesFor, totalSeconds, type LoadPreset, type LoadReport } from "./load";

export const LOAD_AGENT = "API load";

/** Creates a load run with the module's saved settings (the preset may be swapped) and queues it. */
export async function queueLoadRun(moduleId: string, preset?: string): Promise<string | null> {
  const mod = await db.module.findUnique({ where: { id: moduleId }, select: { apiLoad: true } });
  if (!mod) return null;
  const picked = (LOAD_PRESETS as readonly string[]).includes(preset ?? "") ? (preset as LoadPreset) : undefined;
  const settings = normaliseLoadSettings({ ...parseLoadSettings(mod.apiLoad), ...(picked ? { preset: picked } : {}) });
  const run = await db.run.create({ data: { moduleId, agent: LOAD_AGENT } });
  // A long soak must not expire and be retried by the queue: that would start the load a second time.
  await enqueue(
    QUEUES.runApiLoad,
    { runId: run.id, moduleId, preset: settings.preset },
    { expireInSeconds: totalSeconds(stagesFor(settings)) + 1800, retryLimit: 0 },
  );
  return run.id;
}

/** A load run as CI reads it: done or not, and pass, fail or not judged. */
export function loadRunSummary(run: { id: string; status: string; error: string | null; results: unknown }, origin: string, issues: number) {
  const report = run.results && !Array.isArray(run.results) && (run.results as LoadReport).kind === "load" ? (run.results as LoadReport) : null;
  const done = ["DONE", "FAILED", "CANCELLED"].includes(run.status);
  const fails = report?.verdicts.filter((v) => v.status === "FAIL").length ?? 0;
  const result = !done ? null : run.status !== "DONE" || !report ? "error" : fails ? "fail" : measuredTotal(report) ? "pass" : "not judged";
  return {
    runId: run.id,
    status: run.status,
    done,
    result,
    error: run.error,
    summary: report
      ? { preset: report.preset, engine: report.engine, requests: report.total.count, errorPct: report.total.errorPct, p95Ms: report.total.p95, rps: report.total.rps, peakUsers: report.peakUsers }
      : null,
    checks: report?.verdicts.map((v) => ({ status: v.status, title: v.title, detail: v.detail })) ?? [],
    issues,
    runUrl: `${origin}/runs/${run.id}`,
    reportUrl: report ? `${origin}/api/runs/${run.id}/load-report` : null,
  };
}
