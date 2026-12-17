import type { Prisma } from "@prisma/client";
import { db } from "../src/lib/db";
import {
  getBoss,
  QUEUES,
  type GenerateCasesJob,
  type RunApiAgentJob,
  type RunMobileAgentJob,
  type RunDesignCompareJob,
  type RunWebAgentJob,
} from "../src/lib/queue";
import { runWebAgent } from "./web";
import { runWebDesignCompare } from "./web-design";
import { runDesignCompare } from "./design";
import { runMobileAgent } from "./mobile";
import { parseSpec } from "../src/lib/openapi";
import { combineStoryCorpus } from "../src/lib/flow";
import {
  aiMode,
  generateTestCases,
  judgeApiResults,
  planApiChecks,
  type ApiCheck,
  type CheckResult,
} from "../src/lib/ai";
import { honourRunControl, isRunStoppedError, RunStoppedError } from "./run-control";

const REQUEST_TIMEOUT_MS = 15_000;

async function nextCode(moduleId: string, prefix: "TC" | "QL", model: "testCase" | "issue") {
  const rows =
    model === "testCase"
      ? await db.testCase.findMany({ where: { moduleId }, select: { code: true } })
      : await db.issue.findMany({ where: { moduleId }, select: { code: true } });
  const max = rows.reduce((m, r) => Math.max(m, Number(r.code.split("-")[1]) || 0), 0);
  return (n: number) => `${prefix}-${String(max + n).padStart(prefix === "TC" ? 2 : 3, "0")}`;
}

async function handleGenerateCases({ jobId, moduleId }: GenerateCasesJob) {
  await db.job.update({ where: { id: jobId }, data: { status: "RUNNING" } });
  try {
    const mod = await db.module.findUniqueOrThrow({ where: { id: moduleId } });
    const corpus = combineStoryCorpus(mod);
    const endpoints = parseSpec(mod.apiSpec);
    const cases = await generateTestCases({ ...mod, story: corpus.story || mod.story, acceptanceCriteria: corpus.acceptanceCriteria || mod.acceptanceCriteria }, endpoints);
    const code = await nextCode(moduleId, "TC", "testCase");
    await db.testCase.createMany({
      data: cases.map((c, i) => ({
        moduleId,
        code: code(i + 1),
        title: c.title,
        type: c.type,
        surface: c.surface,
        covers: c.covers,
        steps: c.steps,
        expected: c.expected,
      })),
    });
    await db.job.update({ where: { id: jobId }, data: { status: "DONE", finishedAt: new Date() } });
    console.log(`[generate-cases] ${cases.length} cases for module ${moduleId}`);
  } catch (err) {
    await db.job.update({
      where: { id: jobId },
      data: { status: "FAILED", error: (err as Error).message, finishedAt: new Date() },
    });
    console.error("[generate-cases]", err);
  }
}

/** One header per line: `Name: value`. Authorization is kept as given; other names stay as typed. */
function parseAuthHeaders(authHeader: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of authHeader.split(/\r?\n/)) {
    const trimmed = line.trim();
    const splitAt = trimmed.indexOf(":");
    if (splitAt <= 0) continue;
    const name = trimmed.slice(0, splitAt).trim();
    const value = trimmed.slice(splitAt + 1).trim();
    if (!name || !value) continue;
    headers[name] = value;
  }
  return headers;
}

function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    out[name] = /^authorization$/i.test(name) ? `${value.split(/\s+/)[0] || "set"} <redacted>` : value;
  }
  return out;
}

async function executeCheck(baseUrl: string, authHeader: string, check: ApiCheck): Promise<CheckResult> {
  const base = new URL(baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  const url = new URL(check.path.replace(/^\//, ""), base);
  if (url.origin !== base.origin) throw new Error(`Refusing to call ${url.origin}; only ${base.origin} is allowed`);

  const headers: Record<string, string> = { accept: "application/json", ...parseAuthHeaders(authHeader) };
  const body = check.body;
  if (body) headers["content-type"] = "application/json";
  const started = Date.now();
  const safeHeaders = redactHeaders(headers);
  try {
    const res = await fetch(url, {
      method: check.method,
      headers,
      body: body || undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await res.text();
    return { ...check, body, status: res.status, durationMs: Date.now() - started, responseBody: text, requestHeaders: safeHeaders };
  } catch (err) {
    return {
      ...check,
      body,
      status: null,
      durationMs: Date.now() - started,
      responseBody: "",
      networkError: (err as Error).message,
      requestHeaders: safeHeaders,
    };
  }
}

async function handleRunApiAgent({ runId, moduleId }: RunApiAgentJob) {
  const log: string[] = [];
  const note = async (line: string, data: Prisma.RunUpdateInput = {}) => {
    log.push(`${new Date().toISOString().slice(11, 19)}  ${line}`);
    const cur = await db.run.findUnique({ where: { id: runId }, select: { status: true } });
    if (!cur || cur.status === "CANCELLED") throw new RunStoppedError();
    const { status: nextStatus, ...rest } = data;
    const status = cur.status === "PAUSED" ? "PAUSED" : nextStatus === undefined ? undefined : nextStatus;
    await db.run.update({
      where: { id: runId },
      data: { ...rest, ...(status !== undefined ? { status } : {}), log: log.join("\n") },
    });
  };
  try {
    await honourRunControl(runId);
    await note(`Started (AI mode: ${aiMode()})`, { status: "RUNNING", startedAt: new Date() });
    const mod = await db.module.findUniqueOrThrow({ where: { id: moduleId } });
    if (!mod.apiBaseUrl) throw new Error("Add the API base URL in Setup before running the API agent.");
    const endpoints = parseSpec(mod.apiSpec);
    if (!endpoints.length) throw new Error("Upload an OpenAPI/Swagger spec in Setup before running the API agent.");

    const stored = await db.testCase.findMany({
      where: { moduleId, status: "APPROVED", surface: { contains: "API", mode: "insensitive" } },
      orderBy: { code: "asc" },
    });
    const drafted = stored.length
      ? []
      : (await generateTestCases(mod, endpoints)).filter((item) => /api/i.test(item.surface));
    const direct = drafted.length
      ? drafted
      : endpoints.flatMap((endpoint) => {
          const examples = endpoint.examples.length ? endpoint.examples : [{ name: "default", value: undefined as unknown }];
          return examples.map((example) => ({
            title: `${endpoint.method} ${endpoint.path} with ${example.name.replace(/_/g, " ")} input`,
            steps: [`Call ${endpoint.method} ${endpoint.path}`],
            expected: `A success response (${endpoint.successCodes.join(", ") || "2xx"})`,
          }));
        });
    const approved = stored.length
      ? stored
      : direct.map((item, index) => ({
          id: undefined as string | undefined,
          code: `API-${index + 1}`,
          title: item.title,
          steps: item.steps,
          expected: item.expected,
        }));
    if (!approved.length) throw new Error("The saved API spec has no endpoints to call.");
    await note(
      stored.length
        ? `${stored.length} approved API cases, ${endpoints.length} endpoints`
        : `No approved API cases, so the ${endpoints.length} saved endpoints are tested directly`,
    );

    const authHeaders = parseAuthHeaders(mod.apiAuthHeader);
    const authNames = Object.keys(authHeaders);
    if (authNames.length) await note(`Auth headers from Setup: ${authNames.join(", ")}`);
    else await note("No auth headers in Setup.");
    if (mod.apiParams.trim()) {
      await note(`Extra params from Setup: ${mod.apiParams.split(/\r?\n/).filter((l) => l.trim()).length} line(s)`);
    }

    const checks = await planApiChecks(
      mod,
      approved.map((c) => ({ code: c.code, title: c.title, steps: c.steps as string[], expected: c.expected })),
      endpoints,
    );
    await note(`Planned ${checks.length} requests`, { total: checks.length });

    const results: CheckResult[] = [];
    for (const check of checks) {
      const r = await executeCheck(mod.apiBaseUrl, mod.apiAuthHeader, check);
      results.push(r);
      await note(`${check.caseCode}  ${check.method} ${check.path} → ${r.status ?? r.networkError} (${r.durationMs}ms)`, {
        completed: results.length,
      });
    }

    await note("Reviewing results");
    const findings = (await judgeApiResults(results)).filter((f) => f.isIssue);
    const replaced = await db.issue.deleteMany({ where: { moduleId, surface: "API", status: "OPEN", runId: { not: runId } } });
    if (replaced.count) await note(`Replaced ${replaced.count} unreviewed API issues from earlier runs`);
    const code = await nextCode(moduleId, "QL", "issue");
    let n = 0;
    for (const f of findings) {
      const result = results.find((r) => r.caseCode === f.caseCode);
      const tc = approved.find((c) => c.code === f.caseCode);
      n += 1;
      const headerLines = result?.requestHeaders
        ? Object.entries(result.requestHeaders)
            .map(([name, value]) => `${name}: ${value}`)
            .join("\n")
        : "";
      await db.issue.create({
        data: {
          moduleId,
          runId,
          testCaseId: tc?.id,
          code: code(n),
          title: f.title,
          severity: f.severity,
          category: f.category,
          surface: "API",
          expected: f.expected,
          actual: f.actual,
          steps: tc ? (tc.steps as string[]) : [],
          evidence: result
            ? {
                type: "api",
                request: `${result.method} ${result.path}\n${headerLines ? `${headerLines}\n` : ""}${prettyJson(result.body)}`,
                response: `HTTP ${result.status ?? "no response"} · ${result.durationMs}ms\n${prettyJson(result.responseBody).slice(0, 4000)}`,
              }
            : {},
          confidence: Math.max(0, Math.min(100, Math.round(f.confidence))),
          reasoning: f.reasoning,
        },
      });
    }
    await note(`Done: ${findings.length} issues found`, { status: "DONE", finishedAt: new Date() });
  } catch (err) {
    if (isRunStoppedError(err)) {
      console.log(`[run-api-agent] ${runId} stopped by user`);
      log.push(`${new Date().toISOString().slice(11, 19)}  Stopped by you`);
      await db.run.update({
        where: { id: runId },
        data: { status: "CANCELLED", error: "Stopped by you", finishedAt: new Date(), log: log.join("\n") },
      });
      return;
    }
    console.error("[run-api-agent]", err);
    try {
      await note(`Failed: ${(err as Error).message}`, {
        status: "FAILED",
        error: (err as Error).message,
        finishedAt: new Date(),
      });
    } catch (e) {
      if (!isRunStoppedError(e)) throw e;
    }
  }
}

function prettyJson(text: string) {
  if (!text) return "";
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

/** The Figma compare runs right after a web or mobile run, on its screens, when the module has a Figma link. */
async function shouldCompare(data: { runId: string; moduleId: string; compareFigma?: boolean }) {
  if (data.compareFigma === false) return false;
  const [run, mod] = await Promise.all([
    db.run.findUnique({ where: { id: data.runId }, select: { status: true } }),
    db.module.findUnique({ where: { id: data.moduleId }, select: { figmaUrl: true } }),
  ]);
  return run?.status === "DONE" && !!mod?.figmaUrl;
}

async function main() {
  const boss = await getBoss();
  // Only one worker runs, so a run still marked RUNNING now was cut off when the worker stopped
  // (restart, crash, Ctrl-C). Close it so it stops showing as live and does not block its agent.
  const stamp = new Date().toTimeString().slice(0, 8);
  const orphans = await db.run.findMany({
    where: { status: { in: ["RUNNING", "PAUSED"] } },
    select: { id: true, log: true },
  });
  for (const r of orphans) {
    await db.run.update({
      where: { id: r.id },
      data: {
        status: "FAILED",
        finishedAt: new Date(),
        log: `${r.log.trimEnd()}\n${stamp}  Stopped: the worker restarted while this run was in progress. Start it again.\n`,
      },
    });
  }
  if (orphans.length) console.log(`[worker] closed ${orphans.length} run(s) cut off by the last restart`);
  await boss.work<GenerateCasesJob>(QUEUES.generateCases, async (jobs) => {
    for (const job of jobs) await handleGenerateCases(job.data);
  });
  await boss.work<RunApiAgentJob>(QUEUES.runApiAgent, async (jobs) => {
    for (const job of jobs) await handleRunApiAgent(job.data);
  });
  // One device, so mobile runs go one at a time.
  await boss.work<RunMobileAgentJob>(QUEUES.runMobileAgent, { batchSize: 1 }, async (jobs) => {
    for (const { data } of jobs) {
      await runMobileAgent(data.runId, data.moduleId, () => nextCode(data.moduleId, "QL", "issue"), {
        useTestAccount: data.useTestAccount ?? true,
        // Wipe when Run tab "Fresh install" is checked (default on in the UI).
        freshInstall: data.freshInstall === true,
        runFunctionalTests: data.runFunctionalTests !== false,
      });
      if (await shouldCompare(data)) {
        await runDesignCompare(data.runId, data.moduleId, () => nextCode(data.moduleId, "QL", "issue"), "Mobile", { attach: true });
      }
    }
  });
  // iOS simulator: same explorer and functional tests as Android, through WebDriverAgent.
  await boss.work<RunMobileAgentJob>(QUEUES.runIosAgent, { batchSize: 1 }, async (jobs) => {
    for (const { data } of jobs) {
      await runMobileAgent(data.runId, data.moduleId, () => nextCode(data.moduleId, "QL", "issue"), {
        useTestAccount: data.useTestAccount ?? true,
        freshInstall: data.freshInstall === true,
        runFunctionalTests: data.runFunctionalTests !== false,
        platform: "ios",
      });
      if (await shouldCompare(data)) {
        await runDesignCompare(data.runId, data.moduleId, () => nextCode(data.moduleId, "QL", "issue"), "iOS", { attach: true });
      }
    }
  });
  await boss.work<RunDesignCompareJob>(QUEUES.runDesignCompare, { batchSize: 1 }, async (jobs) => {
    for (const { data } of jobs) {
      await runDesignCompare(data.runId, data.moduleId, () => nextCode(data.moduleId, "QL", "issue"), data.source ?? "Mobile", {
        attach: data.attach !== false,
      });
    }
  });
  await boss.work<RunWebAgentJob>(QUEUES.runWebAgent, { batchSize: 1 }, async (jobs) => {
    for (const { data } of jobs) {
      await runWebAgent(data.runId, data.moduleId, () => nextCode(data.moduleId, "QL", "issue"), { useTestAccount: data.useTestAccount ?? true });
      if (await shouldCompare(data)) {
        await runWebDesignCompare(data.runId, data.moduleId, () => nextCode(data.moduleId, "QL", "issue"), { attach: true });
      }
    }
  });
  await boss.work<RunDesignCompareJob>(QUEUES.runWebDesign, { batchSize: 1 }, async (jobs) => {
    for (const { data } of jobs) {
      const web = await db.run.findUnique({ where: { id: data.runId }, select: { agent: true } });
      await runWebDesignCompare(data.runId, data.moduleId, () => nextCode(data.moduleId, "QL", "issue"), {
        attach: web?.agent === "Web",
      });
    }
  });
  console.log(`[worker] ready (AI mode: ${aiMode()})`);
  const shutdown = async () => {
    await boss.stop();
    await db.$disconnect();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
