import type { Prisma } from "@prisma/client";
import { db } from "../src/lib/db";
import {
  getBoss,
  QUEUES,
  type GenerateCasesJob,
  type RunApiAgentJob,
  type RunApiLoadJob,
  type RunMobileAgentJob,
  type RunDesignCompareJob,
  type RunWebAgentJob,
  type RunAccessibilityJob,
} from "../src/lib/queue";
import { runWebAgent } from "./web";
import { runWebDesignCompare } from "./web-design";
import { runDesignCompare } from "./design";
import { runMobileAgent } from "./mobile";
import { runAccessibilityScan } from "./accessibility";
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
import { runApiLoad } from "./api-load";
import { killAllEngines } from "./load-engines";
import { runSecurityChecks, type SecurityFinding } from "./api-security";
import { checkContract, endpointFor } from "../src/lib/contract";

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

async function handleRunApiAgent({ runId, moduleId, security }: RunApiAgentJob) {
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

    // Contract: every 2xx response against the schema the spec documents for it (no AI involved).
    const contract: SecurityFinding[] = [];
    const contractSeen = new Set<string>();
    let contractChecked = 0;
    for (const r of results) {
      if (r.status === null || r.status < 200 || r.status >= 300) continue;
      const endpoint = endpointFor(endpoints, r.method, r.path);
      if (!endpoint?.responseSchemas) continue;
      contractChecked++;
      const problem = checkContract(endpoint, r.status, r.responseBody);
      const key = `${endpoint.method} ${endpoint.path} ${r.status}`;
      if (!problem || contractSeen.has(key)) continue;
      contractSeen.add(key);
      contract.push({
        title: `${endpoint.method} ${endpoint.path} response does not match the spec: ${problem.problems[0]}`,
        severity: "MAJOR",
        category: "Contract",
        expected: `The ${r.status} response matches the schema in the API spec`,
        actual: problem.problems.join("\n"),
        confidence: 90,
        reasoning: "Checked field by field against the response schema in the OpenAPI spec. Apps that read the missing or retyped fields can break.",
        request: `${r.method} ${r.path}\n${prettyJson(r.body)}`,
        response: `HTTP ${r.status} · ${r.durationMs}ms\n${prettyJson(r.responseBody).slice(0, 4000)}`,
      });
    }
    if (contractChecked) await note(`Contract: ${contractChecked} responses checked against the spec, ${contract.length} mismatch${contract.length === 1 ? "" : "es"}`);
    else await note("Contract: the spec has no response schemas, so responses are not checked against it");

    let secure: SecurityFinding[] = [];
    if (security !== false) {
      await honourRunControl(runId);
      const sec = await runSecurityChecks(mod, endpoints, (line) => note(line));
      secure = sec.findings;
      await note(`Security checks: ${sec.ran} requests, ${secure.length} finding${secure.length === 1 ? "" : "s"}`);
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
    for (const f of [...contract, ...secure]) {
      n += 1;
      await db.issue.create({
        data: {
          moduleId,
          runId,
          code: code(n),
          title: f.title,
          severity: f.severity,
          category: f.category,
          surface: "API",
          expected: f.expected,
          actual: f.actual,
          steps: [`Send ${f.request.split("\n")[0]} to ${mod.apiBaseUrl}`],
          evidence: { type: "api", request: f.request, response: f.response },
          confidence: f.confidence,
          reasoning: f.reasoning,
        },
      });
    }
    await note(`Done: ${n} issues found`, { status: "DONE", finishedAt: new Date() });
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
  // With WORKER_QUEUES set, another worker may be running the rest: only this worker's own kinds of run are closed.
  const orphans = await db.run.findMany({
    where: { status: { in: ["RUNNING", "PAUSED"] }, ...(roles.all ? {} : { agent: { in: roles.agents } }) },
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
  if (roles.on(QUEUES.generateCases)) await boss.work<GenerateCasesJob>(QUEUES.generateCases, async (jobs) => {
    for (const job of jobs) await handleGenerateCases(job.data);
  });
  if (roles.on(QUEUES.runApiAgent)) await boss.work<RunApiAgentJob>(QUEUES.runApiAgent, async (jobs) => {
    for (const job of jobs) await handleRunApiAgent(job.data);
  });
  // Load runs go one at a time: two at once would share this machine's network and skew both.
  if (roles.on(QUEUES.runApiLoad)) await boss.work<RunApiLoadJob>(QUEUES.runApiLoad, { batchSize: 1 }, async (jobs) => {
    for (const { data } of jobs) await runApiLoad(data);
  });
  // One device, so mobile runs go one at a time.
  if (roles.on(QUEUES.runMobileAgent)) await boss.work<RunMobileAgentJob>(QUEUES.runMobileAgent, { batchSize: 1 }, async (jobs) => {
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
  if (roles.on(QUEUES.runIosAgent)) await boss.work<RunMobileAgentJob>(QUEUES.runIosAgent, { batchSize: 1 }, async (jobs) => {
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
  // Accessibility scans, started from the Run tab: one queue per platform, so an Android and an
  // iOS scan can run side by side on their own devices, each one at a time.
  if (roles.on(QUEUES.runAccessibility)) await boss.work<RunAccessibilityJob>(QUEUES.runAccessibility, { batchSize: 1 }, async (jobs) => {
    for (const { data } of jobs) await runAccessibilityScan(data.runId, data.moduleId, () => nextCode(data.moduleId, "QL", "issue"), data.screens ?? [], "Android");
  });
  if (roles.on(QUEUES.runIosAccessibility)) await boss.work<RunAccessibilityJob>(QUEUES.runIosAccessibility, { batchSize: 1 }, async (jobs) => {
    for (const { data } of jobs) await runAccessibilityScan(data.runId, data.moduleId, () => nextCode(data.moduleId, "QL", "issue"), data.screens ?? [], "iOS");
  });
  if (roles.on(QUEUES.runDesignCompare)) await boss.work<RunDesignCompareJob>(QUEUES.runDesignCompare, { batchSize: 1 }, async (jobs) => {
    for (const { data } of jobs) {
      await runDesignCompare(data.runId, data.moduleId, () => nextCode(data.moduleId, "QL", "issue"), data.source ?? "Mobile", {
        attach: data.attach !== false,
      });
    }
  });
  if (roles.on(QUEUES.runWebAgent)) await boss.work<RunWebAgentJob>(QUEUES.runWebAgent, { batchSize: 1 }, async (jobs) => {
    for (const { data } of jobs) {
      await runWebAgent(data.runId, data.moduleId, () => nextCode(data.moduleId, "QL", "issue"), { useTestAccount: data.useTestAccount ?? true });
      if (await shouldCompare(data)) {
        await runWebDesignCompare(data.runId, data.moduleId, () => nextCode(data.moduleId, "QL", "issue"), { attach: true });
      }
    }
  });
  if (roles.on(QUEUES.runWebDesign)) await boss.work<RunDesignCompareJob>(QUEUES.runWebDesign, { batchSize: 1 }, async (jobs) => {
    for (const { data } of jobs) {
      const web = await db.run.findUnique({ where: { id: data.runId }, select: { agent: true } });
      await runWebDesignCompare(data.runId, data.moduleId, () => nextCode(data.moduleId, "QL", "issue"), {
        attach: web?.agent === "Web",
      });
    }
  });
  console.log(`[worker] ready (AI mode: ${aiMode()}${roles.all ? "" : `; runs only: ${roles.names.join(", ")}`})`);
  const shutdown = async () => {
    killAllEngines();
    await boss.stop();
    await db.$disconnect();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

/**
 * Which kinds of job this worker takes. WORKER_QUEUES="load" makes a load-only worker, for a machine near the
 * server under test; the main worker then runs with WORKER_QUEUES="cases,api,mobile,ios,web,design". Unset: all.
 */
function workerRoles() {
  const map: Record<string, { queues: string[]; agents: string[] }> = {
    cases: { queues: [QUEUES.generateCases], agents: [] },
    api: { queues: [QUEUES.runApiAgent], agents: ["API"] },
    load: { queues: [QUEUES.runApiLoad], agents: ["API load"] },
    // Accessibility scans use the same device as their platform's agent, so the same worker runs them.
    mobile: { queues: [QUEUES.runMobileAgent, QUEUES.runAccessibility], agents: ["Mobile", "Accessibility"] },
    ios: { queues: [QUEUES.runIosAgent, QUEUES.runIosAccessibility], agents: ["iOS", "iOS accessibility"] },
    web: { queues: [QUEUES.runWebAgent, QUEUES.runWebDesign], agents: ["Web", "Web design"] },
    design: { queues: [QUEUES.runDesignCompare], agents: [] },
  };
  const raw = (process.env.WORKER_QUEUES ?? "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  const unknown = raw.filter((x) => !map[x]);
  if (unknown.length) throw new Error(`WORKER_QUEUES has unknown names: ${unknown.join(", ")}. Use: ${Object.keys(map).join(", ")}.`);
  const names = raw.length ? raw : Object.keys(map);
  const queues = new Set(names.flatMap((x) => map[x].queues));
  return { all: !raw.length || names.length === Object.keys(map).length, names, agents: names.flatMap((x) => map[x].agents), on: (q: string) => queues.has(q) };
}
const roles = workerRoles();

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
