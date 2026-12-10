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
import { arrangeStory } from "./story-text";
import { SEV_LABEL } from "./ui";

const PRIORITY: Record<Severity, string> = { BLOCKER: "Highest", CRITICAL: "High", MAJOR: "Medium", MINOR: "Low", TRIVIAL: "Lowest" };

export const jiraConfigured = () =>
  !!(process.env.JIRA_BASE_URL && process.env.JIRA_EMAIL && process.env.JIRA_API_TOKEN && process.env.JIRA_PROJECT_KEY);

type JiraAuth = { base: string; auth: string };

/** Reading a story only needs the site and login. Creating issues also needs JIRA_PROJECT_KEY. */
function jiraAuth(): JiraAuth {
  const base = process.env.JIRA_BASE_URL?.replace(/\/+$/, "") ?? "";
  const email = process.env.JIRA_EMAIL ?? "";
  const token = process.env.JIRA_API_TOKEN ?? "";
  if (!base || !email || !token) {
    throw new Error("Jira is not set up. Add JIRA_BASE_URL, JIRA_EMAIL and JIRA_API_TOKEN to .env and restart.");
  }
  return { base, auth: `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}` };
}

function conf() {
  const project = process.env.JIRA_PROJECT_KEY;
  if (!project) throw new Error("Jira is not set up. Add JIRA_PROJECT_KEY to .env and restart.");
  return { ...jiraAuth(), project, type: process.env.JIRA_ISSUE_TYPE || "Bug" };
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
  const { base, auth } = jiraAuth();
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

const ISSUE_KEY = /^[A-Z][A-Z0-9_]+-\d+$/;

/** A browse URL, a board link with selectedIssue, or a bare key such as CWC-12. */
export function jiraIssueRef(input: string): { key: string; host: string | null } | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const bare = trimmed.match(/^[A-Za-z][A-Za-z0-9_]+-\d+$/);
  if (bare) return { key: bare[0].toUpperCase(), host: null };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  const selected = url.searchParams.get("selectedIssue") ?? url.searchParams.get("issueKey");
  if (selected && ISSUE_KEY.test(selected.toUpperCase())) return { key: selected.toUpperCase(), host: url.host };
  const parts = url.pathname.split("/").filter(Boolean);
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = decodeURIComponent(parts[i]).toUpperCase();
    if (ISSUE_KEY.test(part)) return { key: part, host: url.host };
  }
  return null;
}

type AdfNode = { type?: string; text?: string; attrs?: { text?: string }; content?: AdfNode[] };

function adfText(node: AdfNode | undefined): string {
  if (!node) return "";
  if (node.type === "text") return node.text ?? "";
  if (node.type === "hardBreak") return "\n";
  if (node.type === "mention") return node.attrs?.text ?? "";
  return (node.content ?? []).map(adfText).join("");
}

const SECTION = /^(acceptance criteria|test data)\s*:?$/i;

/** Headings and labelled paragraphs split a Jira description into story, criteria and test data. */
function adfSections(node: AdfNode): { heading: string; lines: string[] }[] {
  const sections: { heading: string; lines: string[] }[] = [{ heading: "", lines: [] }];
  const walk = (n: AdfNode) => {
    const label = n.type === "paragraph" || n.type === "heading" ? adfText(n).trim() : "";
    if (n.type === "heading" || (n.type === "paragraph" && SECTION.test(label))) {
      sections.push({ heading: label, lines: [] });
      return;
    }
    if (n.type === "paragraph" || n.type === "codeBlock") {
      const line = adfText(n).trim();
      if (line) sections[sections.length - 1].lines.push(line);
      return;
    }
    if (n.type === "listItem") {
      const line = adfText(n).replace(/\s+/g, " ").trim();
      if (line) sections[sections.length - 1].lines.push(line);
      return;
    }
    for (const child of n.content ?? []) walk(child);
  };
  walk(node);
  return sections;
}

function fieldText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (value && typeof value === "object" && (value as AdfNode).type === "doc") {
    return adfSections(value as AdfNode)
      .flatMap((s) => s.lines)
      .join("\n")
      .trim();
  }
  return "";
}

function joinUnique(parts: string[]) {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts.map((s) => s.trim()).filter(Boolean)) {
    if (seen.has(part)) continue;
    seen.add(part);
    out.push(part);
  }
  return out.join("\n");
}

function plainSections(text: string) {
  const sections: { heading: string; lines: string[] }[] = [{ heading: "", lines: [] }];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim().replace(/^[*#-]\s+/, "");
    if (SECTION.test(trimmed)) sections.push({ heading: trimmed, lines: [] });
    else if (trimmed) sections[sections.length - 1].lines.push(trimmed);
  }
  return sections;
}

export type JiraStoryFields = { story: string; acceptanceCriteria: string; testData: string };

/** Pulls the story text, acceptance criteria and test data out of a Jira issue payload. */
export function storyFromJiraIssue(issue: { fields?: Record<string, unknown>; names?: Record<string, string> }): JiraStoryFields {
  const fields = issue.fields ?? {};
  const names = issue.names ?? {};
  const summary = typeof fields.summary === "string" ? fields.summary.trim() : "";
  const description = fields.description;
  const sections = description && typeof description === "object" && (description as AdfNode).type === "doc" ? adfSections(description as AdfNode) : [];
  const ac: string[] = [];
  const test: string[] = [];
  const story: string[] = [];
  if (typeof description === "string" && description.trim()) {
    const plain = plainSections(description);
    if (plain.some((s) => s.heading)) sections.push(...plain);
    else story.push(description.trim());
  }
  for (const section of sections) {
    if (/acceptance criteria/i.test(section.heading)) ac.push(section.lines.join("\n"));
    else if (/test data/i.test(section.heading)) test.push(section.lines.join("\n"));
    else if (section.lines.length) story.push(section.heading && !/^(description|user story|story)$/i.test(section.heading) ? `${section.heading}\n${section.lines.join("\n")}` : section.lines.join("\n"));
  }
  for (const [id, name] of Object.entries(names)) {
    if (id === "summary" || id === "description") continue;
    const value = fieldText(fields[id]);
    if (!value) continue;
    if (/acceptance criteria/i.test(name)) ac.push(value);
    else if (/^test data$/i.test(name)) test.push(value);
  }
  let storyText = joinUnique(story);
  if (!storyText) storyText = summary;
  else if (summary && !storyText.toLowerCase().includes(summary.toLowerCase())) storyText = `${summary}\n\n${storyText}`;
  const arranged = arrangeStory({
    storyKey: "",
    name: summary,
    story: storyText,
    acceptanceCriteria: joinUnique(ac),
    testData: joinUnique(test),
  });
  return { story: arranged.story, acceptanceCriteria: arranged.acceptanceCriteria, testData: arranged.testData };
}

export async function fetchJiraStory(link: string) {
  const ref = jiraIssueRef(link);
  if (!ref) throw new Error("Paste a Jira issue link, like https://your-team.atlassian.net/browse/CWC-12.");
  const { base } = jiraAuth();
  let expected = "";
  try {
    expected = new URL(base).host;
  } catch {
    throw new Error("JIRA_BASE_URL is not a valid URL.");
  }
  if (ref.host && ref.host !== expected) throw new Error(`That link is on ${ref.host}, but Jira is set up for ${expected}.`);
  const r = await call(`/rest/api/3/issue/${encodeURIComponent(ref.key)}?expand=names`, { method: "GET" });
  if (r.res.status === 401 || r.res.status === 403) throw new Error(`Jira refused the login (${r.res.status}). Check JIRA_EMAIL and JIRA_API_TOKEN.`);
  if (r.res.status === 404) throw new Error(`Jira issue ${ref.key} was not found, or this token cannot see it.`);
  if (!r.res.ok) throw new Error(`Jira error ${r.res.status}`);
  const issue = JSON.parse(r.body) as { key?: string; fields?: Record<string, unknown>; names?: Record<string, string> };
  const fields = storyFromJiraIssue(issue);
  if (!fields.story) throw new Error(`${ref.key} has no summary or description to import.`);
  return { key: issue.key || ref.key, url: `${base}/browse/${issue.key || ref.key}`, ...fields };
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
