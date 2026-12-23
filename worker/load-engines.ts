/**
 * Starts a load engine for a plan and streams its samples back.
 * - k6 (preferred when installed): the plan becomes a k6 script; per-request points are read from
 *   k6's JSON output while it runs, so the live log and the abort rule work the same as built-in.
 * - built-in: a forked Node process (load-child.ts).
 */
import { fork, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { statusOk, type FailExample, type LoadPlan, type Sample } from "../src/lib/load";

export type EngineName = "k6" | "builtin";
export type Created = { s: number; id: string; u: number };
export type Batch = { samples: Sample[]; users: number; t: number; examples?: FailExample[]; bytes?: number; created?: Created[] };
export type Engine = { name: EngineName; stop: () => void; done: Promise<{ error?: string }> };

const live = new Set<ChildProcess>();

/** Worker shutdown: a load engine must never outlive the worker that watches it. */
export function killAllEngines() {
  for (const child of live) child.kill("SIGKILL");
  live.clear();
}
process.once("exit", killAllEngines);

function track(child: ChildProcess) {
  live.add(child);
  child.once("exit", () => live.delete(child));
}

/** The k6 binary: K6_PATH, else `k6` on PATH. Null when it is not installed. */
export function k6Binary(): string | null {
  const bin = process.env.K6_PATH || "k6";
  try {
    const out = spawnSync(bin, ["version"], { encoding: "utf8", timeout: 5000 });
    return out.status === 0 ? bin : null;
  } catch {
    return null;
  }
}

export function k6Version(bin: string) {
  try {
    return spawnSync(bin, ["version"], { encoding: "utf8", timeout: 5000 }).stdout.trim().split("\n")[0];
  } catch {
    return "";
  }
}

// ---------- built-in ----------

/** load-child.ts next to this file. tsx can hand ESM callers a __dirname that is not a folder, so check. */
function childScript() {
  const candidates = [typeof __dirname === "string" ? path.join(__dirname, "load-child.ts") : "", path.join(process.cwd(), "worker", "load-child.ts")];
  const found = candidates.find((file) => file && path.isAbsolute(file) && existsSync(file));
  if (!found) throw new Error("The built-in load engine (worker/load-child.ts) was not found. Start the worker from the project folder.");
  return found;
}

export function startBuiltin(plan: LoadPlan, onBatch: (b: Batch) => void): Engine {
  const child: ChildProcess = fork(childScript(), [], {
    execArgv: ["--import", "tsx"],
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  track(child);
  const done = new Promise<{ error?: string }>((resolve) => {
    let finished = false;
    child.on("message", (msg: { type: string } & Partial<Batch>) => {
      if (msg.type === "batch") onBatch({ samples: msg.samples ?? [], examples: msg.examples ?? [], created: msg.created ?? [], users: msg.users ?? 0, t: msg.t ?? 0 });
      if (msg.type === "done") finished = true;
    });
    child.on("exit", (code) => resolve(finished || code === 0 ? {} : { error: `The built-in engine stopped with code ${code}` }));
    child.on("error", (err) => resolve({ error: err.message }));
  });
  child.send({ type: "start", plan });
  let killTimer: NodeJS.Timeout | null = null;
  return {
    name: "builtin",
    done,
    stop: () => {
      if (child.exitCode !== null || !child.connected) return;
      child.send({ type: "stop" });
      killTimer ??= setTimeout(() => child.kill("SIGKILL"), plan.timeoutMs + 5000);
      void done.then(() => killTimer && clearTimeout(killTimer));
    },
  };
}

// ---------- k6 ----------

/** A k6 script that does what load-child.ts does: same steps, values, think time and success rule. */
export function k6Script(plan: LoadPlan): string {
  const data = {
    base: plan.baseUrl,
    headers: plan.headers,
    steps: plan.steps.map((s) => ({ method: s.method, path: s.path, body: s.body, extract: s.extract, cleanup: !!s.cleanup })),
    users: plan.users,
    flow: plan.mode === "flow",
    think: plan.thinkMs,
    timeout: `${Math.round(plan.timeoutMs / 1000)}s`,
  };
  const options = {
    scenarios: {
      main: {
        executor: "ramping-vus",
        startVUs: 0,
        stages: plan.stages.map((s) => ({ duration: `${s.seconds}s`, target: s.target })),
        gracefulRampDown: "5s",
        gracefulStop: `${Math.round(plan.timeoutMs / 1000)}s`,
      },
    },
    rps: plan.rpsCap,
    // Bodies are read as text so a failed response can be kept as an example; only a few are kept.
    discardResponseBodies: false,
    noConnectionReuse: false,
    userAgent: "qa-lens-load/1.0 (k6)",
    summaryTrendStats: ["avg", "p(50)", "p(95)", "p(99)", "max"],
  };
  return `import http from "k6/http";
import { sleep } from "k6";
import { Counter } from "k6/metrics";

// One point per kept failure: its tags carry the step, status, path and the start of the body.
const failures = new Counter("qa_fail");
// One point per record a POST created, so the run can delete it afterwards.
const created = new Counter("qa_created");
const kept = {};

const PLAN = ${JSON.stringify(data)};
export const options = ${JSON.stringify(options)};

function fill(text, vars) {
  return text.replace(/\\{\\{\\s*([\\w.-]+)\\s*\\}\\}/g, (whole, name) => {
    const v = vars[name.toLowerCase()];
    return v === undefined ? whole : v;
  });
}
function fillPath(path, vars) {
  const parts = path.split("?");
  let bare = parts[0]
    .replace(/\\{([\\w.-]+)\\}/g, (whole, name) => (whole.startsWith("{{") || vars[name.toLowerCase()] === undefined ? whole : encodeURIComponent(vars[name.toLowerCase()])))
    .replace(/(^|\\/):([A-Za-z_][\\w-]*)/g, (whole, slash, name) => (vars[name.toLowerCase()] === undefined ? whole : slash + encodeURIComponent(vars[name.toLowerCase()])));
  return fill(parts.length > 1 ? bare + "?" + parts.slice(1).join("?") : bare, vars);
}
function pick(value, path) {
  let cur = value;
  for (const key of path.replace(/\\[(\\d+)\\]/g, ".$1").split(".").filter(Boolean)) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = cur[key];
  }
  return cur;
}

let vars = null;

export default function () {
  if (!vars) vars = Object.assign({}, PLAN.users[(__VU - 1) % PLAN.users.length], { vu: String(__VU) });
  for (let i = 0; i < PLAN.steps.length; i++) {
    const step = PLAN.steps[i];
    const headers = { accept: "application/json" };
    for (const name in PLAN.headers) headers[name] = fill(PLAN.headers[name], vars);
    const body = step.body ? fill(step.body, vars) : null;
    if (body) headers["content-type"] = "application/json";
    const path = fillPath(step.path, vars);
    const res = http.request(step.method, PLAN.base + (path.startsWith("/") ? "" : "/") + path, body, {
      headers,
      timeout: PLAN.timeout,
      tags: { step: String(i) },
      responseType: "text",
    });
    const ok = res.status >= 200 && res.status < 400;
    if (!ok) {
      const key = i + "|" + (res.status || res.error_code);
      kept[key] = (kept[key] || 0) + 1;
      if (kept[key] <= 2) {
        const text = res.status ? String(res.body || "") : String(res.error || "");
        failures.add(1, { step: String(i), status: String(res.status), path: path.split("?")[0], msg: text.slice(0, 300), err: String(res.error_code || "") });
      }
    }
    if (ok && step.cleanup) {
      try {
        const json = JSON.parse(res.body);
        for (const p of ["id", "_id", "uuid", "data.id", "data._id", "data.uuid", "result.id", "item.id"]) {
          const v = pick(json, p);
          if (typeof v === "string" || typeof v === "number") {
            created.add(1, { step: String(i), id: String(v), user: String((__VU - 1) % PLAN.users.length) });
            break;
          }
        }
      } catch (e) {}
    }
    if (ok && step.extract.length) {
      try {
        const json = JSON.parse(res.body);
        for (const x of step.extract) {
          const v = pick(json, x.path);
          if (v !== undefined && v !== null) vars[x.name] = typeof v === "object" ? JSON.stringify(v) : String(v);
        }
      } catch (e) {}
    }
    if (!ok && PLAN.flow) {
      sleep((Math.max(1000, PLAN.think) / 1000) * (0.5 + Math.random()));
      break;
    }
    if (PLAN.think) sleep((PLAN.think / 1000) * (0.5 + Math.random()));
  }
}
`;
}

type K6Point = { type: string; metric: string; data: { time: string; value: number; tags?: Record<string, string> } };

/**
 * Runs k6 with --out json and tails that file: each http_req_duration point is one request
 * (its tags carry our step index, the status and k6's error code); vus points give the user count.
 */
export async function startK6(bin: string, plan: LoadPlan, workDir: string, onBatch: (b: Batch) => void): Promise<Engine> {
  await mkdir(workDir, { recursive: true });
  const script = path.join(workDir, "load.k6.js");
  const out = path.join(workDir, "load.k6.ndjson");
  await writeFile(script, k6Script(plan), { mode: 0o600 });
  await writeFile(out, "");
  // k6 v2 replaced --no-summary with --summary-mode; the end summary is not needed, the JSON points are.
  const major = Number(k6Version(bin).match(/v(\d+)\./)?.[1] ?? 1);
  const quiet = major >= 2 ? ["--summary-mode", "disabled", "--no-usage-report"] : ["--no-summary"];
  const child = spawn(bin, ["run", "--quiet", ...quiet, "--no-color", "--out", `json=${out}`, script], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, K6_NO_USAGE_REPORT: "true" },
  });
  track(child);
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-4000);
  });
  child.stdout.on("data", () => {});

  let offset = 0;
  let carry = "";
  let t0: number | null = null;
  let users = 0;
  let reading: Promise<void> = Promise.resolve();

  const readMore = async () => {
    const size = (await stat(out)).size;
    if (size <= offset) return;
    const chunk = await new Promise<string>((resolve, reject) => {
      let text = "";
      createReadStream(out, { start: offset, end: size - 1, encoding: "utf8" })
        .on("data", (c) => (text += c))
        .on("end", () => resolve(text))
        .on("error", reject);
    });
    offset = size;
    const lines = (carry + chunk).split("\n");
    carry = lines.pop() ?? "";
    const samples: Sample[] = [];
    const examples: FailExample[] = [];
    const made: Created[] = [];
    let bytes = 0;
    let last = 0;
    for (const line of lines) {
      // Key order differs between k6 versions ({"type":"Point",…} in v1, {"metric":…,"type":"Point",…} in v2).
      if (!line.includes('"type":"Point"')) continue;
      let p: K6Point;
      try {
        p = JSON.parse(line) as K6Point;
      } catch {
        continue;
      }
      if (p.type !== "Point") continue;
      const at = Date.parse(p.data.time);
      if (t0 === null) t0 = at;
      if (p.metric === "vus") users = p.data.value;
      if (p.metric === "data_received") bytes += p.data.value;
      const tags = p.data.tags ?? {};
      if (p.metric === "qa_created") {
        if (tags.id) made.push({ s: Number(tags.step) || 0, id: tags.id, u: Number(tags.user) || 0 });
        continue;
      }
      if (p.metric === "qa_fail") {
        const status = Number(tags.status) || 0;
        const code = tags.err && tags.err !== "0" ? k6Error(tags.err, tags.msg) : undefined;
        examples.push({ t: Math.round(Math.max(0, at - t0)), s: Number(tags.step) || 0, c: status, ...(code && !status ? { e: code } : {}), u: tags.path, m: tags.msg });
        continue;
      }
      if (p.metric !== "http_req_duration") continue;
      const status = Number(tags.status) || 0;
      const step = Number(tags.step);
      if (!Number.isFinite(step)) continue;
      // k6 stamps the point when the response ends; the start is that minus the duration.
      const t = Math.max(0, at - t0 - p.data.value);
      last = Math.max(last, at - t0);
      // k6 also sets error_code for 4xx and 5xx answers (1400-1599); those are counted by status, not as a network error.
      const kind = status ? undefined : tags.error_code ? k6Error(tags.error_code, tags.error) : "network error";
      samples.push({ t: Math.round(t), s: step, d: Math.round(p.data.value * 10) / 10, c: status, ok: statusOk(status), ...(kind ? { e: kind } : {}) });
    }
    if (samples.length || lines.length) onBatch({ samples, examples, bytes, created: made, users, t: Math.round(last) });
  };

  const timer = setInterval(() => {
    reading = reading.then(readMore).catch(() => {});
  }, 500);

  const done = new Promise<{ error?: string }>((resolve) => {
    child.on("exit", async (code, signal) => {
      clearInterval(timer);
      await reading;
      await readMore().catch(() => {});
      await rm(script, { force: true });
      await rm(out, { force: true });
      // 99 = thresholds crossed (we set none), SIGINT = our own stop; both still give a full report.
      if (code === 0 || code === 99 || signal === "SIGINT" || code === 105) resolve({});
      else resolve({ error: `k6 stopped with ${signal ?? `code ${code}`}: ${stderr.trim().split("\n").slice(-3).join(" ") || "no message"}` });
    });
    child.on("error", (err) => {
      clearInterval(timer);
      resolve({ error: err.message });
    });
  });

  let killTimer: NodeJS.Timeout | null = null;
  return {
    name: "k6",
    done,
    stop: () => {
      if (child.exitCode !== null) return;
      child.kill("SIGINT");
      killTimer ??= setTimeout(() => child.kill("SIGKILL"), plan.timeoutMs + 5000);
      void done.then(() => killTimer && clearTimeout(killTimer));
    },
  };
}

function k6Error(code: string, text?: string) {
  const n = Number(code);
  if (n === 1050) return "timeout";
  if (n >= 1200 && n < 1300) return "ECONNREFUSED";
  if (n >= 1000 && n < 1100) return "network error";
  return text ? text.slice(0, 40) : `k6 error ${code}`;
}
