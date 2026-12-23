/**
 * Basic API security and robustness checks, run by the API agent after its functional checks.
 * They are the common OWASP API checks a QA tool can automate safely; not a security audit.
 *
 * Per endpoint (at most MAX_ENDPOINTS), each check first makes a normal request; an endpoint that
 * does not answer 2xx with the module's own auth is skipped, because nothing can be judged from it.
 * - No auth / invalid auth: must answer 401 or 403.
 * - Malformed JSON and a 2 MB body (write endpoints): must answer 4xx, never 5xx or nothing.
 * - Parallel calls: 20 identical GETs (5 for PUT/PATCH) at once must not produce 5xx.
 * - Another user's record: with two or more Load test users, user B asks for user A's path; the
 *   same record coming back means the API does not check who owns it.
 * - Failed logins: 15 wrong passwords in a row for one made-up account must meet a limit (429/423).
 * - Double submit: the same POST sent twice at once must not create two records (or fail with 5xx).
 *   The records it creates are deleted again when the module has the matching DELETE endpoint.
 */
import { requestBodyForEndpoint, type Endpoint } from "../src/lib/openapi";
import { baseVars, createdId, fillPath, fillVars, parseHeaderLines, parseLoadSettings, parseTestUsers, type Vars } from "../src/lib/load";

const MAX_ENDPOINTS = 15;
const TIMEOUT_MS = 15_000;
/** Paths that are public by design; a missing token there is not a finding. */
const PUBLIC_PATH = /(log-?in|sign-?in|sign-?up|register|forgot|reset|otp|verify|refresh|health|status|ping|version|public|docs|swagger|openapi)/i;
const AUTH_NAME = /(authorization|token|api[-_]?key|cookie|session|secret)/i;
/** Endpoints that check a password or a one-time code: guessing them must be limited. */
const LOGIN_PATH = /(log-?in|sign-?in|auth\/token|session|otp|verify-?code|2fa|mfa)/i;
const LOGIN_TRIES = 15;

export type SecurityFinding = {
  title: string;
  severity: "BLOCKER" | "CRITICAL" | "MAJOR" | "MINOR" | "TRIVIAL";
  category: "Security" | "Robustness" | "Contract";
  expected: string;
  actual: string;
  confidence: number;
  reasoning: string;
  request: string;
  response: string;
};

type Mod = { apiBaseUrl: string; apiAuthHeader: string; apiParams: string; testData: string; apiLoad: string };
type Res = { status: number | null; body: string; ms: number; error?: string };

async function call(url: string, method: string, headers: Record<string, string>, body?: string): Promise<Res> {
  const started = Date.now();
  try {
    const res = await fetch(url, { method, headers, body: body || undefined, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const text = await res.text();
    return { status: res.status, body: text, ms: Date.now() - started };
  } catch (err) {
    const e = err as { name?: string; cause?: { code?: string } };
    return { status: null, body: "", ms: Date.now() - started, error: e.name === "TimeoutError" ? "timeout" : e.cause?.code || e.name || "network error" };
  }
}

const ok = (r: Res) => r.status !== null && r.status >= 200 && r.status < 300;
const shown = (r: Res) => `HTTP ${r.status ?? `no response (${r.error})`} · ${r.ms}ms\n${r.body.slice(0, 1500) || "(empty)"}`;
const redact = (headers: Record<string, string>) =>
  Object.entries(headers)
    .map(([k, v]) => `${k}: ${AUTH_NAME.test(k) ? `${v.split(/\s+/)[0].slice(0, 12)} <redacted>` : v}`)
    .join("\n");

export async function runSecurityChecks(mod: Mod, endpoints: Endpoint[], note: (line: string) => Promise<void>): Promise<{ findings: SecurityFinding[]; ran: number }> {
  const findings: SecurityFinding[] = [];
  let ran = 0;
  const base = mod.apiBaseUrl.replace(/\/$/, "");
  const shared = baseVars(mod);
  const rows = parseTestUsers(parseLoadSettings(mod.apiLoad).testUsers);
  const userVars = (row: Vars) => ({ ...shared, ...row });
  const configured = parseHeaderLines(mod.apiAuthHeader);
  const headersFor = (vars: Vars) => {
    const out: Record<string, string> = { accept: "application/json" };
    for (const [name, value] of Object.entries(configured)) {
      const column = Object.keys(vars).find((k) => k === name.toLowerCase());
      out[name] = column && rows.length ? vars[column] : fillVars(value, vars).text;
    }
    return out;
  };
  const authNames = Object.keys(configured).filter((name) => AUTH_NAME.test(name));
  const authHeaders = authNames.length ? authNames : Object.keys(configured);

  const me = userVars(rows[0] ?? {});
  const usable = endpoints
    .map((e) => {
      const vars = { ...me };
      for (const p of e.parameters ?? []) if (p.example !== undefined && vars[p.name.toLowerCase()] === undefined) vars[p.name.toLowerCase()] = p.example;
      const path = fillPath(e.path, vars);
      return { e, vars, path: path.text, missing: path.missing };
    })
    .filter((x) => !x.missing.length)
    .slice(0, MAX_ENDPOINTS);
  if (!usable.length) {
    await note("Security checks: no endpoint has all its path values; add them to Extra params.");
    return { findings, ran };
  }
  await note(`Security checks on ${usable.length} endpoint${usable.length === 1 ? "" : "s"}${authHeaders.length ? `; auth headers: ${authHeaders.join(", ")}` : "; no auth headers set, so the auth checks are skipped"}`);

  for (const { e, vars, path } of usable) {
    const key = `${e.method} ${e.path}`;
    const url = `${base}${path}`;
    const write = ["POST", "PUT", "PATCH"].includes(e.method);
    const headers = headersFor(vars);
    const body = write ? requestBodyForEndpoint(e, mod.testData, mod.apiParams) || "{}" : "";
    if (body) headers["content-type"] = "application/json";
    // Deletes are never repeated by these checks: a second DELETE changes data the first did not.
    if (e.method === "DELETE") continue;

    // Failed logins: one made-up account, wrong secrets, one after another. No real test account is locked out.
    if (e.method === "POST" && LOGIN_PATH.test(e.path)) {
      const guess = wrongLogin(body);
      if (guess) {
        const tries: Res[] = [];
        for (let i = 0; i < LOGIN_TRIES; i++) {
          const r = await call(url, e.method, headers, guess);
          tries.push(r);
          ran++;
          if (r.status === 429 || r.status === 423 || /too many|rate limit|locked|try again later/i.test(r.body)) break;
        }
        const limited = tries.some((r) => r.status === 429 || r.status === 423 || /too many|rate limit|locked|try again later/i.test(r.body));
        const crashed = tries.filter((r) => r.status === null || r.status >= 500);
        if (!limited && !crashed.length) {
          findings.push({
            title: `${key} allows ${LOGIN_TRIES} failed logins in a row without a limit`,
            severity: "MAJOR",
            category: "Security",
            expected: `429 (or a lock) within ${LOGIN_TRIES} wrong attempts for one account`,
            actual: `${LOGIN_TRIES} answers: ${[...new Set(tries.map((r) => r.status))].join(", ")}; none limited`,
            confidence: 70,
            reasoning: "Without a limit, passwords and one-time codes can be guessed. The limit may sit in a gateway with a higher count; confirm with the backend team.",
            request: `${LOGIN_TRIES} × ${e.method} ${path}\n${redact(headers)}\n${guess}`,
            response: shown(tries[tries.length - 1]),
          });
        }
      }
    }

    const normal = await call(url, e.method, headers, body);
    ran++;
    if (!ok(normal)) {
      await note(`  ${key}: skipped, it answers ${normal.status ?? normal.error} with the module's own auth`);
      continue;
    }

    // 1. no auth, 2. invalid auth
    if (authHeaders.length && !PUBLIC_PATH.test(e.path)) {
      const without = { ...headers };
      for (const name of authHeaders) delete without[name];
      const noAuth = await call(url, e.method, without, body);
      ran++;
      if (ok(noAuth)) {
        const same = noAuth.body === normal.body && normal.body.length > 2;
        findings.push({
          title: `${key} answers without any auth (${noAuth.status})`,
          severity: "CRITICAL",
          category: "Security",
          expected: "401 or 403 when the request has no auth header",
          actual: `${noAuth.status}${same ? ", with the same data as an authorised request" : ""}`,
          confidence: same ? 80 : 65,
          reasoning: `Sent without ${authHeaders.join(", ")}. If this endpoint is public by design, mark it a false positive.`,
          request: `${e.method} ${path}\n${redact(without) || "(no headers)"}\n${body}`,
          response: shown(noAuth),
        });
      } else if (noAuth.status === null || noAuth.status >= 500) {
        findings.push(serverError(key, "with no auth header", "401 or 403", e.method, path, without, body, noAuth));
      }
      const bad = { ...headers };
      for (const name of authHeaders) bad[name] = /^authorization$/i.test(name) ? "Bearer qa-lens-invalid-token" : "qa-lens-invalid";
      const badAuth = await call(url, e.method, bad, body);
      ran++;
      if (ok(badAuth)) {
        findings.push({
          title: `${key} accepts an invalid token (${badAuth.status})`,
          severity: "CRITICAL",
          category: "Security",
          expected: "401 or 403 for a made-up token",
          actual: `${badAuth.status}`,
          confidence: 85,
          reasoning: `${authHeaders.join(", ")} replaced with a value no server issued.`,
          request: `${e.method} ${path}\n${redact(bad)}\n${body}`,
          response: shown(badAuth),
        });
      } else if (badAuth.status === null || badAuth.status >= 500) {
        findings.push(serverError(key, "with an invalid token", "401 or 403", e.method, path, bad, body, badAuth));
      }
    }

    // 3. malformed JSON, 4. oversized body
    if (write) {
      const broken = await call(url, e.method, { ...headers, "content-type": "application/json" }, '{"qaLens": ');
      ran++;
      if (broken.status === null || broken.status >= 500) findings.push(serverError(key, "with malformed JSON", "400", e.method, path, headers, '{"qaLens": ', broken));
      const big = JSON.stringify({ ...(safeParse(body) ?? {}), qaLensPadding: "x".repeat(2 * 1024 * 1024) });
      const huge = await call(url, e.method, { ...headers, "content-type": "application/json" }, big);
      ran++;
      if (huge.status === null || huge.status >= 500)
        findings.push(serverError(key, "with a 2 MB body", "413 or 400", e.method, path, headers, `${body.slice(0, 200)} + a 2 MB "qaLensPadding" field`, huge));
    }

    // 5. parallel calls
    if (e.method === "GET" || e.method === "PUT" || e.method === "PATCH") {
      const n = e.method === "GET" ? 20 : 5;
      const all = await Promise.all(Array.from({ length: n }, () => call(url, e.method, headers, body)));
      ran += n;
      const broken = all.filter((r) => r.status === null || r.status >= 500);
      if (broken.length) {
        findings.push({
          title: `${key} fails when called ${n} times at once (${broken.length} of ${n})`,
          severity: "MAJOR",
          category: "Robustness",
          expected: `${n} identical requests at the same moment all succeed, as one does`,
          actual: `${broken.length} answered ${[...new Set(broken.map((r) => r.status ?? r.error))].join(", ")}`,
          confidence: 85,
          reasoning: "One request succeeds; the same request in parallel fails. Usually a race, a lock or a pool that is too small.",
          request: `${n} × ${e.method} ${path}\n${redact(headers)}\n${body}`,
          response: shown(broken[0]),
        });
      }
    }

    // 6. double submit: the same POST twice at the same moment, like a double tap on a Pay button.
    if (e.method === "POST" && !PUBLIC_PATH.test(e.path) && !LOGIN_PATH.test(e.path)) {
      const pair = await Promise.all([call(url, e.method, headers, body), call(url, e.method, headers, body)]);
      ran += 2;
      const ids = pair.map((r) => (ok(r) ? createdId(safeJson(r.body)) : null));
      const firstId = createdId(safeJson(normal.body));
      // Clean up what this check (and the normal call) created, when the module can delete it.
      const del = endpoints.find((d) => d.method === "DELETE" && d.path.startsWith(`${e.path.replace(/\/$/, "")}/{`) && /\/\{[\w.-]+\}$/.test(d.path));
      if (del) {
        for (const id of [firstId, ...ids].filter((x): x is string => !!x)) {
          const delPath = del.path.replace(/\{[\w.-]+\}$/, encodeURIComponent(id));
          const filled = fillPath(delPath, vars).text;
          await call(`${base}${filled}`, "DELETE", headers);
          ran++;
        }
      }
      const broken = pair.filter((r) => r.status === null || r.status >= 500);
      if (broken.length) {
        findings.push({
          title: `${key} fails when the same request is sent twice at once (${broken[0].status ?? broken[0].error})`,
          severity: "MAJOR",
          category: "Robustness",
          expected: "Both requests succeed, or the second is refused with a 4xx (409 or 429)",
          actual: pair.map((r) => r.status ?? r.error).join(" and "),
          confidence: 80,
          reasoning: "A double tap or a retry sends the same request twice; a 5xx means the server did not handle the race.",
          request: `2 × ${e.method} ${path} at the same moment\n${redact(headers)}\n${body.slice(0, 500)}`,
          response: shown(broken[0]),
        });
      } else if (ids[0] && ids[1] && ids[0] !== ids[1]) {
        findings.push({
          title: `${key} creates two records when the same request is sent twice at once`,
          severity: "MINOR",
          category: "Robustness",
          expected: "One record, or the second request refused (409), for an identical request sent twice at the same moment",
          actual: `Two records: ${ids[0]} and ${ids[1]}`,
          confidence: 60,
          reasoning: `A double tap on submit makes duplicates (two orders, two payments). Often fixed with an Idempotency-Key header or a unique check. Creating many identical records may be fine for this endpoint: mark it a false positive then.${del ? " Both records were deleted again." : " The records were left in place; no matching DELETE endpoint is picked."}`,
          request: `2 × ${e.method} ${path} at the same moment\n${redact(headers)}\n${body.slice(0, 500)}`,
          response: `${shown(pair[0])}\n\n---\n\n${shown(pair[1])}`,
        });
      }
    }

    // 7. another user's record
    if (rows.length >= 2 && e.method === "GET") {
      const owned = (e.parameters ?? []).filter((p) => p.in === "path" && rows[0][p.name.toLowerCase()] !== undefined && rows[1][p.name.toLowerCase()] !== undefined);
      if (owned.length) {
        const b = userVars(rows[1]);
        const asB = await call(url, e.method, headersFor(b), "");
        ran++;
        if (ok(asB) && asB.body === normal.body && normal.body.length > 2) {
          findings.push({
            title: `${key}: one user can read another user's record`,
            severity: "CRITICAL",
            category: "Security",
            expected: "403 or 404 when user B asks for user A's record",
            actual: `${asB.status} with the same data user A gets`,
            confidence: 70,
            reasoning: `Path ${owned.map((p) => `{${p.name}}`).join(", ")} filled from test user 1, auth from test user 2. If the record is shared on purpose, mark it a false positive.`,
            request: `${e.method} ${path}\n(auth of test user 2)`,
            response: shown(asB),
          });
        }
      }
    }
  }
  return { findings, ran };
}

function serverError(key: string, how: string, want: string, method: string, path: string, headers: Record<string, string>, body: string, r: Res): SecurityFinding {
  return {
    title: `${key} ${r.status === null ? "gives no response" : `returns ${r.status}`} ${how}`,
    severity: "MAJOR",
    category: "Robustness",
    expected: `${want}: a clear client error`,
    actual: r.status === null ? `No response (${r.error})` : `${r.status}`,
    confidence: 85,
    reasoning: "Bad input must be rejected with a 4xx; a 5xx or no answer means the server did not handle it.",
    request: `${method} ${path}\n${redact(headers)}\n${body.slice(0, 500)}`,
    response: shown(r),
  };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** The login body with a made-up account and a wrong password or code; null when it has neither field. */
function wrongLogin(body: string): string | null {
  const json = safeParse(body);
  if (!json) return null;
  let secret = false;
  const out: Record<string, unknown> = { ...json };
  for (const k of Object.keys(out)) {
    if (/pass|pwd|secret|pin/i.test(k)) {
      out[k] = "QaLens-wrong-1!";
      secret = true;
    } else if (/otp|code/i.test(k)) {
      out[k] = "000000";
      secret = true;
    } else if (/mail/i.test(k)) out[k] = "qa-lens-ratelimit@example.invalid";
    else if (/user|login|phone|mobile|account/i.test(k)) out[k] = "qa-lens-ratelimit";
  }
  return secret ? JSON.stringify(out) : null;
}

function safeParse(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
