import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import type { Endpoint } from "./openapi";
import { applyQueryParams, describeEndpoints, requestBodyForEndpoint, parseParamLines } from "./openapi";

// ---------- shared rules ----------

export const SEVERITY_RULES = `Severity rules (apply exactly, do not judge freely):
- BLOCKER: main flow cannot be completed, crash, data loss, or a 5xx error on a core API.
- CRITICAL: wrong money/security/data result, or a duplicate transaction.
- MAJOR: a feature works wrongly but a workaround exists, or a clear visual mismatch on a key screen.
- MINOR: small visual or validation gap that does not stop the user.
- TRIVIAL: typos and cosmetic text issues.`;

export function aiMode(): "live" | "mock" {
  const mode = (process.env.AI_MODE ?? "auto").toLowerCase();
  if (mode === "live" || mode === "mock") return mode;
  return process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN ? "live" : "mock";
}

const MODEL = process.env.AI_MODEL || "claude-opus-5-5";
let client: Anthropic | null = null;

async function structured<S extends z.ZodType>(
  schema: S,
  system: string,
  user: string | Anthropic.Beta.BetaContentBlockParam[],
  effort: "low" | "medium" | "high",
): Promise<z.infer<S>> {
  client ??= new Anthropic();
  const res = await client.beta.messages.parse({
    model: MODEL,
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    thinking: { type: "adaptive" },
    output_config: { effort, format: betaZodOutputFormat(schema) },
    system,
    messages: [{ role: "user", content: user }],
  });
  if (res.stop_reason === "refusal") throw new Error("The AI model declined this request.");
  if (res.stop_reason === "max_tokens") throw new Error("The AI response was cut off (max_tokens). Try a smaller module.");
  if (!res.parsed_output) throw new Error("The AI response did not match the expected format.");
  return res.parsed_output as z.infer<S>;
}

type ModuleInput = {
  name: string;
  story: string;
  acceptanceCriteria: string;
  testData: string;
  apiParams?: string;
};

// ---------- 1. test case generation ----------

const CaseSchema = z.object({
  title: z.string().describe("One-line scenario, e.g. 'Apply expired coupon, error shown, total unchanged'"),
  type: z.enum(["POSITIVE", "NEGATIVE", "EDGE"]),
  surface: z.string().describe("Comma-separated: API, Web, App"),
  covers: z.string().describe("Acceptance criterion id like AC2, or empty"),
  steps: z.array(z.string()),
  expected: z.string(),
});
const CasesSchema = z.object({ cases: z.array(CaseSchema) });
export type GeneratedCase = z.infer<typeof CaseSchema>;

export async function generateTestCases(mod: ModuleInput, endpoints: Endpoint[]): Promise<GeneratedCase[]> {
  if (aiMode() === "mock") return mockCases(mod, endpoints);
  const out = await structured(
    CasesSchema,
    `You are a senior QA engineer. Write manual-QA test cases that a reviewer can approve quickly.
Cover every acceptance criterion with at least one positive and one negative case, then add edge cases
(boundaries, empty/invalid input, duplicates, auth). Mark a case with surface "API" only when it can be checked
by calling an endpoint from the spec. Keep steps short and concrete, using the given test data.`,
    `Module: ${mod.name}

User story:
${mod.story}

Acceptance criteria:
${mod.acceptanceCriteria}

Test data:
${mod.testData || "(none given)"}

API endpoints:
${describeEndpoints(endpoints) || "(no API spec uploaded)"}`,
    "high",
  );
  return out.cases;
}

function mockCases(mod: ModuleInput, endpoints: Endpoint[]): GeneratedCase[] {
  const acs = mod.acceptanceCriteria.split("\n").map((l) => l.trim()).filter(Boolean);
  const cases: GeneratedCase[] = [];
  acs.forEach((ac, i) => {
    const id = ac.match(/^AC\d+/i)?.[0].toUpperCase() ?? `AC${i + 1}`;
    const text = ac.replace(/^AC\d+\s*[:.-]\s*/i, "");
    cases.push({
      title: `Verify: ${text}`,
      type: "POSITIVE",
      surface: "Web, App",
      covers: id,
      steps: ["Open the module with valid test data", `Perform the action described in ${id}`],
      expected: text,
    });
    cases.push({
      title: `Invalid input for: ${text}`,
      type: "NEGATIVE",
      surface: "Web, App",
      covers: id,
      steps: ["Open the module", `Repeat ${id} with invalid or missing data`],
      expected: "A clear error is shown and no data changes",
    });
  });
  for (const e of endpoints) {
    const examples = e.examples.length ? e.examples : [{ name: "default", value: undefined }];
    for (const ex of examples) {
      const negative = /invalid|expired|missing|bad|wrong/i.test(ex.name);
      const body = ex.value === undefined ? "" : JSON.stringify(ex.value);
      cases.push({
        title: `${e.method} ${e.path} with ${ex.name.replace(/_/g, " ")} input`,
        type: negative ? "NEGATIVE" : "POSITIVE",
        surface: "API",
        covers: "",
        steps: [`Call ${e.method} ${e.path}${body ? ` with body ${body}` : ""}`],
        expected: negative
          ? `A 4xx response with a clear error (documented: ${e.documentedCodes.filter((c) => c >= 400).join(", ") || "4xx"})`
          : `A success response (${e.successCodes.join(", ") || "2xx"})`,
      });
    }
  }
  return cases;
}

// ---------- 2. API check planning ----------

const CheckSchema = z.object({
  caseCode: z.string(),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  path: z.string().describe("Path from the spec with real values filled in, starting with /. May include a query string."),
  body: z.string().describe("JSON request body as a string, or empty string for no body"),
  expectedStatus: z.array(z.number()),
  expectation: z.string(),
});
const PlanSchema = z.object({ checks: z.array(CheckSchema) });
export type ApiCheck = z.infer<typeof CheckSchema>;

export type ApprovedCase = { code: string; title: string; steps: string[]; expected: string };

export async function planApiChecks(
  mod: ModuleInput,
  cases: ApprovedCase[],
  endpoints: Endpoint[],
): Promise<ApiCheck[]> {
  if (aiMode() === "mock") return mockPlan(cases, endpoints, mod.testData || "", mod.apiParams || "");
  const out = await structured(
    PlanSchema,
    `You turn approved QA test cases into concrete HTTP requests against the documented API.
Only use endpoints from the spec. One or more checks per case; skip a case only if no endpoint can verify it.
expectedStatus lists every status code that would count as correct behaviour.
When the spec has no example body for POST/PUT/PATCH, build one from the request schema and Extra params / test data.
Extra API params from Setup must be applied to the body or query when provided.`,
    `Test data:
${mod.testData || "(none)"}

Extra API params (body or query):
${mod.apiParams || "(none)"}

API endpoints:
${describeEndpoints(endpoints)}

Approved test cases:
${cases.map((c) => `${c.code}: ${c.title}\n  steps: ${c.steps.join(" / ")}\n  expected: ${c.expected}`).join("\n")}`,
    "medium",
  );
  return out.checks;
}

function mockPlan(cases: ApprovedCase[], endpoints: Endpoint[], testData: string, apiParams = ""): ApiCheck[] {
  const checks: ApiCheck[] = [];
  for (const e of endpoints) {
    const examples = e.examples.length ? e.examples : [{ name: "default", value: undefined }];
    for (const ex of examples) {
      const label = `${e.method} ${e.path} with ${ex.name.replace(/_/g, " ")} input`;
      const tc = cases.find((c) => c.title === label);
      if (!tc) continue;
      const negative = /invalid|expired|missing|bad|wrong/i.test(ex.name);
      const fourxx = e.documentedCodes.filter((c) => c >= 400 && c < 500);
      const body = requestBodyForEndpoint(
        { ...e, examples: ex.value !== undefined ? [{ name: ex.name, value: ex.value }] : [] },
        testData,
        apiParams,
      );
      // GET/DELETE: put Extra params on the query string when there is no body.
      const path =
        body || !["GET", "DELETE", "HEAD"].includes(e.method) || !parseParamLines(apiParams).length
          ? e.path
          : applyQueryParams(e.path, apiParams);
      const expectedStatus = negative
        ? fourxx.length
          ? fourxx
          : [400, 422]
        : e.successCodes.length
          ? e.successCodes
          : [200, 201];
      checks.push({
        caseCode: tc.code,
        method: e.method as ApiCheck["method"],
        path,
        body,
        expectedStatus,
        expectation: tc.expected,
      });
    }
  }
  return checks.sort((a, b) => a.caseCode.localeCompare(b.caseCode));
}

// ---------- 3. judging results ----------

export type CheckResult = ApiCheck & {
  status: number | null;
  durationMs: number;
  responseBody: string;
  networkError?: string;
  /** Headers actually sent (Authorization values are redacted). */
  requestHeaders?: Record<string, string>;
};

const FindingSchema = z.object({
  caseCode: z.string(),
  isIssue: z.boolean(),
  title: z.string().describe("Bug title a developer understands without context"),
  severity: z.enum(["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "TRIVIAL"]),
  category: z.string().describe("Functional, Validation, Contract, Performance or Security"),
  expected: z.string(),
  actual: z.string(),
  confidence: z.number().describe("0-100: how sure you are this is a real bug, not a test or spec problem"),
  reasoning: z.string(),
});
const FindingsSchema = z.object({ findings: z.array(FindingSchema) });
export type Finding = z.infer<typeof FindingSchema>;

export async function judgeApiResults(results: CheckResult[]): Promise<Finding[]> {
  if (aiMode() === "mock") return mockJudge(results);
  const out = await structured(
    FindingsSchema,
    `You review API test results and decide which are real bugs. Report one finding per check.
Set isIssue=false when the API behaved correctly. Lower the confidence when the failure could be caused by the
test itself (wrong test data, environment down, auth missing) rather than the product.
${SEVERITY_RULES}`,
    results
      .map(
        (r, i) => `Check ${i + 1} (case ${r.caseCode})
request: ${r.method} ${r.path} ${r.body}
expected: ${r.expectation} (status ${r.expectedStatus.join("/")})
actual status: ${r.status ?? "no response"}${r.networkError ? ` (${r.networkError})` : ""}, ${r.durationMs}ms
response body (first 2000 chars): ${r.responseBody.slice(0, 2000) || "(empty)"}`,
      )
      .join("\n\n"),
    "medium",
  );
  return out.findings;
}

function mockJudge(results: CheckResult[]): Finding[] {
  return results.map((r) => {
    const base = { caseCode: r.caseCode, expected: `${r.expectation} (status ${r.expectedStatus.join("/")})` };
    if (r.status === null) {
      return {
        ...base,
        isIssue: true,
        title: `${r.method} ${r.path} did not respond`,
        severity: "BLOCKER" as const,
        category: "Functional",
        actual: r.networkError ?? "No response",
        confidence: 60,
        reasoning: "No response at all; could also be the test environment being down.",
      };
    }
    const ok = r.expectedStatus.includes(r.status);
    const slow = r.durationMs > 2000;
    if (ok && !slow) {
      return { ...base, isIssue: false, title: "Passed", severity: "TRIVIAL" as const, category: "Functional", actual: `${r.status}`, confidence: 100, reasoning: "Status matched." };
    }
    if (r.status >= 500) {
      return {
        ...base,
        isIssue: true,
        title: `${r.method} ${r.path} returns ${r.status} for ${describeBody(r.body)}`,
        severity: "BLOCKER" as const,
        category: "Functional",
        actual: `${r.status} ${r.responseBody.slice(0, 120) || "(empty body)"}`,
        confidence: 95,
        reasoning: "Server error on a documented request.",
      };
    }
    if (!ok && r.status < 300 && r.expectedStatus.every((s) => s >= 400)) {
      return {
        ...base,
        isIssue: true,
        title: `${r.method} ${r.path} accepts invalid input: ${describeBody(r.body)}`,
        severity: "MINOR" as const,
        category: "Validation",
        actual: `${r.status} — request was accepted`,
        confidence: 88,
        reasoning: "Invalid input was accepted instead of rejected with 4xx.",
      };
    }
    if (!ok) {
      return {
        ...base,
        isIssue: true,
        title: `${r.method} ${r.path} returned ${r.status}, expected ${r.expectedStatus.join("/")}`,
        severity: "MAJOR" as const,
        category: "Contract",
        actual: `${r.status}`,
        confidence: 75,
        reasoning: "Status code differs from the spec.",
      };
    }
    return {
      ...base,
      isIssue: true,
      title: `${r.method} ${r.path} is slow (${r.durationMs}ms)`,
      severity: "MINOR" as const,
      category: "Performance",
      actual: `${r.durationMs}ms`,
      confidence: 70,
      reasoning: "Response took longer than 2 seconds.",
    };
  });
}

function describeBody(body: string) {
  return body ? body.replace(/[{}"]/g, "").replace(/:/g, ": ").replace(/,/g, ", ") : "no body";
}

// ---------- 4. mobile screen review (Claude vision, live mode only) ----------

const ScreenFindingSchema = z.object({
  title: z.string().describe("Bug title a developer understands without context"),
  severity: z.enum(["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "TRIVIAL"]),
  category: z.string().describe("Visual, Layout, Content, Functional or Accessibility"),
  expected: z.string(),
  actual: z.string().describe("What is visibly wrong, and where on the screen"),
  confidence: z.number().describe("0-100: how sure you are this is a real defect a user would notice"),
  reasoning: z.string(),
});
const ScreenReviewSchema = z.object({ findings: z.array(ScreenFindingSchema) });
export type ScreenFinding = z.infer<typeof ScreenFindingSchema>;

export async function reviewScreen(
  png: Buffer,
  ctx: { app: string; screen: string; story: string; criteria: string },
): Promise<ScreenFinding[]> {
  if (aiMode() === "mock") return [];
  const out = await structured(
    ScreenReviewSchema,
    `You are a meticulous mobile QA engineer reviewing one screenshot of an Android app.
Report only defects visible in this screenshot: cut-off or overlapping text, misaligned or overflowing elements,
broken images, placeholder or debug text, inconsistent spacing, unreadable contrast, wrong or missing content,
error messages. Do not report personal taste or things you cannot see. Return an empty list when the screen looks fine.
${SEVERITY_RULES}`,
    [
      { type: "image", source: { type: "base64", media_type: "image/png", data: png.toString("base64") } },
      {
        type: "text",
        text: `App: ${ctx.app}
Screen: ${ctx.screen}
${ctx.story ? `User story: ${ctx.story}\n` : ""}${ctx.criteria ? `Acceptance criteria:\n${ctx.criteria}` : ""}`,
      },
    ],
    "low",
  );
  return out.findings;
}

// ---------- 5. Figma vs app (Claude vision, live mode only) ----------

export async function compareWithDesign(
  figmaPng: Buffer,
  appPng: Buffer,
  ctx: { screen: string; frame: string },
): Promise<ScreenFinding[]> {
  if (aiMode() === "mock") return [];
  const img = (b: Buffer) => ({ type: "image" as const, source: { type: "base64" as const, media_type: "image/png" as const, data: b.toString("base64") } });
  const out = await structured(
    ScreenReviewSchema,
    `You compare an app screenshot with its Figma design, like a careful design QA reviewer.
Report each visible difference: missing or extra elements, wrong colours, font size/weight, spacing, alignment,
corner radius, icons and copy. Ignore the status bar, typed input values, and content that is clearly dynamic.
Say where on the screen each difference is. Return an empty list if the screen matches.
${SEVERITY_RULES}`,
    [
      { type: "text", text: `Image 1: Figma design "${ctx.frame}".` },
      img(figmaPng),
      { type: "text", text: `Image 2: the app screen "${ctx.screen}".` },
      img(appPng),
    ],
    "medium",
  );
  return out.findings;
}
