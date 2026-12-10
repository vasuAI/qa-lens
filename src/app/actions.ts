"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import type { CaseStatus, IssueStatus, Severity } from "@prisma/client";
import { db } from "@/lib/db";
import { enqueue, QUEUES } from "@/lib/queue";
import { parseSpec } from "@/lib/openapi";
import { hasLoginCredentials, parsePath } from "@/lib/flow";
import { rm } from "node:fs/promises";
import { apkPath, runDir } from "@/lib/storage";
import { iosAppDir } from "@/lib/ios";
import { SEVERITIES } from "@/lib/ui";
import { createJiraIssue, fetchJiraStory, jiraConfigured } from "@/lib/jira";
import { importedModuleName, type ImportedStory } from "@/lib/stories-sheet";
import { storiesFromFile } from "@/lib/stories-file";
import { can, getUser, requireUser } from "@/lib/auth";

// Every action checks the session itself: QA or Admin can change things, Viewers can only read.
async function notQa() {
  const user = await getUser();
  if (!user) return { ok: false, message: "Your session ended. Sign in again." };
  if (!can(user, "QA")) return { ok: false, message: "Viewers cannot change anything. Ask an admin for QA access." };
  return null;
}

const str = (fd: FormData, key: string) => String(fd.get(key) ?? "").trim();

export async function createProject(fd: FormData) {
  await requireUser("QA");
  const name = str(fd, "name");
  if (!name) return;
  const project = await db.project.create({ data: { name } });
  redirect(`/projects/${project.id}`);
}

export async function createModule(fd: FormData) {
  await requireUser("QA");
  const projectId = str(fd, "projectId");
  const name = str(fd, "name");
  if (!projectId || !name) return;
  const mod = await db.module.create({ data: { projectId, name } });
  redirect(`/modules/${mod.id}?tab=inputs`);
}

export type SaveState = { ok: boolean; message: string } | null;

export async function saveInputs(_prev: SaveState, fd: FormData): Promise<SaveState> {
  const denied = await notQa();
  if (denied) return denied;
  const id = str(fd, "moduleId");
  const apiSpec = String(fd.get("apiSpec") ?? "");
  const apiBaseUrl = str(fd, "apiBaseUrl");
  const figmaUrl = str(fd, "figmaUrl");
  const webUrl = str(fd, "webUrl");
  const targetPath = String(fd.get("targetPath") ?? "").trim();
  try {
    if (webUrl && !/^https?:\/\//.test(webUrl)) return { ok: false, message: "Web app URL should start with http:// or https://" };
    if (webUrl) new URL(webUrl);
    const parsedPath = parsePath(targetPath);
    if (parsedPath.errors.length) return { ok: false, message: parsedPath.errors[0] };
    const testData = str(fd, "testData");
    const needsAccount =
      parsedPath.steps.some((s) => s.kind === "login") || parsedPath.steps.some((s) => s.kind === "reach");
    if (needsAccount && !hasLoginCredentials(testData)) {
      return {
        ok: false,
        message:
          'Screen path needs a test account (login or go to a screen). Add email: and password: under Story & test data, then Save.',
      };
    }
    const endpoints = parseSpec(apiSpec);
    if (apiBaseUrl) new URL(apiBaseUrl);
    if (figmaUrl && !/^https:\/\/(www\.)?figma\.com\/(design|file|proto)\//.test(figmaUrl)) {
      return { ok: false, message: "Figma link should look like https://www.figma.com/design/…" };
    }
    await db.module.update({
      where: { id },
      data: {
        storyKey: str(fd, "storyKey") || null,
        story: str(fd, "story"),
        acceptanceCriteria: str(fd, "acceptanceCriteria"),
        testData,
        apiSpec,
        apiBaseUrl,
        apiAuthHeader: str(fd, "apiAuthHeader"),
        figmaUrl,
        webUrl,
        targetPath,
      },
    });
    revalidatePath(`/modules/${id}`);
    return { ok: true, message: `Saved. ${endpoints.length} API endpoints found in the spec.` };
  } catch (err) {
    const msg = err instanceof TypeError ? "API base URL or web app URL is not a valid URL." : (err as Error).message;
    return { ok: false, message: msg };
  }
}

export async function generateCases(fd: FormData) {
  await requireUser("QA");
  const moduleId = str(fd, "moduleId");
  const mod = await db.module.findUniqueOrThrow({ where: { id: moduleId } });
  if (!mod.story && !mod.acceptanceCriteria) {
    redirect(`/modules/${moduleId}?tab=inputs&error=story`);
  }
  const job = await db.job.create({ data: { moduleId, kind: "generate-cases" } });
  await enqueue(QUEUES.generateCases, { jobId: job.id, moduleId });
  redirect(`/modules/${moduleId}?tab=cases`);
}

export async function setCaseStatus(fd: FormData) {
  await requireUser("QA");
  const id = str(fd, "caseId");
  const status = str(fd, "status") as CaseStatus;
  if (!["REVIEW", "APPROVED", "REJECTED"].includes(status)) return;
  const tc = await db.testCase.update({ where: { id }, data: { status } });
  revalidatePath(`/modules/${tc.moduleId}`);
}

export async function approveAllCases(fd: FormData) {
  await requireUser("QA");
  const moduleId = str(fd, "moduleId");
  await db.testCase.updateMany({ where: { moduleId, status: "REVIEW" }, data: { status: "APPROVED" } });
  revalidatePath(`/modules/${moduleId}`);
}

export async function deleteRejectedCases(fd: FormData) {
  await requireUser("QA");
  const moduleId = str(fd, "moduleId");
  await db.testCase.deleteMany({ where: { moduleId, status: "REJECTED" } });
  revalidatePath(`/modules/${moduleId}`);
}

export async function startApiRun(fd: FormData) {
  await requireUser("QA");
  const moduleId = str(fd, "moduleId");
  const run = await db.run.create({ data: { moduleId, agent: "API" } });
  await enqueue(QUEUES.runApiAgent, { runId: run.id, moduleId });
  redirect(`/modules/${moduleId}?tab=run`);
}

export async function startMobileRun(fd: FormData) {
  await requireUser("QA");
  const moduleId = str(fd, "moduleId");
  const run = await db.run.create({ data: { moduleId, agent: "Mobile" } });
  await enqueue(QUEUES.runMobileAgent, {
    runId: run.id,
    moduleId,
    useTestAccount: fd.get("useTestAccount") === "on",
    compareFigma: fd.get("compareFigma") === "on",
    freshInstall: fd.get("freshInstall") === "on",
    runFunctionalTests: fd.get("runFunctionalTests") === "on",
  });
  redirect(`/modules/${moduleId}?tab=run`);
}

export async function startIosRun(fd: FormData) {
  await requireUser("QA");
  const moduleId = str(fd, "moduleId");
  const run = await db.run.create({ data: { moduleId, agent: "iOS" } });
  await enqueue(QUEUES.runIosAgent, {
    runId: run.id,
    moduleId,
    useTestAccount: fd.get("useTestAccount") === "on",
    compareFigma: fd.get("compareFigma") === "on",
    freshInstall: fd.get("freshInstall") === "on",
    runFunctionalTests: fd.get("runFunctionalTests") === "on",
  });
  redirect(`/modules/${moduleId}?tab=run`);
}

export async function startDesignCompare(fd: FormData) {
  await requireUser("QA");
  const moduleId = str(fd, "moduleId");
  const source = str(fd, "source") === "iOS" ? "iOS" : "Mobile";
  const run = await db.run.create({ data: { moduleId, agent: source === "iOS" ? "iOS design" : "Design" } });
  await enqueue(QUEUES.runDesignCompare, { runId: run.id, moduleId, source });
  redirect(`/modules/${moduleId}?tab=run`);
}

export async function startWebRun(fd: FormData) {
  await requireUser("QA");
  const moduleId = str(fd, "moduleId");
  const run = await db.run.create({ data: { moduleId, agent: "Web" } });
  await enqueue(QUEUES.runWebAgent, { runId: run.id, moduleId, useTestAccount: fd.get("useTestAccount") === "on", compareFigma: fd.get("compareFigma") === "on" });
  redirect(`/modules/${moduleId}?tab=run`);
}

export async function startWebDesignCompare(fd: FormData) {
  await requireUser("QA");
  const moduleId = str(fd, "moduleId");
  const run = await db.run.create({ data: { moduleId, agent: "Web design" } });
  await enqueue(QUEUES.runWebDesign, { runId: run.id, moduleId });
  redirect(`/modules/${moduleId}?tab=run`);
}

export type UploadedStory = {
  id: string;
  name: string;
  storyKey: string;
  story: string;
  acceptanceCriteria: string;
  testData: string;
};

export type JiraStoryState =
  | { ok: true; storyKey: string; story: string; acceptanceCriteria: string; testData: string; message: string; stories?: UploadedStory[] }
  | { ok: false; message: string };

/** Reads a Jira issue link and stores the story, acceptance criteria and any test data on the module. */
export async function readJiraStory(moduleId: string, link: string): Promise<JiraStoryState> {
  const denied = await notQa();
  if (denied) return { ok: false, message: denied.message };
  const mod = await db.module.findUnique({ where: { id: moduleId } });
  if (!mod) return { ok: false, message: "That module no longer exists." };
  try {
    const story = await fetchJiraStory(link);
    const testData = story.testData || mod.testData;
    await db.module.update({
      where: { id: moduleId },
      data: {
        storyKey: story.key,
        story: story.story,
        acceptanceCriteria: story.acceptanceCriteria,
        testData,
      },
    });
    revalidatePath(`/modules/${moduleId}`);
    return {
      ok: true,
      storyKey: story.key,
      story: story.story,
      acceptanceCriteria: story.acceptanceCriteria,
      testData,
      message: `Filled ${story.key} from Jira.`,
    };
  } catch (err) {
    return { ok: false, message: (err as Error).message };
  }
}

const SHEET_LIMIT = 20;
const SHEET_BYTES = 5 * 1024 * 1024;

/** Fills this module from a spreadsheet and adds the other rows as related stories in the same project. */
export async function importStoryFiles(moduleId: string, fd: FormData): Promise<JiraStoryState> {
  const denied = await notQa();
  if (denied) return { ok: false, message: denied.message };
  const mod = await db.module.findUnique({ where: { id: moduleId } });
  if (!mod) return { ok: false, message: "That module no longer exists." };
  const files = fd.getAll("files").filter((file): file is File => file instanceof File && file.size > 0);
  if (!files.length) return { ok: false, message: "Choose a Word, CSV, Excel, or XML file." };
  if (files.length > SHEET_LIMIT) return { ok: false, message: `Upload up to ${SHEET_LIMIT} files at a time.` };
  try {
    const stories: ImportedStory[] = [];
    for (const file of files) {
      if (file.size > SHEET_BYTES) return { ok: false, message: `${file.name} is larger than 5 MB.` };
      stories.push(...(await storiesFromFile(Buffer.from(await file.arrayBuffer()), file.name)));
    }
    const primaryAt = pickPrimary(stories, mod.storyKey, mod.name);
    const primary = stories[primaryAt];
    const testData = primary.testData || mod.testData;
    await db.module.update({
      where: { id: mod.id },
      data: {
        storyKey: primary.storyKey || null,
        story: primary.story,
        acceptanceCriteria: primary.acceptanceCriteria,
        testData,
      },
    });
    const siblings = await db.module.findMany({
      where: { projectId: mod.projectId },
      select: { id: true, name: true, storyKey: true, testData: true },
    });
    const used = new Set<string>([mod.id]);
    const listed: UploadedStory[] = [];
    listed[primaryAt] = {
      id: mod.id,
      name: mod.name,
      storyKey: primary.storyKey,
      story: primary.story,
      acceptanceCriteria: primary.acceptanceCriteria,
      testData,
    };
    for (let i = 0; i < stories.length; i++) {
      if (i === primaryAt) continue;
      const story = stories[i];
      if (story.storyKey && listed.some((item) => item?.storyKey.toLowerCase() === story.storyKey.toLowerCase())) continue;
      const moduleName = importedModuleName(story);
      const existing = siblings.find((item) => {
        if (used.has(item.id)) return false;
        const keyMatch = !!story.storyKey && item.storyKey?.toLowerCase() === story.storyKey.toLowerCase();
        const nameMatch = item.name.toLowerCase() === moduleName.toLowerCase();
        return keyMatch || nameMatch;
      });
      const storedTest = story.testData || existing?.testData || "";
      if (existing) {
        await db.module.update({
          where: { id: existing.id },
          data: {
            storyKey: story.storyKey || existing.storyKey,
            story: story.story,
            acceptanceCriteria: story.acceptanceCriteria,
            ...(story.testData ? { testData: story.testData } : {}),
          },
        });
        used.add(existing.id);
        listed[i] = {
          id: existing.id,
          name: existing.name,
          storyKey: story.storyKey || existing.storyKey || "",
          story: story.story,
          acceptanceCriteria: story.acceptanceCriteria,
          testData: storedTest,
        };
        continue;
      }
      const created = await db.module.create({
        data: {
          projectId: mod.projectId,
          name: moduleName,
          storyKey: story.storyKey || null,
          story: story.story,
          acceptanceCriteria: story.acceptanceCriteria,
          testData: story.testData,
        },
      });
      siblings.push({ id: created.id, name: created.name, storyKey: created.storyKey, testData: created.testData });
      used.add(created.id);
      listed[i] = {
        id: created.id,
        name: created.name,
        storyKey: story.storyKey,
        story: story.story,
        acceptanceCriteria: story.acceptanceCriteria,
        testData: story.testData,
      };
    }
    revalidatePath(`/modules/${moduleId}`);
    revalidatePath("/", "layout");
    const read = stories.length > 1 ? `Read ${stories.length} stories.` : primary.storyKey ? `Read ${primary.storyKey}.` : "Read the story from your file.";
    return {
      ok: true,
      storyKey: primary.storyKey,
      story: primary.story,
      acceptanceCriteria: primary.acceptanceCriteria,
      testData,
      stories: listed.filter(Boolean),
      message: read,
    };
  } catch (err) {
    return { ok: false, message: (err as Error).message };
  }
}

function pickPrimary(stories: ImportedStory[], storyKey: string | null, moduleName: string) {
  if (storyKey) {
    const match = stories.findIndex((story) => story.storyKey.toLowerCase() === storyKey.toLowerCase());
    if (match >= 0) return match;
  }
  const byName = stories.findIndex((story) => story.name.toLowerCase() === moduleName.toLowerCase());
  return byName >= 0 ? byName : 0;
}

export type JiraState = { ok: boolean; message: string } | null;

/** Sends one issue, or every confirmed issue not sent yet, to Jira. */
export async function sendToJira(_prev: JiraState, fd: FormData): Promise<JiraState> {
  const denied = await notQa();
  if (denied) return denied;
  const issueId = str(fd, "issueId");
  const moduleId = str(fd, "moduleId");
  if (!jiraConfigured()) return { ok: false, message: "Jira is not set up. Add JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN and JIRA_PROJECT_KEY to .env and restart." };
  const issues = issueId
    ? await db.issue.findMany({ where: { id: issueId } })
    : await db.issue.findMany({ where: { moduleId, status: "CONFIRMED", jiraKey: null }, orderBy: [{ severity: "asc" }, { code: "asc" }] });
  if (!issues.length) return { ok: false, message: "No confirmed issues left to send." };
  const sent: string[] = [];
  try {
    for (const issue of issues) {
      if (issue.jiraKey) {
        sent.push(issue.jiraKey);
        continue;
      }
      const mod = await db.module.findUniqueOrThrow({ where: { id: issue.moduleId }, include: { project: true } });
      const r = await createJiraIssue(issue, mod);
      await db.issue.update({ where: { id: issue.id }, data: { jiraKey: r.key, jiraUrl: r.url } });
      sent.push(r.key);
    }
  } catch (err) {
    revalidatePath(`/modules/${issues[0].moduleId}`);
    return { ok: false, message: `${sent.length ? `Sent ${sent.join(", ")}, then: ` : ""}${(err as Error).message}` };
  }
  revalidatePath(`/modules/${issues[0].moduleId}`);
  return { ok: true, message: `Sent to Jira: ${sent.join(", ")}` };
}

export async function setIssueStatus(fd: FormData) {
  await requireUser("QA");
  const id = str(fd, "issueId");
  const status = str(fd, "status") as IssueStatus;
  if (!["OPEN", "CONFIRMED", "FALSE_POSITIVE"].includes(status)) return;
  const issue = await db.issue.update({ where: { id }, data: { status } });
  revalidatePath(`/modules/${issue.moduleId}`);
}

export async function setIssueSeverity(fd: FormData) {
  await requireUser("QA");
  const id = str(fd, "issueId");
  const severity = str(fd, "severity") as Severity;
  if (!SEVERITIES.includes(severity)) return;
  const issue = await db.issue.update({ where: { id }, data: { severity } });
  revalidatePath(`/modules/${issue.moduleId}`);
}

/** Files a module owns on disk: its builds and every run's screenshots. */
async function removeModuleFiles(moduleIds: string[]) {
  const runs = await db.run.findMany({ where: { moduleId: { in: moduleIds } }, select: { id: true } });
  const paths = [...moduleIds.flatMap((id) => [apkPath(id), iosAppDir(id)]), ...runs.map((r) => runDir(r.id))];
  await Promise.all(paths.map((p) => rm(p, { recursive: true, force: true }).catch(() => {})));
}

export async function deleteModule(fd: FormData) {
  await requireUser("ADMIN");
  const id = str(fd, "moduleId");
  const mod = await db.module.findUnique({ where: { id }, select: { projectId: true } });
  if (!mod) return;
  await removeModuleFiles([id]);
  await db.module.delete({ where: { id } }); // test cases, runs, issues and jobs go with it (cascade)
  revalidatePath("/", "layout");
  redirect(`/projects/${mod.projectId}`);
}

export async function deleteProject(fd: FormData) {
  await requireUser("ADMIN");
  const id = str(fd, "projectId");
  const modules = await db.module.findMany({ where: { projectId: id }, select: { id: true } });
  await removeModuleFiles(modules.map((m) => m.id));
  await db.project.delete({ where: { id } });
  revalidatePath("/", "layout");
  redirect("/");
}
