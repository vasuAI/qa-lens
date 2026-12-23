/**
 * API load testing, shared by the setup form, the worker and the results page.
 *
 * A load run turns a module's API setup (endpoints, base URL, auth headers, params) plus its load
 * settings into a plan: steps each virtual user repeats, and stages that say how many users run when.
 * An engine (k6, or the built-in Node engine) runs the plan and streams one sample per request into
 * a LoadCollector. The collector builds the report and evaluateLoad turns it into pass/fail verdicts
 * and Issues. Nothing here is tied to one product: every value comes from the module's setup.
 */
import type { Endpoint, SpecParameter } from "./openapi";
import { parseParamLines, parseSpec, requestBodyForEndpoint, testDataFields } from "./openapi";

// ---------- settings ----------

export const LOAD_PRESETS = ["smoke", "load", "stress", "spike", "soak"] as const;
export type LoadPreset = (typeof LOAD_PRESETS)[number];

export const PRESET_INFO: Record<LoadPreset, { label: string; question: string }> = {
  smoke: { label: "Smoke", question: "Does it work with a few users at once?" },
  load: { label: "Load", question: "Does it hold the expected peak?" },
  stress: { label: "Stress", question: "Where does it break, and does it fail cleanly?" },
  spike: { label: "Spike", question: "Does it survive a sudden rush and recover?" },
  soak: { label: "Soak", question: "Does it slow down over a long run?" },
};

export type LoadEngineChoice = "auto" | "k6" | "builtin";

export type LoadSettings = {
  preset: LoadPreset;
  /** Expected peak virtual users. Stress goes past it, spike jumps to it. */
  users: number;
  /** Minutes at peak (load, soak); stress and spike scale their stages from it. */
  minutes: number;
  /** Pass limit: 95% of requests faster than this. */
  p95Ms: number;
  /** Pass limit: failed requests, in percent. */
  errorPct: number;
  /** Pause between requests of one user, in ms (randomised ±50%). */
  thinkMs: number;
  /** POST, PUT, PATCH and DELETE endpoints join a load run only when this is on. */
  includeWrites: boolean;
  /** With includeWrites: the write endpoints picked to run ("POST /orders"). null = all (settings saved before the pick existed). */
  writeEndpoints: string[] | null;
  /** Delete records that POST steps created, when the module also has a matching DELETE endpoint. */
  cleanup: boolean;
  engine: LoadEngineChoice;
  /** One row per test user: a header row, then values (comma or tab separated). Columns become {{variables}}. */
  testUsers: string;
  /** Optional chained steps; empty = the module's picked endpoints, one after another. */
  flow: string;
  /** Who approved a load test on a host that does not look like a test environment. */
  approvedBy: string;
  /** Allowed time of day on such a host, "22:00-06:00" in the worker's local time; empty = any time. */
  window: string;
};

export const DEFAULT_LOAD: LoadSettings = {
  preset: "load",
  users: 20,
  minutes: 5,
  p95Ms: 800,
  errorPct: 1,
  thinkMs: 500,
  includeWrites: false,
  writeEndpoints: [],
  cleanup: true,
  engine: "auto",
  testUsers: "",
  flow: "",
  approvedBy: "",
  window: "",
};

const num = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() && Number.isFinite(Number(v)) ? Number(v) : fallback);

/** Hard caps. Settings above them are lowered, so a typo cannot start a run that takes a server down. */
export function loadCaps() {
  return {
    users: Math.max(1, num(process.env.LOAD_MAX_USERS, 300)),
    minutes: Math.max(1, num(process.env.LOAD_MAX_MINUTES, 240)),
    rps: Math.max(1, num(process.env.LOAD_MAX_RPS, 1000)),
    /** A run stops itself when this share of requests fails for 15 s after warm-up. */
    abortErrorPct: Math.min(100, Math.max(5, num(process.env.LOAD_ABORT_ERROR_PCT, 50))),
  };
}

export function parseLoadSettings(text: string | null | undefined): LoadSettings {
  let raw: Record<string, unknown> = {};
  try {
    raw = text?.trim() ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    raw = {};
  }
  return normaliseLoadSettings(raw);
}

export function normaliseLoadSettings(raw: Record<string, unknown>): LoadSettings {
  const caps = loadCaps();
  const preset = LOAD_PRESETS.includes(raw.preset as LoadPreset) ? (raw.preset as LoadPreset) : DEFAULT_LOAD.preset;
  const engine = ["auto", "k6", "builtin"].includes(String(raw.engine)) ? (raw.engine as LoadEngineChoice) : DEFAULT_LOAD.engine;
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  return {
    preset,
    users: Math.round(clamp(num(raw.users, DEFAULT_LOAD.users), 1, caps.users)),
    minutes: clamp(num(raw.minutes, DEFAULT_LOAD.minutes), 0.25, caps.minutes),
    p95Ms: Math.round(clamp(num(raw.p95Ms, DEFAULT_LOAD.p95Ms), 1, 600_000)),
    errorPct: clamp(num(raw.errorPct, DEFAULT_LOAD.errorPct), 0, 100),
    thinkMs: Math.round(clamp(num(raw.thinkMs, DEFAULT_LOAD.thinkMs), 0, 60_000)),
    includeWrites: raw.includeWrites === true || raw.includeWrites === "on" || raw.includeWrites === "true",
    writeEndpoints: Array.isArray(raw.writeEndpoints) ? raw.writeEndpoints.filter((x): x is string => typeof x === "string") : raw.writeEndpoints === undefined ? null : [],
    cleanup: raw.cleanup === undefined ? DEFAULT_LOAD.cleanup : raw.cleanup === true || raw.cleanup === "on" || raw.cleanup === "true",
    engine,
    testUsers: typeof raw.testUsers === "string" ? raw.testUsers : "",
    flow: typeof raw.flow === "string" ? raw.flow : "",
    approvedBy: typeof raw.approvedBy === "string" ? raw.approvedBy.trim() : "",
    window: typeof raw.window === "string" ? raw.window.trim() : "",
  };
}

const WINDOW = /^([01]?\d|2[0-3]):([0-5]\d)\s*[-–]\s*([01]?\d|2[0-3]):([0-5]\d)$/;

/** "22:00-06:00" → minutes of day; null when the text is not a window. */
export function parseWindow(text: string): { from: number; to: number } | null {
  const m = WINDOW.exec(text.trim());
  if (!m) return null;
  return { from: Number(m[1]) * 60 + Number(m[2]), to: Number(m[3]) * 60 + Number(m[4]) };
}

/** True when `at` falls inside the window; a window may cross midnight. An empty window allows any time. */
export function inWindow(text: string, at = new Date()): boolean {
  if (!text.trim()) return true;
  const w = parseWindow(text);
  if (!w) return false;
  const now = at.getHours() * 60 + at.getMinutes();
  return w.from <= w.to ? now >= w.from && now < w.to : now >= w.from || now < w.to;
}

// ---------- stages (how many users when) ----------

export type StagePhase = "ramp" | "peak" | "step" | "baseline" | "spike" | "recovery" | "down";
/** k6 semantics: over `seconds`, users move linearly from the previous target to `target`. */
export type Stage = { seconds: number; target: number; phase: StagePhase; label: string };

export function stagesFor(s: LoadSettings): Stage[] {
  const caps = loadCaps();
  const U = Math.max(1, Math.min(caps.users, s.users));
  const hold = Math.max(10, Math.round(s.minutes * 60));
  const ramp = Math.round(Math.min(120, Math.max(10, hold * 0.2)));
  switch (s.preset) {
    case "smoke": {
      const n = Math.min(5, U);
      const len = Math.max(15, Math.min(60, hold));
      return [
        { seconds: 5, target: n, phase: "ramp", label: `Ramp to ${n} users` },
        { seconds: len, target: n, phase: "peak", label: `${n} users` },
      ];
    }
    case "stress": {
      const stages: Stage[] = [];
      const step = Math.max(30, Math.round(hold / 4));
      for (const factor of [0.5, 1, 1.5, 2, 3]) {
        const target = Math.min(caps.users, Math.max(1, Math.round(U * factor)));
        if (stages.length && stages[stages.length - 1].target >= target) break;
        stages.push({ seconds: 10, target, phase: "ramp", label: `Ramp to ${target} users` });
        stages.push({ seconds: step - 10, target, phase: "step", label: `${Math.round(factor * 100)}% of peak (${target} users)` });
      }
      stages.push({ seconds: 15, target: 0, phase: "down", label: "Ramp down" });
      return stages;
    }
    case "spike": {
      const base = Math.max(1, Math.round(U * 0.1));
      const spike = Math.max(20, Math.min(120, Math.round(hold / 2)));
      const recovery = Math.max(30, Math.min(180, hold));
      return [
        { seconds: 10, target: base, phase: "ramp", label: `Ramp to ${base} users` },
        { seconds: 30, target: base, phase: "baseline", label: `Baseline, ${base} users` },
        { seconds: 5, target: U, phase: "ramp", label: `Jump to ${U} users` },
        { seconds: spike, target: U, phase: "spike", label: `Spike, ${U} users` },
        { seconds: 5, target: base, phase: "ramp", label: `Drop to ${base} users` },
        { seconds: recovery, target: base, phase: "recovery", label: `Recovery, ${base} users` },
        { seconds: 5, target: 0, phase: "down", label: "Ramp down" },
      ];
    }
    case "soak":
      return [
        { seconds: Math.min(60, ramp), target: U, phase: "ramp", label: `Ramp to ${U} users` },
        { seconds: hold, target: U, phase: "peak", label: `${U} users for ${fmtMinutes(hold)}` },
        { seconds: 15, target: 0, phase: "down", label: "Ramp down" },
      ];
    case "load":
    default:
      return [
        { seconds: ramp, target: U, phase: "ramp", label: `Ramp to ${U} users` },
        { seconds: hold, target: U, phase: "peak", label: `${U} users for ${fmtMinutes(hold)}` },
        { seconds: Math.min(30, ramp), target: 0, phase: "down", label: "Ramp down" },
      ];
  }
}

export function totalSeconds(stages: Stage[]) {
  return stages.reduce((sum, st) => sum + st.seconds, 0);
}

/** Users wanted at `sec` seconds into the run (linear inside each stage). */
export function usersAt(stages: Stage[], sec: number) {
  let from = 0;
  let start = 0;
  for (const st of stages) {
    if (sec < start + st.seconds) return from + (st.target - from) * ((sec - start) / st.seconds);
    from = st.target;
    start += st.seconds;
  }
  return 0;
}

export function stageAt(stages: Stage[], sec: number): { index: number; stage: Stage } | null {
  let start = 0;
  for (let i = 0; i < stages.length; i++) {
    if (sec < start + stages[i].seconds) return { index: i, stage: stages[i] };
    start += stages[i].seconds;
  }
  return null;
}

export function fmtMinutes(seconds: number) {
  if (seconds < 90) return `${Math.round(seconds)} s`;
  const m = seconds / 60;
  return m >= 90 ? `${+(m / 60).toFixed(1)} h` : `${+m.toFixed(1)} min`;
}

// ---------- variables, test users, flow ----------

export type Vars = Record<string, string>;

/** `{{name}}` in text, case-insensitive. Unknown names stay as written so a missing value is visible. */
export function fillVars(text: string, vars: Vars): { text: string; missing: string[] } {
  const missing: string[] = [];
  const out = text.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (whole, name: string) => {
    const v = vars[name.toLowerCase()];
    if (v === undefined) {
      missing.push(name);
      return whole;
    }
    return v;
  });
  return { text: out, missing };
}

/** `{id}` (OpenAPI) and `:id` (Postman) path parameters, then `{{var}}`. */
export function fillPath(path: string, vars: Vars): { text: string; missing: string[] } {
  const missing: string[] = [];
  const [bare, query = ""] = path.split("?");
  const filled = bare
    .replace(/\{([\w.-]+)\}/g, (whole, name: string) => {
      if (whole.startsWith("{{")) return whole;
      const v = vars[name.toLowerCase()];
      if (v === undefined) {
        missing.push(name);
        return whole;
      }
      return encodeURIComponent(v);
    })
    .replace(/(^|\/):([A-Za-z_][\w-]*)/g, (whole, slash: string, name: string) => {
      const v = vars[name.toLowerCase()];
      if (v === undefined) {
        missing.push(name);
        return whole;
      }
      return `${slash}${encodeURIComponent(v)}`;
    });
  const joined = query ? `${filled}?${query}` : filled;
  const second = fillVars(joined, vars);
  return { text: second.text, missing: [...missing, ...second.missing] };
}

function splitRow(line: string, sep: string) {
  return line.split(sep).map((cell) => cell.trim().replace(/^"(.*)"$/, "$1"));
}

/** CSV or TSV: the first row names the columns. */
export function parseTestUsers(text: string): Vars[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  if (lines.length < 2) return [];
  const sep = lines[0].includes("\t") ? "\t" : ",";
  const head = splitRow(lines[0], sep).map((h) => h.toLowerCase());
  return lines.slice(1).map((line) => {
    const cells = splitRow(line, sep);
    const row: Vars = {};
    head.forEach((name, i) => {
      if (name && cells[i] !== undefined && cells[i] !== "") row[name] = cells[i];
    });
    return row;
  });
}

export type Extract = { name: string; path: string };
export type FlowStep = { method: string; path: string; body: string; extract: Extract[]; line: number };

const METHOD = /^(GET|POST|PUT|PATCH|DELETE|HEAD)\s+(\S+)\s*(.*)$/i;

/**
 * One step per line: `METHOD /path [JSON body] [-> name = json.path, other = json.path]`.
 * `#` starts a comment. Values from earlier steps, test users and Extra params go in as {{name}}.
 */
export function parseFlow(text: string): { steps: FlowStep[]; errors: string[] } {
  const steps: FlowStep[] = [];
  const errors: string[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const m = line.match(METHOD);
    if (!m) {
      errors.push(`Flow line ${i + 1}: start with GET, POST, PUT, PATCH or DELETE and a path.`);
      return;
    }
    let rest = m[3].trim();
    const extract: Extract[] = [];
    const arrow = rest.lastIndexOf("->");
    if (arrow >= 0 && !/["}\]]\s*$/.test(rest.slice(arrow))) {
      for (const part of rest.slice(arrow + 2).split(",")) {
        const pair = part.match(/^\s*([\w.-]+)\s*=\s*([\w.[\]-]+)\s*$/);
        if (pair) extract.push({ name: pair[1].toLowerCase(), path: pair[2] });
        else if (part.trim()) errors.push(`Flow line ${i + 1}: write saved values as name = json.path.`);
      }
      rest = rest.slice(0, arrow).trim();
    }
    if (rest) {
      try {
        JSON.parse(fillVars(rest, new Proxy({}, { get: () => "0" }) as Vars).text);
      } catch {
        errors.push(`Flow line ${i + 1}: the body is not valid JSON.`);
        return;
      }
    }
    steps.push({ method: m[1].toUpperCase(), path: m[2].startsWith("/") ? m[2] : `/${m[2]}`, body: rest, extract, line: i + 1 });
  });
  return { steps, errors };
}

/** `data.items[0].id` / `data.items.0.id` inside a parsed JSON body. */
export function pickJson(value: unknown, path: string): unknown {
  let cur: unknown = value;
  for (const key of path.replace(/\[(\d+)\]/g, ".$1").split(".").filter(Boolean)) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/** One header per line: `Name: value`. */
export function parseHeaderLines(text: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const at = line.indexOf(":");
    if (at <= 0) continue;
    const name = line.slice(0, at).trim();
    const value = line.slice(at + 1).trim();
    if (name && value) headers[name] = value;
  }
  return headers;
}

// ---------- plan ----------

export type LoadStep = {
  key: string;
  method: string;
  /** Path template, filled per user with fillPath. */
  path: string;
  body: string;
  extract: Extract[];
  /** Success codes the spec documents (shown in the report; any 2xx or 3xx counts as success). */
  expect: number[];
  /** For a POST whose record can be deleted: the DELETE path and the path parameter that takes the new id. */
  cleanup?: { path: string; param: string };
};

export type LoadPlan = {
  mode: "flow" | "endpoints";
  baseUrl: string;
  headers: Record<string, string>;
  steps: LoadStep[];
  /** Values each user starts with: Extra params and Story test data, then that user's row. */
  users: Vars[];
  stages: Stage[];
  seconds: number;
  thinkMs: number;
  rpsCap: number;
  timeoutMs: number;
  notes: string[];
};

export type ModuleApiSetup = { apiSpec: string; apiBaseUrl: string; apiAuthHeader: string; apiParams: string; testData: string };

export const stepKey = (method: string, path: string) => `${method.toUpperCase()} ${path.split("?")[0]}`;

/** Values every user has: Extra params win over Story test data. Keys are lowercased. */
export function baseVars(mod: Pick<ModuleApiSetup, "apiParams" | "testData">): Vars {
  const out: Vars = { ...testDataFields(mod.testData) };
  for (const { key, value } of parseParamLines(mod.apiParams)) out[key.toLowerCase()] = value;
  return out;
}

function withParamExamples(vars: Vars, params: SpecParameter[] | undefined): Vars {
  const out = { ...vars };
  for (const p of params ?? []) {
    const key = p.name.toLowerCase();
    if (out[key] === undefined && p.example !== undefined) out[key] = p.example;
  }
  return out;
}

/** Query parameters the spec marks required, filled from the user's values when the path does not carry them yet. */
function withRequiredQuery(path: string, params: SpecParameter[] | undefined) {
  const wanted = (params ?? []).filter((p) => p.in === "query" && p.required);
  if (!wanted.length) return path;
  const [bare, qs = ""] = path.split("?");
  const have = new Set(qs.split("&").filter(Boolean).map((part) => decodeURIComponent(part.split("=")[0]).toLowerCase()));
  const extra = wanted
    .filter((p) => !have.has(p.name.toLowerCase()))
    .map((p) => `${encodeURIComponent(p.name)}={{${p.name.toLowerCase()}}}`);
  if (!extra.length) return path;
  return `${bare}?${[qs, ...extra].filter(Boolean).join("&")}`;
}

export function isTestHost(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (/^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?|0\.0\.0\.0)$/.test(host)) return true;
    if (/\.(localhost|test|local|internal)$/.test(host)) return true;
    if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) return true;
    return host.split(".").slice(0, -1).some((label) => /^(staging|stage|stg|dev|develop|development|test|testing|qa|uat|sandbox|preview|demo|perf|load)(\d+|-.*)?$/.test(label) || /-(staging|stage|stg|dev|test|qa|uat|sandbox|preview)$/.test(label));
  } catch {
    return false;
  }
}

export function buildLoadPlan(mod: ModuleApiSetup, settings: LoadSettings): { plan: LoadPlan | null; errors: string[] } {
  const errors: string[] = [];
  const notes: string[] = [];
  const caps = loadCaps();
  if (!mod.apiBaseUrl.trim()) errors.push("Add the API base URL in Setup › API first.");
  let base: URL | null = null;
  try {
    if (mod.apiBaseUrl.trim()) base = new URL(mod.apiBaseUrl.trim());
  } catch {
    errors.push("The API base URL is not a valid URL.");
  }
  if (base && !isTestHost(base.toString())) {
    if (!settings.approvedBy) {
      errors.push(
        `${base.hostname} does not look like a test environment. Load tests only run on staging, dev, QA or local hosts, unless Setup › API › Load test names who approved this host and when.`,
      );
    } else if (!parseWindow(settings.window)) {
      errors.push(`${base.hostname} is not a test host: set the approved time window in Setup › API › Load test, like 22:00-06:00.`);
    }
  }

  const shared = baseVars(mod);
  const rows = parseTestUsers(settings.testUsers);
  const users = (rows.length ? rows : [{}]).map((row) => ({ ...shared, ...row }));
  if (rows.length) notes.push(`${rows.length} test users; user n uses row n (rows repeat when there are more users than rows).`);

  // A Test users column named like a header (Authorization, x-api-key) replaces that header for that user.
  const headers = parseHeaderLines(mod.apiAuthHeader);
  for (const name of Object.keys(rows[0] ?? {})) {
    const header = Object.keys(headers).find((h) => h.toLowerCase() === name);
    if (header) headers[header] = `{{${name}}}`;
  }

  let steps: LoadStep[] = [];
  let mode: LoadPlan["mode"] = "endpoints";
  if (settings.flow.trim()) {
    mode = "flow";
    const flow = parseFlow(settings.flow);
    errors.push(...flow.errors);
    let specEndpoints: Endpoint[] = [];
    try {
      specEndpoints = parseSpec(mod.apiSpec);
    } catch {
      // A flow does not need the spec; without it there is just no cleanup.
    }
    steps = flow.steps.map((st) => {
      const isLogin = /(log-?in|sign-?in|auth|token|session|otp)/i.test(st.path);
      const cleanup = st.method === "POST" && settings.cleanup && !isLogin ? cleanupFor(st.path, specEndpoints, notes) : undefined;
      return { key: `${st.line}. ${stepKey(st.method, st.path)}`, method: st.method, path: st.path, body: st.body, extract: st.extract, expect: [], ...(cleanup ? { cleanup } : {}) };
    });
    if (!steps.length && !flow.errors.length) errors.push("The flow has no steps.");
    const writes = steps.filter((st) => st.method !== "GET" && st.method !== "HEAD");
    if (writes.length && !settings.includeWrites) {
      // A login POST is the usual first step, so writes in a flow are allowed but named.
      notes.push(`The flow sends ${writes.map((st) => st.key).join(", ")}; these run under load because the flow lists them.`);
    }
  } else {
    let endpoints: Endpoint[] = [];
    try {
      endpoints = parseSpec(mod.apiSpec);
    } catch (err) {
      errors.push((err as Error).message);
    }
    if (!endpoints.length && !errors.length) errors.push("Pick the module's APIs in Setup › API first.");
    const picked = settings.writeEndpoints ? new Set(settings.writeEndpoints) : null;
    for (const e of endpoints) {
      const write = !["GET", "HEAD"].includes(e.method);
      if (write && !settings.includeWrites) {
        notes.push(`Skipped ${stepKey(e.method, e.path)}: write endpoints join load runs only when "Include write endpoints" is on.`);
        continue;
      }
      if (write && picked && !picked.has(stepKey(e.method, e.path))) {
        notes.push(`Skipped ${stepKey(e.method, e.path)}: not picked under "Include write endpoints".`);
        continue;
      }
      const path = withRequiredQuery(e.path, e.parameters);
      const probe = fillPath(path, withParamExamples(users[0], e.parameters));
      if (probe.missing.length) {
        notes.push(`Skipped ${stepKey(e.method, e.path)}: no value for ${[...new Set(probe.missing)].map((m) => `{${m}}`).join(", ")}. Add it to Extra params or as a Test users column.`);
        continue;
      }
      // Path parameter examples from the spec become defaults, so they are filled for every user.
      for (const p of e.parameters ?? []) {
        const key = p.name.toLowerCase();
        if (p.example !== undefined) for (const u of users) if (u[key] === undefined) u[key] = p.example;
      }
      const cleanup = e.method === "POST" && settings.cleanup ? cleanupFor(e.path, endpoints, notes) : undefined;
      steps.push({
        key: stepKey(e.method, e.path),
        method: e.method,
        path,
        body: requestBodyForEndpoint(e, mod.testData, mod.apiParams),
        extract: [],
        expect: e.successCodes,
        ...(cleanup ? { cleanup } : {}),
      });
    }
    if (endpoints.length && !steps.length) errors.push("None of the picked APIs can run under load. See the notes above.");
  }

  // Header templates must resolve for every user, or every request would go out with a literal {{name}}.
  for (const [name, value] of Object.entries(headers)) {
    const missing = new Set<string>();
    const extracted = new Set(steps.flatMap((st) => st.extract.map((x) => x.name)));
    for (const u of users) for (const m of fillVars(value, u).missing) if (!extracted.has(m.toLowerCase())) missing.add(m);
    if (missing.size) errors.push(`Auth header ${name} uses ${[...missing].map((m) => `{{${m}}}`).join(", ")}, which no test user, Extra param or earlier flow step provides.`);
  }

  if (errors.length || !base) return { plan: null, errors };
  const stages = stagesFor(settings);
  return {
    plan: {
      mode,
      baseUrl: base.toString().replace(/\/$/, ""),
      headers,
      steps,
      users,
      stages,
      seconds: totalSeconds(stages),
      thinkMs: settings.thinkMs,
      rpsCap: caps.rps,
      timeoutMs: 30_000,
      notes,
    },
    errors: [],
  };
}

/** A record a POST creates can be deleted afterwards when the module has DELETE <same path>/{id}. */
function cleanupFor(postPath: string, endpoints: Endpoint[], notes: string[]): LoadStep["cleanup"] {
  const bare = postPath.split("?")[0].replace(/\/$/, "");
  const escaped = bare.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
  const del = endpoints.find((d) => d.method === "DELETE" && new RegExp(`^${escaped}/\\{([\\w.-]+)\\}$`).test(d.path));
  const param = del?.path.match(/\{([\w.-]+)\}$/)?.[1];
  if (del && param) return { path: del.path, param };
  notes.push(`Records created by POST ${bare} stay after the run: the module has no DELETE ${bare}/{id} to remove them. Each request carries an X-QA-Lens-Run header to find them.`);
  return undefined;
}

/** The request one user sends for one step: path, body and headers filled with that user's values. */
export function resolveStep(plan: Pick<LoadPlan, "baseUrl" | "headers">, step: LoadStep, vars: Vars) {
  const path = fillPath(step.path, vars);
  const body = step.body ? fillVars(step.body, vars) : { text: "", missing: [] };
  const headers: Record<string, string> = { accept: "application/json" };
  for (const [name, value] of Object.entries(plan.headers)) headers[name] = fillVars(value, vars).text;
  if (body.text) headers["content-type"] = "application/json";
  return { url: `${plan.baseUrl}${path.text.startsWith("/") ? "" : "/"}${path.text}`, body: body.text, headers, missing: [...path.missing, ...body.missing] };
}

/** The id of a record a POST created, from the usual places in its JSON answer. */
export function createdId(json: unknown): string | null {
  for (const path of ["id", "_id", "uuid", "data.id", "data._id", "data.uuid", "result.id", "item.id"]) {
    const v = pickJson(json, path);
    if (typeof v === "string" || typeof v === "number") return String(v);
  }
  return null;
}

/** Under load a request counts as successful when it gets any 2xx or 3xx answer. */
export function statusOk(status: number) {
  return status >= 200 && status < 400;
}

// ---------- samples and the collector ----------

/** One request: t = ms since start, s = step index, d = duration ms, c = HTTP status (0 = no response), ok, e = error kind, b = bytes received. */
export type Sample = { t: number; s: number; d: number; c: number; ok: boolean; e?: string; b?: number };

/** A failed request kept as an example for the report: u = path called, m = response body or error text (cut short). */
export type FailExample = { t: number; s: number; c: number; e?: string; u?: string; m?: string };

/** How a failed request is grouped in the report: "HTTP 503", or the network error kind. */
export const failType = (c: number, e?: string) => (c ? `HTTP ${c}` : e || "no response");

export type Stat = {
  count: number;
  failed: number;
  errorPct: number;
  rps: number;
  avg: number;
  p50: number;
  p90: number;
  p95: number;
  p99: number;
  max: number;
  /** Missing in reports saved before it was added. */
  min?: number;
};

export type StepStat = Stat & { key: string; method: string; path: string; statuses: Record<string, number>; errorKinds: Record<string, number> };
export type TimePoint = { t: number; users: number; rps: number; p95: number; errorPct: number };
export type PhaseStat = { index: number; phase: StagePhase; label: string; from: number; to: number; users: number; stat: Stat; steps: { key: string; stat: Stat }[] };

export type Verdict = { id: string; title: string; status: "PASS" | "FAIL" | "INFO"; detail: string };

export type LoadFinding = {
  title: string;
  severity: "BLOCKER" | "CRITICAL" | "MAJOR" | "MINOR" | "TRIVIAL";
  category: string;
  expected: string;
  actual: string;
  confidence: number;
  reasoning: string;
  step?: string;
};

export type LoadReport = {
  kind: "load";
  preset: LoadPreset;
  engine: "k6" | "builtin";
  baseUrl: string;
  mode: "flow" | "endpoints";
  settings: Omit<LoadSettings, "testUsers" | "flow"> & { testUsers: number; flowSteps: number };
  stages: Stage[];
  startedAt: string;
  seconds: number;
  plannedSeconds: number;
  peakUsers: number;
  rpsCap: number;
  total: Stat;
  statuses: Record<string, number>;
  errorKinds: Record<string, number>;
  steps: StepStat[];
  phases: PhaseStat[];
  timeline: TimePoint[];
  verdicts: Verdict[];
  findings: LoadFinding[];
  notes: string[];
  stopped?: string;
  previous?: { runId: string; at: string; p95: number; errorPct: number; rps: number };
  /** The full report's extra data (Apdex, distribution, per-endpoint timeline, errors). Missing in older runs. */
  detail?: LoadDetail;
};

export type ApdexCounts = { satisfied: number; tolerating: number; frustrated: number; failed: number };

export type LoadDetail = {
  /** Apdex thresholds in ms: satisfied up to t, tolerating up to f (4 × t); failed requests count as frustrated. */
  apdex: { t: number; f: number; total: ApdexCounts; steps: ApdexCounts[] };
  distribution: { label: string; count: number }[];
  bucketSec: number;
  /** Per time bucket, one value per endpoint (same order as report.steps). */
  stepTimeline: { t: number; p50: number[]; p95: number[]; rps: number[]; errorPct: number[] }[];
  codes: string[];
  /** Responses per second for each code in `codes`. */
  codeTimeline: { t: number; perSec: number[] }[];
  errors: { step: number; type: string; count: number; examples: Omit<FailExample, "s">[] }[];
  bytesReceived: number;
};

export function apdexScore(a: ApdexCounts) {
  const n = a.satisfied + a.tolerating + a.frustrated;
  return n ? Math.round(((a.satisfied + a.tolerating / 2) / n) * 1000) / 1000 : 0;
}

/** Response time buckets for the distribution chart, in ms. */
const DIST = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10_000];
const distLabel = (i: number) => {
  const f = (ms: number) => (ms >= 1000 ? `${ms / 1000} s` : `${ms} ms`);
  if (i === 0) return `under ${f(DIST[0])}`;
  if (i === DIST.length) return `${f(DIST[DIST.length - 1])} and more`;
  return `${f(DIST[i - 1])} to ${f(DIST[i])}`;
};
const EXAMPLES_PER_TYPE = 5;

const BUCKET_MS = 5000;

function percentile(sorted: Float64Array | number[], p: number) {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

const r1 = (n: number) => Math.round(n * 10) / 10;

function statOf(durations: number[], failed: number, seconds: number): Stat {
  const sorted = Float64Array.from(durations).sort();
  const count = sorted.length;
  let sum = 0;
  for (const d of sorted) sum += d;
  return {
    count,
    failed,
    errorPct: count ? r1((failed / count) * 100) : 0,
    rps: seconds > 0 ? r1(count / seconds) : 0,
    avg: count ? Math.round(sum / count) : 0,
    p50: Math.round(percentile(sorted, 50)),
    p90: Math.round(percentile(sorted, 90)),
    p95: Math.round(percentile(sorted, 95)),
    p99: Math.round(percentile(sorted, 99)),
    max: Math.round(count ? sorted[count - 1] : 0),
    min: Math.round(count ? sorted[0] : 0),
  };
}

/** Holds every sample in compact arrays; the report is computed from them at the end. */
export class LoadCollector {
  private t: number[] = [];
  private d: number[] = [];
  private s: number[] = [];
  private c: number[] = [];
  private ok: boolean[] = [];
  private kinds = new Map<number, string>();
  private users: { t: number; n: number }[] = [];
  private bytes = 0;
  private examples = new Map<string, Omit<FailExample, "s">[]>();

  constructor(private plan: LoadPlan) {}

  get size() {
    return this.t.length;
  }

  add(x: Sample) {
    if (x.b) this.bytes += x.b;
    if (x.e) this.kinds.set(this.t.length, x.e);
    this.t.push(x.t);
    this.d.push(x.d);
    this.s.push(x.s);
    this.c.push(x.c);
    this.ok.push(x.ok);
  }

  /** Bytes received that the engine counts per iteration rather than per request (k6). */
  addBytes(n: number) {
    this.bytes += n;
  }

  addExample(x: FailExample) {
    const key = `${x.s}|${failType(x.c, x.e)}`;
    const list = this.examples.get(key) ?? [];
    if (list.length >= EXAMPLES_PER_TYPE) return;
    list.push({ t: x.t, c: x.c, ...(x.e ? { e: x.e } : {}), ...(x.u ? { u: x.u } : {}), ...(x.m ? { m: x.m } : {}) });
    this.examples.set(key, list);
  }

  /** Every request as CSV, with JMeter-style column names (timeStamp is epoch ms). */
  *csvLines(startedAtMs: number): Generator<string> {
    const q = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
    yield "timeStamp,elapsed,label,responseCode,success,failureMessage,allThreads";
    const labels = this.plan.steps.map((st) => q(st.key));
    for (let i = 0; i < this.t.length; i++) {
      const kind = this.ok[i] ? "" : failType(this.c[i], this.kinds.get(i));
      yield `${Math.round(startedAtMs + this.t[i])},${Math.round(this.d[i])},${labels[this.s[i]] ?? this.s[i]},${this.c[i] || "no response"},${this.ok[i]},${q(kind)},${this.usersAt(this.t[i])}`;
    }
  }

  setUsers(t: number, n: number) {
    const last = this.users[this.users.length - 1];
    if (last && last.n === n) return;
    this.users.push({ t, n });
  }

  usersAt(t: number) {
    let n = 0;
    for (const u of this.users) {
      if (u.t > t) break;
      n = u.n;
    }
    return n;
  }

  /** Requests whose start time falls in [fromMs, toMs). Samples are in arrival order, nearly sorted by t. */
  private slice(fromMs: number, toMs: number, step?: number) {
    const out: number[] = [];
    let failed = 0;
    for (let i = 0; i < this.t.length; i++) {
      if (this.t[i] < fromMs || this.t[i] >= toMs) continue;
      if (step !== undefined && this.s[i] !== step) continue;
      out.push(this.d[i]);
      if (!this.ok[i]) failed++;
    }
    return { durations: out, failed };
  }

  /** The last `windowMs`, for the live log line and the abort rule. */
  live(nowMs: number, windowMs = 5000) {
    const durations: number[] = [];
    let failed = 0;
    for (let i = this.t.length - 1; i >= 0; i--) {
      if (this.t[i] < nowMs - windowMs - 30_000) break;
      if (this.t[i] + this.d[i] < nowMs - windowMs) continue;
      durations.push(this.d[i]);
      if (!this.ok[i]) failed++;
    }
    return statOf(durations, failed, windowMs / 1000);
  }

  report(opts: { engine: "k6" | "builtin"; settings: LoadSettings; startedAt: Date; elapsedMs: number; stopped?: string }): LoadReport {
    const { plan } = this;
    const seconds = Math.max(0.001, opts.elapsedMs / 1000);
    const allFailed = this.ok.filter((v) => !v).length;
    const total = statOf(this.d, allFailed, seconds);

    const statuses: Record<string, number> = {};
    const errorKinds: Record<string, number> = {};
    const perStep = plan.steps.map(() => ({ statuses: {} as Record<string, number>, errorKinds: {} as Record<string, number>, d: [] as number[], failed: 0 }));
    for (let i = 0; i < this.t.length; i++) {
      const code = this.c[i] ? String(this.c[i]) : "no response";
      statuses[code] = (statuses[code] ?? 0) + 1;
      const step = perStep[this.s[i]];
      if (!step) continue;
      step.statuses[code] = (step.statuses[code] ?? 0) + 1;
      step.d.push(this.d[i]);
      if (!this.ok[i]) step.failed++;
      const kind = this.kinds.get(i);
      if (kind) {
        errorKinds[kind] = (errorKinds[kind] ?? 0) + 1;
        step.errorKinds[kind] = (step.errorKinds[kind] ?? 0) + 1;
      }
    }
    const steps: StepStat[] = plan.steps.map((st, i) => ({
      key: st.key,
      method: st.method,
      path: st.path,
      ...statOf(perStep[i].d, perStep[i].failed, seconds),
      statuses: perStep[i].statuses,
      errorKinds: perStep[i].errorKinds,
    }));

    const timeline: TimePoint[] = [];
    for (let from = 0; from < opts.elapsedMs; from += BUCKET_MS) {
      const to = Math.min(opts.elapsedMs, from + BUCKET_MS);
      const part = this.slice(from, to);
      const st = statOf(part.durations, part.failed, (to - from) / 1000);
      timeline.push({ t: Math.round(from / 1000), users: this.usersAt(to - 1), rps: st.rps, p95: st.p95, errorPct: st.errorPct });
    }

    const phases: PhaseStat[] = [];
    let start = 0;
    plan.stages.forEach((stage, index) => {
      const from = start;
      const to = start + stage.seconds;
      start = to;
      if (from * 1000 >= opts.elapsedMs) return;
      const end = Math.min(to * 1000, opts.elapsedMs);
      const part = this.slice(from * 1000, end);
      phases.push({
        index,
        phase: stage.phase,
        label: stage.label,
        from,
        to: Math.round(end / 1000),
        users: stage.target,
        stat: statOf(part.durations, part.failed, (end - from * 1000) / 1000),
        steps: plan.steps.map((st, si) => {
          const one = this.slice(from * 1000, end, si);
          return { key: st.key, stat: statOf(one.durations, one.failed, (end - from * 1000) / 1000) };
        }),
      });
    });

    const detail = this.detail(opts.settings, opts.elapsedMs);
    const { testUsers, flow, ...rest } = opts.settings;
    return {
      kind: "load",
      preset: opts.settings.preset,
      engine: opts.engine,
      baseUrl: plan.baseUrl,
      mode: plan.mode,
      settings: { ...rest, testUsers: parseTestUsers(testUsers).length, flowSteps: parseFlow(flow).steps.length },
      stages: plan.stages,
      startedAt: opts.startedAt.toISOString(),
      seconds: Math.round(seconds),
      plannedSeconds: plan.seconds,
      peakUsers: this.users.reduce((m, u) => Math.max(m, u.n), 0),
      rpsCap: plan.rpsCap,
      total,
      statuses,
      errorKinds,
      steps,
      phases,
      timeline,
      verdicts: [],
      findings: [],
      notes: [...plan.notes],
      ...(opts.stopped ? { stopped: opts.stopped } : {}),
      detail,
    };
  }

  private detail(settings: LoadSettings, elapsedMs: number): LoadDetail {
    const { plan } = this;
    const T = Math.max(1, settings.p95Ms);
    const F = T * 4;
    const blank = (): ApdexCounts => ({ satisfied: 0, tolerating: 0, frustrated: 0, failed: 0 });
    const total = blank();
    const steps = plan.steps.map(blank);
    const dist = new Array<number>(DIST.length + 1).fill(0);
    const errorCount = new Map<string, number>();
    const codeSet = new Map<string, number>();
    for (let i = 0; i < this.t.length; i++) {
      const d = this.d[i];
      const band: keyof ApdexCounts = !this.ok[i] ? "failed" : d <= T ? "satisfied" : d <= F ? "tolerating" : "frustrated";
      total[band]++;
      if (steps[this.s[i]]) steps[this.s[i]][band]++;
      let b = DIST.findIndex((x) => d < x);
      if (b < 0) b = DIST.length;
      dist[b]++;
      const code = this.c[i] ? String(this.c[i]) : "no response";
      codeSet.set(code, (codeSet.get(code) ?? 0) + 1);
      if (!this.ok[i]) {
        const key = `${this.s[i]}|${failType(this.c[i], this.kinds.get(i))}`;
        errorCount.set(key, (errorCount.get(key) ?? 0) + 1);
      }
    }
    // Failed requests are frustrated users in Apdex terms.
    for (const a of [total, ...steps]) a.frustrated += a.failed;

    // At most about 300 points per line, so a 4-hour soak stays light.
    const bucketMs = Math.max(BUCKET_MS, Math.ceil(elapsedMs / 300 / BUCKET_MS) * BUCKET_MS);
    const codes = [...codeSet.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => c);
    const n = Math.max(1, Math.ceil(elapsedMs / bucketMs));
    const perStep = Array.from({ length: n }, () => plan.steps.map(() => ({ d: [] as number[], failed: 0 })));
    const perCode = Array.from({ length: n }, () => new Array<number>(codes.length).fill(0));
    const codeIndex = new Map(codes.map((c, i) => [c, i]));
    for (let i = 0; i < this.t.length; i++) {
      const k = Math.min(n - 1, Math.floor(this.t[i] / bucketMs));
      const cell = perStep[k][this.s[i]];
      if (cell) {
        cell.d.push(this.d[i]);
        if (!this.ok[i]) cell.failed++;
      }
      perCode[k][codeIndex.get(this.c[i] ? String(this.c[i]) : "no response")!]++;
    }
    const stepTimeline = perStep.map((cells, k) => {
      const secs = Math.max(0.001, (Math.min(elapsedMs, (k + 1) * bucketMs) - k * bucketMs) / 1000);
      const stats = cells.map((c) => statOf(c.d, c.failed, secs));
      return { t: Math.round((k * bucketMs) / 1000), p50: stats.map((x) => x.p50), p95: stats.map((x) => x.p95), rps: stats.map((x) => x.rps), errorPct: stats.map((x) => x.errorPct) };
    });
    const codeTimeline = perCode.map((counts, k) => {
      const secs = Math.max(0.001, (Math.min(elapsedMs, (k + 1) * bucketMs) - k * bucketMs) / 1000);
      return { t: Math.round((k * bucketMs) / 1000), perSec: counts.map((c) => r1(c / secs)) };
    });
    const errors = [...errorCount.entries()]
      .map(([key, count]) => {
        const [s, type] = [Number(key.slice(0, key.indexOf("|"))), key.slice(key.indexOf("|") + 1)];
        return { step: s, type, count, examples: this.examples.get(key) ?? [] };
      })
      .sort((a, b) => b.count - a.count);
    return {
      apdex: { t: T, f: F, total, steps },
      distribution: dist.map((count, i) => ({ label: distLabel(i), count })),
      bucketSec: bucketMs / 1000,
      stepTimeline,
      codes,
      codeTimeline,
      errors,
      bytesReceived: this.bytes,
    };
  }
}

// ---------- verdicts and findings ----------

const MIN_SAMPLES = 20;

function merge(stats: Stat[]): Stat {
  // Weighted by count; percentiles of a merge are approximated by the worst part, which errs on the safe side.
  const count = stats.reduce((n, s) => n + s.count, 0);
  const failed = stats.reduce((n, s) => n + s.failed, 0);
  const pick = (k: Exclude<keyof Stat, "min">) => stats.reduce((m, s) => (s.count ? Math.max(m, s[k]) : m), 0);
  const mins = stats.filter((s) => s.count && s.min !== undefined).map((s) => s.min!);
  return {
    count,
    failed,
    errorPct: count ? r1((failed / count) * 100) : 0,
    rps: r1(stats.reduce((n, s) => n + s.rps, 0) / Math.max(1, stats.length)),
    avg: count ? Math.round(stats.reduce((n, s) => n + s.avg * s.count, 0) / count) : 0,
    p50: pick("p50"),
    p90: pick("p90"),
    p95: pick("p95"),
    p99: pick("p99"),
    max: pick("max"),
    ...(mins.length ? { min: Math.min(...mins) } : {}),
  };
}

export function measuredSteps(report: LoadReport, phases: PhaseStat[]) {
  return report.steps.map((st) => ({ key: st.key, stat: merge(phases.map((p) => p.steps.find((x) => x.key === st.key)!.stat)) }));
}

const fmtMs = (ms: number) => (ms >= 10_000 ? `${r1(ms / 1000)} s` : `${ms} ms`);

/** Pass/fail per limit, the preset's own question, and the Issues worth filing. */
export function evaluateLoad(report: LoadReport, previous?: LoadReport & { runId: string; at: string }): { verdicts: Verdict[]; findings: LoadFinding[] } {
  const s = report.settings;
  const verdicts: Verdict[] = [];
  const findings: LoadFinding[] = [];
  const local = report.engine === "builtin";
  const conf = local ? 80 : 88;
  const where = `${report.baseUrl}, ${PRESET_INFO[report.preset].label.toLowerCase()} test`;
  const stopped = report.stopped ? ` The run was stopped early (${report.stopped}).` : "";

  const limitCheck = (label: string, phases: PhaseStat[], fileIssues: boolean) => {
    const users = Math.max(0, ...phases.map((p) => p.users));
    for (const st of measuredSteps(report, phases)) {
      if (st.stat.count < MIN_SAMPLES) {
        verdicts.push({ id: `${label}:${st.key}:few`, title: `${st.key} · ${label}`, status: "INFO", detail: `Only ${st.stat.count} requests; at least ${MIN_SAMPLES} are needed to judge.` });
        continue;
      }
      const slow = st.stat.p95 > s.p95Ms;
      const failing = st.stat.errorPct > s.errorPct;
      verdicts.push({
        id: `${label}:${st.key}`,
        title: `${st.key} · ${label}`,
        status: slow || failing ? "FAIL" : "PASS",
        detail: `p95 ${fmtMs(st.stat.p95)} (limit ${fmtMs(s.p95Ms)}), errors ${st.stat.errorPct}% (limit ${s.errorPct}%), ${st.stat.count} requests`,
      });
      if (!fileIssues) continue;
      const stepStat = report.steps.find((x) => x.key === st.key);
      const codes = Object.entries(stepStat?.statuses ?? {})
        .sort((a, b) => b[1] - a[1])
        .map(([code, n]) => `${code} × ${n}`)
        .join(", ");
      if (failing) {
        findings.push({
          step: st.key,
          title: `${st.key} fails ${st.stat.errorPct}% of requests at ${users} users`,
          severity: st.stat.errorPct >= 50 ? "BLOCKER" : "CRITICAL",
          category: "Performance",
          expected: `At most ${s.errorPct}% failed requests at ${users} users`,
          actual: `${st.stat.failed} of ${st.stat.count} requests failed (${st.stat.errorPct}%). Responses: ${codes || "none"}.`,
          confidence: conf,
          reasoning: `Measured during "${label}" on ${where}.${stopped}`,
        });
      }
      if (slow) {
        findings.push({
          step: st.key,
          title: `${st.key} is slow at ${users} users: p95 ${fmtMs(st.stat.p95)}`,
          severity: st.stat.p95 > s.p95Ms * 3 ? "CRITICAL" : "MAJOR",
          category: "Performance",
          expected: `95% of requests within ${fmtMs(s.p95Ms)} at ${users} users`,
          actual: `p50 ${fmtMs(st.stat.p50)}, p95 ${fmtMs(st.stat.p95)}, p99 ${fmtMs(st.stat.p99)}, max ${fmtMs(st.stat.max)} over ${st.stat.count} requests`,
          confidence: conf,
          reasoning: `Measured during "${label}" on ${where}.${local ? " The built-in engine ran on the QA Lens machine; confirm on a machine near the server if the numbers look off." : ""}${stopped}`,
        });
      }
    }
  };

  const of = (phase: StagePhase) => report.phases.filter((p) => p.phase === phase);

  if (report.preset === "smoke" || report.preset === "load" || report.preset === "soak") {
    const peak = of("peak");
    if (peak.length) limitCheck(peak[0].label, peak, true);
    else verdicts.push({ id: "no-peak", title: "Peak not reached", status: "INFO", detail: "The run ended before reaching the peak." });
  }

  if (report.preset === "stress") {
    const steps = of("step");
    const peakUsers = s.users;
    const within = steps.filter((p) => p.users <= peakUsers);
    if (within.length) limitCheck(`up to ${peakUsers} users`, within, true);
    // The breaking point is the first step where any one endpoint breaks a limit: a mix of fast and
    // slow endpoints would hide the slow one in a run-wide percentile.
    let breaking: { phase: PhaseStat; key: string; stat: Stat } | null = null;
    for (const p of steps) {
      const hit = p.steps.find((x) => x.stat.count >= MIN_SAMPLES && (x.stat.p95 > s.p95Ms || x.stat.errorPct > s.errorPct));
      if (hit) {
        breaking = { phase: p, key: hit.key, stat: hit.stat };
        break;
      }
    }
    verdicts.push(
      breaking
        ? {
            id: "breaking-point",
            title: `Limits first broken at ${breaking.phase.users} users, by ${breaking.key}`,
            status: breaking.phase.users <= peakUsers ? "FAIL" : "INFO",
            detail: `${breaking.phase.label}: ${breaking.key} p95 ${fmtMs(breaking.stat.p95)}, errors ${breaking.stat.errorPct}%; whole run ${breaking.phase.stat.rps} requests/s`,
          }
        : {
            id: "breaking-point",
            title: `Held every step up to ${Math.max(0, ...steps.map((p) => p.users))} users`,
            status: "PASS",
            detail: "No step broke the p95 or error limit.",
          },
    );
    const best = steps.reduce<PhaseStat | null>((m, p) => (!m || p.stat.rps > m.stat.rps ? p : m), null);
    if (best) verdicts.push({ id: "max-throughput", title: `Most throughput: ${best.stat.rps} requests/s`, status: "INFO", detail: `Reached at ${best.users} users.` });
    // Failing cleanly: past the peak, slow answers or 429/503 are fine; lost connections and 500s are not.
    const past = steps.filter((p) => p.users > peakUsers);
    const hard = past.flatMap((p) => p.steps).reduce((n, x) => n + x.stat.failed, 0);
    if (past.length) {
      const noResponse = report.errorKinds;
      const crashes = Object.entries(report.statuses).filter(([code]) => code === "no response" || code === "500" || code === "502").reduce((n, [, v]) => n + v, 0);
      verdicts.push({
        id: "fails-cleanly",
        title: crashes ? "Does not fail cleanly past the peak" : "Fails cleanly past the peak",
        status: crashes ? "FAIL" : "PASS",
        detail: crashes ? `${crashes} requests got no response or a 500/502 (${Object.keys(noResponse).join(", ") || "server errors"}); a server under too much load should answer 429 or 503.` : `${hard} requests failed past the peak, all with a proper status.`,
      });
      if (crashes)
        findings.push({
          title: `Past ${peakUsers} users the API drops requests instead of rejecting them`,
          severity: "MAJOR",
          category: "Performance",
          expected: "Under too much load the API answers 429 or 503 and keeps serving what it can",
          actual: `${crashes} requests got no response or a 500/502 during the stress steps above ${peakUsers} users`,
          confidence: conf - 10,
          reasoning: `Stress test on ${where}.${stopped}`,
        });
    }
  }

  if (report.preset === "spike") {
    const baseline = of("baseline");
    const spike = of("spike");
    const recovery = of("recovery");
    if (baseline.length) limitCheck(baseline[0].label, baseline, true);
    const b = baseline[0]?.stat;
    const sp = spike[0]?.stat;
    const rc = recovery[0]?.stat;
    if (sp && sp.count >= MIN_SAMPLES) {
      const bad = sp.errorPct > Math.max(s.errorPct * 5, 5);
      verdicts.push({ id: "spike", title: `During the spike: p95 ${fmtMs(sp.p95)}, errors ${sp.errorPct}%`, status: bad ? "FAIL" : sp.p95 > s.p95Ms ? "INFO" : "PASS", detail: `${spike[0].label}, ${sp.count} requests` });
      if (bad)
        findings.push({
          title: `${sp.errorPct}% of requests fail during a jump to ${s.users} users`,
          severity: sp.errorPct >= 50 ? "CRITICAL" : "MAJOR",
          category: "Performance",
          expected: `A sudden rush to ${s.users} users is absorbed with few errors`,
          actual: `${sp.failed} of ${sp.count} requests failed during the spike; p95 ${fmtMs(sp.p95)}`,
          confidence: conf,
          reasoning: `Spike test on ${where}.${stopped}`,
        });
    }
    if (b && rc && rc.count >= MIN_SAMPLES && b.count >= MIN_SAMPLES) {
      const slowAfter = rc.p95 > Math.max(b.p95 * 2, b.p95 + 100);
      const errorsAfter = rc.errorPct > Math.max(s.errorPct, b.errorPct + 1);
      verdicts.push({
        id: "recovery",
        title: slowAfter || errorsAfter ? "Does not recover after the spike" : "Recovers after the spike",
        status: slowAfter || errorsAfter ? "FAIL" : "PASS",
        detail: `Before: p95 ${fmtMs(b.p95)}, errors ${b.errorPct}%. After: p95 ${fmtMs(rc.p95)}, errors ${rc.errorPct}%.`,
      });
      if (slowAfter || errorsAfter)
        findings.push({
          title: "The API stays degraded after a traffic spike",
          severity: "MAJOR",
          category: "Performance",
          expected: "After the spike, response times and errors return to the level before it",
          actual: `Before: p95 ${fmtMs(b.p95)}, errors ${b.errorPct}%. After: p95 ${fmtMs(rc.p95)}, errors ${rc.errorPct}%.`,
          confidence: conf - 5,
          reasoning: `Spike test on ${where}.${stopped}`,
        });
    }
  }

  if (report.preset === "soak") {
    const peak = of("peak")[0];
    if (peak) {
      const span = peak.to - peak.from;
      const window = Math.max(10, Math.round(span * 0.2));
      const firstPts = report.timeline.filter((p) => p.t >= peak.from && p.t < peak.from + window && p.rps > 0);
      const lastPts = report.timeline.filter((p) => p.t >= peak.to - window && p.t < peak.to && p.rps > 0);
      const avg = (pts: TimePoint[], k: "p95" | "errorPct") => (pts.length ? pts.reduce((n, p) => n + p[k], 0) / pts.length : 0);
      if (firstPts.length && lastPts.length) {
        const a = Math.round(avg(firstPts, "p95"));
        const z = Math.round(avg(lastPts, "p95"));
        const drift = z > Math.max(a * 1.5, a + 50);
        verdicts.push({ id: "drift", title: drift ? "Slows down over time" : "Steady over time", status: drift ? "FAIL" : "PASS", detail: `p95 at the start of the peak ${fmtMs(a)}, at the end ${fmtMs(z)}.` });
        if (drift)
          findings.push({
            title: `Response times grow during a ${fmtMinutes(span)} run: p95 ${fmtMs(a)} → ${fmtMs(z)}`,
            severity: "MAJOR",
            category: "Performance",
            expected: "Steady response times under steady load",
            actual: `p95 rose from ${fmtMs(a)} to ${fmtMs(z)} at the same ${peak.users} users`,
            confidence: conf - 10,
            reasoning: `A steady climb under steady load usually means a leak (memory, connections, growing tables). Soak test on ${where}.${stopped}`,
          });
      }
    }
  }

  const topRps = Math.max(0, ...report.timeline.map((p) => p.rps));
  if (report.rpsCap && topRps >= report.rpsCap * 0.95)
    verdicts.push({ id: "rps-cap", title: `Held at the ${report.rpsCap} requests/s safety cap`, status: "INFO", detail: "Users above this point waited for the cap, not the server. Raise LOAD_MAX_RPS on the worker to push further." });
  const rateLimited = report.statuses["429"] ?? 0;
  if (rateLimited) verdicts.push({ id: "429", title: `${rateLimited} requests hit a rate limit (429)`, status: "INFO", detail: "The server limited this load machine. Ask DevOps to allow-list it, or lower the users, for numbers that show the API itself." });
  if (report.stopped) verdicts.push({ id: "stopped", title: "Run stopped early", status: "INFO", detail: report.stopped });

  if (previous) {
    const now = measuredTotal(report);
    const before = measuredTotal(previous);
    if (now && before && now.count >= MIN_SAMPLES && before.count >= MIN_SAMPLES) {
      const slower = now.p95 > before.p95 * 1.3 && now.p95 - before.p95 > 50;
      verdicts.push({
        id: "previous",
        title: slower ? "Slower than the last run" : "In line with the last run",
        status: slower ? "FAIL" : "PASS",
        detail: `p95 ${fmtMs(now.p95)} now, ${fmtMs(before.p95)} on ${previous.at.slice(0, 10)}; errors ${now.errorPct}% now, ${before.errorPct}% then.`,
      });
      if (slower)
        findings.push({
          title: `p95 got slower since the last ${PRESET_INFO[report.preset].label.toLowerCase()} test: ${fmtMs(before.p95)} → ${fmtMs(now.p95)}`,
          severity: "MINOR",
          category: "Performance",
          expected: `p95 close to the last run (${fmtMs(before.p95)})`,
          actual: `p95 ${fmtMs(now.p95)} with the same preset and ${s.users} users`,
          confidence: conf - 15,
          reasoning: `Compared with run ${previous.runId.slice(-6)} of the same module.`,
        });
    }
  }

  return { verdicts, findings };
}

/** The stages the limits are judged on: the peak, the stress steps up to the peak, or the spike baseline. */
export function measuredPhases(report: LoadReport): PhaseStat[] {
  const phase: StagePhase = report.preset === "stress" ? "step" : report.preset === "spike" ? "baseline" : "peak";
  return report.phases.filter((p) => p.phase === phase && (report.preset !== "stress" || p.users <= report.settings.users));
}

export function measuredTotal(report: LoadReport): Stat | null {
  const parts = measuredPhases(report);
  return parts.length ? merge(parts.map((p) => p.stat)) : null;
}

/** Per endpoint over the judged stages, so the summary shows the endpoint that decides pass or fail. */
export function judgedSteps(report: LoadReport) {
  const parts = measuredPhases(report);
  return parts.length ? measuredSteps(report, parts).filter((x) => x.stat.count > 0) : [];
}
