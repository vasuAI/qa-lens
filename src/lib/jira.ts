/**
 * Jira Cloud export (REST API v3). Settings come from .env:
 *   JIRA_BASE_URL=https://your-team.atlassian.net
 *   JIRA_EMAIL=you@company.com
 *   JIRA_API_TOKEN=…            (id.atlassian.com > Security > API tokens)
 *   JIRA_PROJECT_KEY=QA
 *   JIRA_ISSUE_TYPE=Bug         (optional)
 * Screenshots in the evidence are uploaded as attachments.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Issue, Module, Project, Severity } from "@prisma/client";
import { runDir } from "./storage";
import { SEV_LABEL } from "./ui";

const PRIORITY: Record<Severity, string> = { BLOCKER: "Highest", CRITICAL: "High", MAJOR: "Medium", MINOR: "Low", TRIVIAL: "Lowest" };

export const jiraConfigured = () =>
  !!(process.env.JIRA_BASE_URL && process.env.JIRA_EMAIL && process.env.JIRA_API_TOKEN && process.env.JIRA_PROJECT_KEY);

function conf() {
  const base = process.env.JIRA_BASE_URL!.replace(/\/+$/, "");
  const auth = `Basic ${Buffer.from(`${process.env.JIRA_EMAIL}:${process.env.JIRA_API_TOKEN}`).toString("base64")}`;
  return { base, auth, project: process.env.JIRA_PROJECT_KEY!, type: process.env.JIRA_ISSUE_TYPE || "Bug" };
}

type Adf = Record<string, unknown>;
const text = (t: string, marks?: string[]): Adf => ({ type: "text", text: t, ...(marks ? { marks: marks.map((m) => ({ type: m })) } : {}) });
const para = (...c: Adf[]): Adf => ({ type: "paragraph", content: c.filter((x) => (x.text as string)?.length !== 0) });
const heading = (t: string): Adf => ({ type: "heading", attrs: { level: 3 }, content: [text(t)] });
const list = (items: string[], ordered = false): Adf => ({
  type: ordered ? "orderedList" : "bulletList",
  content: items.map((i) => ({ type: "listItem", content: [para(text(i || "—"))] })),
});
const code = (t: string): Adf => ({ type: "codeBlock", content: [text(t.slice(0, 30_000) || "(empty)")] });

type Evidence = {
  type?: string;
  request?: string;
  response?: string;
  screenshot?: string | null;
  figma?: string | null;
  app?: string | null;
  diff?: string | null;
  log?: string | null;
  url?: string;
  browser?: string;
  device?: string;
  build?: string;
  frame?: string;
  figmaLink?: string;
  rows?: { text: string; property: string; design: string; app: string }[];
};

export function describe(issue: Issue, mod: Module & { project: Project }) {
  const ev = (issue.evidence ?? {}) as Evidence;
  const steps = (issue.steps as string[]) ?? [];
  const portal = (process.env.PORTAL_URL || "http://localhost:3000").replace(/\/+$/, "");
  const doc: Adf[] = [
    para(text("Severity: ", ["strong"]), text(`${SEV_LABEL[issue.severity]} · ${issue.category} · ${issue.surface} · AI confidence ${issue.confidence}%`)),
    para(text("Module: ", ["strong"]), text(`${mod.project.name} › ${mod.name}${mod.storyKey ? ` (${mod.storyKey})` : ""}`)),
    heading("Expected"),
    para(text(issue.expected || "—")),
    heading("Actual"),
    para(text(issue.actual || "—")),
  ];
  if (steps.length) doc.push(heading("Steps to reproduce"), list(steps, true));
  const env = [ev.url && `URL: ${ev.url}`, ev.browser && `Browser: ${ev.browser}`, ev.device && `Device: ${ev.device}`, ev.build && `Build: ${ev.build}`].filter(Boolean) as string[];
  if (env.length) doc.push(heading("Environment"), list(env));
  if (ev.rows?.length) doc.push(heading(`Design (Figma "${ev.frame ?? ""}")`), list(ev.rows.map((r) => `${r.text} · ${r.property}: Figma ${r.design}, app ${r.app}`)));
  if (ev.figmaLink) doc.push(para(text("Figma frame: "), { type: "text", text: ev.figmaLink, marks: [{ type: "link", attrs: { href: ev.figmaLink } }] }));
  if (ev.request) doc.push(heading("Request"), code(ev.request));
  if (ev.response) doc.push(heading("Response"), code(ev.response));
  if (ev.log) doc.push(heading("Log"), code(ev.log.slice(0, 8000)));
  const back = `${portal}/modules/${issue.moduleId}?tab=issues&issue=${issue.id}`;
  doc.push(para(text(`Reported by QA Lens (${issue.code}): `), { type: "text", text: back, marks: [{ type: "link", attrs: { href: back } }] }));
  return { type: "doc", version: 1, content: doc };
}

/** Local files behind the evidence image URLs (/api/files/runs/<runId>/<file>). */
function attachments(issue: Issue) {
  const ev = (issue.evidence ?? {}) as Evidence;
  const files: string[] = [];
  for (const u of [ev.screenshot, ev.figma, ev.app, ev.diff]) {
    const m = u?.match(/^\/api\/files\/runs\/([a-zA-Z0-9_-]+)\/([a-z0-9-]+\.png)$/i);
    if (m) files.push(path.join(runDir(m[1]), m[2]));
  }
  return files;
}

async function call(pathname: string, init: RequestInit) {
  const { base, auth } = conf();
  const res = await fetch(`${base}${pathname}`, {
    ...init,
    headers: { authorization: auth, accept: "application/json", ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(60_000),
  });
  const body = await res.text();
  let json: { errors?: Record<string, string>; errorMessages?: string[]; key?: string } = {};
  try {
    json = JSON.parse(body);
  } catch {}
  return { res, json, body };
}

export async function createJiraIssue(issue: Issue, mod: Module & { project: Project }) {
  const { base, project, type } = conf();
  const fields: Record<string, unknown> = {
    project: { key: project },
    issuetype: { name: type },
    summary: `[${issue.code}] ${issue.title}`.slice(0, 254),
    description: describe(issue, mod),
    labels: ["qa-lens", issue.surface.replace(/\s+/g, "-").toLowerCase()],
    priority: { name: PRIORITY[issue.severity] },
  };
  let r = await call("/rest/api/3/issue", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fields }) });
  // Some projects hide the priority field; send the issue without it rather than failing.
  if (r.res.status === 400 && r.json.errors?.priority) {
    delete fields.priority;
    r = await call("/rest/api/3/issue", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fields }) });
  }
  if (r.res.status === 401 || r.res.status === 403) throw new Error(`Jira refused the login (${r.res.status}). Check JIRA_EMAIL and JIRA_API_TOKEN.`);
  if (!r.res.ok || !r.json.key) {
    const why = [...(r.json.errorMessages ?? []), ...Object.entries(r.json.errors ?? {}).map(([k, v]) => `${k}: ${v}`)].join("; ");
    throw new Error(`Jira error ${r.res.status}${why ? `: ${why}` : ""}`);
  }
  const key = r.json.key;

  for (const file of attachments(issue)) {
    const data = await readFile(file).catch(() => null);
    if (!data) continue;
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(data)], { type: "image/png" }), path.basename(file));
    await call(`/rest/api/3/issue/${key}/attachments`, { method: "POST", headers: { "X-Atlassian-Token": "no-check" }, body: form });
  }
  return { key, url: `${base}/browse/${key}` };
}
