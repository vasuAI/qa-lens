"use server";

import { queueLoadRun } from "@/lib/load-runs";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import type { CaseStatus, IssueStatus, Severity } from "@prisma/client";
import { db } from "@/lib/db";
import { enqueue, QUEUES } from "@/lib/queue";
import {
  catalogOf,
  collectionToSpec,
  parseApiCollection,
  requestKey,
  requestsForKeys,
  swaggerSpecCandidates,
  type CatalogRequest,
  type SectionApi,
} from "@/lib/api-collection";
import { parseSpec } from "@/lib/openapi";
import { normaliseLoadSettings, parseFlow } from "@/lib/load";
import { hasLoginCredentials, parsePath, parseStoryBundle, pathNeedsTestAccount, serializeStoryBundle, type BundledStory } from "@/lib/flow";
import { rm } from "node:fs/promises";
import { apkPath, runDir } from "@/lib/storage";
import { iosAppDir } from "@/lib/ios";
import { SEVERITIES } from "@/lib/ui";
import { createJiraIssue, fetchJiraStory, jiraConfigured } from "@/lib/jira";
import { importedModuleName, type ImportedStory } from "@/lib/stories-sheet";
import { storiesFromFile } from "@/lib/stories-file";
import { can, getUser, requireUser } from "@/lib/auth";

export type { CatalogRequest, SectionApi };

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
  let apiSpec = String(fd.get("apiSpec") ?? "");
  const apiBaseUrl = str(fd, "apiBaseUrl");
  const figmaUrl = str(fd, "figmaUrl");
  const webUrl = str(fd, "webUrl");
  const targetPath = String(fd.get("targetPath") ?? "").trim();
  try {
    if (webUrl && !/^https?:\/\//.test(webUrl)) return { ok: false, message: "Web app URL should start with http:// or https://" };
    if (webUrl) new URL(webUrl);
    const parsedPath = parsePath(targetPath);
    if (parsedPath.errors.length) return { ok: false, message: parsedPath.errors[0] };
    const saved = await db.module.findUnique({
      where: { id },
      select: { testData: true, project: { select: { apiCollection: true } } },
    });
    if (!saved) return { ok: false, message: "That module no longer exists." };
    // Story boxes start empty. A blank Test data field means keep the account already saved.
    const testData = str(fd, "testData") || saved.testData;
    if (pathNeedsTestAccount(parsedPath.steps) && !hasLoginCredentials(testData)) {
      return {
        ok: false,
        message:
          "Screen path needs a test account. Add email: and password: under Story, then Save.",
      };
    }
    if (fd.get("apiSelection") === "1" && saved?.project.apiCollection.trim()) {
      try {
        const collection = parseApiCollection(saved.project.apiCollection);
        const known = new Set(catalogOf(collection.requests).map((request) => request.key));
        const picked = [...new Set(fd.getAll("apiPicked").map((key) => String(key).trim()).filter((key) => known.has(key)))];
        let current: string[] = [];
        try {
          current = parseSpec(apiSpec).map((endpoint) => requestKey(endpoint.method, endpoint.path)).filter((key) => known.has(key));
        } catch {
          current = [];
        }
        const same = picked.length === current.length && picked.every((key) => current.includes(key));
        // The spec field can still hold the previous selection when Save is clicked before the tick is written.
        if (!same) apiSpec = selectionSpec(collection.requests, picked);
      } catch {
        // Keep the spec already in the form when the stored collection cannot be read.
      }
    }
    const endpoints = parseSpec(apiSpec);
    if (apiBaseUrl) new URL(apiBaseUrl);
    // Load test settings live on the API tab; a form without them (older page) keeps what is saved.
    const apiLoad = fd.has("loadPreset") ? loadSettingsFrom(fd) : undefined;
    if (apiLoad) {
      const flow = parseFlow(apiLoad.flow);
      if (flow.errors.length) return { ok: false, message: flow.errors[0] };
    }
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
        apiParams: str(fd, "apiParams"),
        ...(apiLoad ? { apiLoad: JSON.stringify(apiLoad) } : {}),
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

export type ApiCollectionState =
  | { ok: true; message: string; spec: string; requests: CatalogRequest[]; picked: string[]; baseUrl: string }
  | { ok: false; message: string };

const SPEC_BYTES = 2 * 1024 * 1024;

function blockedHost(hostname: string) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "metadata.google.internal" || host === "169.254.169.254";
}

/** Swagger UI does not offer the spec as a file. Follow the page link to `/swagger-json`. */
async function readSpecFromUrl(input: string) {
  let page: URL;
  try {
    page = new URL(input.trim());
  } catch {
    throw new Error("Paste a full Swagger link, starting with http:// or https://");
  }
  if (page.protocol !== "http:" && page.protocol !== "https:") throw new Error("The link should start with http:// or https://");
  if (blockedHost(page.hostname)) throw new Error("That address cannot be read.");
  let sawPage = false;
  for (const candidate of swaggerSpecCandidates(page.toString())) {
    const target = new URL(candidate);
    if (target.origin !== page.origin) continue;
    const response = await fetch(target, { redirect: "manual", signal: AbortSignal.timeout(15000) });
    if (response.status !== 200) continue;
    const text = await response.text();
    if (text.length > SPEC_BYTES) throw new Error("That spec is larger than 2 MB.");
    if (/<!doctype html/i.test(text) || /<html[\s>]/i.test(text)) {
      sawPage = true;
      continue;
    }
    try {
      const collection = parseApiCollection(text);
      if (!collection.requests.length) continue;
      return { text, collection, baseUrl: collection.baseUrl || page.origin };
    } catch {
      continue;
    }
  }
  if (sawPage) {
    throw new Error("That link opens the Swagger page. The spec was not next to it. Try the link that ends with /swagger-json.");
  }
  throw new Error("Could not read an API spec from that link.");
}

function pickedKeys(specText: string, requests: CatalogRequest[]) {
  let known: Set<string>;
  try {
    known = new Set(parseSpec(specText).map((endpoint) => requestKey(endpoint.method, endpoint.path)));
  } catch {
    known = new Set();
  }
  return requests.map((request) => request.key).filter((key) => known.has(key));
}

function selectionSpec(requests: ReturnType<typeof parseApiCollection>["requests"], keys: string[]) {
  const mine = requestsForKeys(requests, keys);
  return mine.length ? collectionToSpec(mine) : "";
}

/** Saves one Swagger or Postman file for the project and keeps this module's section for the API agent. */
export async function importApiCollection(moduleId: string, fd: FormData): Promise<ApiCollectionState> {
  const denied = await notQa();
  if (denied) return { ok: false, message: denied.message };
  const mod = await db.module.findUnique({
    where: { id: moduleId },
    select: { id: true, name: true, storyKey: true, projectId: true, apiBaseUrl: true, apiSpec: true },
  });
  if (!mod) return { ok: false, message: "That module no longer exists." };
  const file = fd.get("file");
  const url = str(fd, "url");
  try {
    let text = "";
    let baseUrl = "";
    if (file instanceof File && file.size > 0) {
      if (file.size > SPEC_BYTES) return { ok: false, message: `${file.name} is larger than 2 MB.` };
      text = await file.text();
      if (/<!doctype html/i.test(text) || /<html[\s>]/i.test(text)) {
        return {
          ok: false,
          message: "That file is the Swagger page, not the API spec. The download button on that page is hidden. Paste the page link instead.",
        };
      }
    } else if (url) {
      const read = await readSpecFromUrl(url);
      text = read.text;
      baseUrl = read.baseUrl;
    } else {
      return { ok: false, message: "Paste the Swagger link or choose a Postman or OpenAPI file." };
    }
    const collection = parseApiCollection(text);
    if (!collection.requests.length) return { ok: false, message: "That file has no API requests." };
    baseUrl = baseUrl || collection.baseUrl;
    await db.project.update({ where: { id: mod.projectId }, data: { apiCollection: text }, select: { id: true } });
    const requests = catalogOf(collection.requests);
    const picked = pickedKeys(mod.apiSpec, requests);
    const spec = selectionSpec(collection.requests, picked);
    const nextBase = !mod.apiBaseUrl && baseUrl ? baseUrl : mod.apiBaseUrl;
    await db.module.update({
      where: { id: mod.id },
      data: { apiSpec: spec, ...(nextBase && !mod.apiBaseUrl ? { apiBaseUrl: nextBase } : {}) },
    });
    revalidatePath(`/modules/${moduleId}`);
    const baseNote = nextBase ? "" : " Add the base URL. This spec does not include one.";
    return {
      ok: true,
      spec,
      requests,
      picked,
      baseUrl: nextBase,
      message: `Read ${requests.length} APIs. Choose the modules to preview.${baseNote}`,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not read the spec.";
    const reason = message.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("{") && !line.startsWith("→")).at(-1);
    return { ok: false, message: reason && reason.length < 280 ? reason : "Could not read the spec. Paste the Swagger page link or choose the OpenAPI file." };
  }
}

/** Saves the sections and individual APIs chosen for this module. */
export async function applyApiSelection(moduleId: string, keys: string[]): Promise<ApiCollectionState> {
  const denied = await notQa();
  if (denied) return { ok: false, message: denied.message };
  const mod = await db.module.findUnique({
    where: { id: moduleId },
    select: { id: true, projectId: true, apiBaseUrl: true, project: { select: { apiCollection: true } } },
  });
  if (!mod) return { ok: false, message: "That module no longer exists." };
  if (!mod.project.apiCollection.trim()) return { ok: false, message: "Choose a collection or paste a Swagger link first." };
  try {
    const collection = parseApiCollection(mod.project.apiCollection);
    const requests = catalogOf(collection.requests);
    const known = new Set(requests.map((request) => request.key));
    const picked = [...new Set(keys.map((key) => key.trim()).filter((key) => known.has(key)))];
    const spec = selectionSpec(collection.requests, picked);
    const nextBase = mod.apiBaseUrl || collection.baseUrl;
    await db.module.update({
      where: { id: mod.id },
      data: { apiSpec: spec, ...(nextBase && !mod.apiBaseUrl ? { apiBaseUrl: nextBase } : {}) },
    });
    revalidatePath(`/modules/${moduleId}`);
    const count = picked.length;
    return {
      ok: true,
      spec,
      requests,
      picked,
      baseUrl: nextBase,
      message: count
        ? `${count} ${count === 1 ? "API" : "APIs"} selected for this module.`
        : "Nothing selected for this module yet.",
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not save that selection.";
    return { ok: false, message: message.length < 280 ? message : "Could not save that selection." };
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
  await enqueue(QUEUES.runApiAgent, { runId: run.id, moduleId, security: fd.get("securityChecks") === "on" });
  redirect(`/modules/${moduleId}?tab=run`);
}

function loadSettingsFrom(fd: FormData) {
  return normaliseLoadSettings({
    preset: str(fd, "loadPreset"),
    users: str(fd, "loadUsers"),
    minutes: str(fd, "loadMinutes"),
    p95Ms: str(fd, "loadP95Ms"),
    errorPct: str(fd, "loadErrorPct"),
    thinkMs: str(fd, "loadThinkMs"),
    includeWrites: fd.get("loadIncludeWrites") === "on",
    writeEndpoints: fd.getAll("loadWriteEndpoints").map(String),
    cleanup: fd.get("loadCleanup") === "on",
    engine: str(fd, "loadEngine"),
    testUsers: String(fd.get("loadTestUsers") ?? "").trim(),
    flow: String(fd.get("loadFlow") ?? "").trim(),
    approvedBy: str(fd, "loadApprovedBy"),
    window: str(fd, "loadWindow"),
  });
}

/** Starts an API load test with the module's saved load settings; the Run card may pick another preset. */
export async function startApiLoadRun(fd: FormData) {
  await requireUser("QA");
  const moduleId = str(fd, "moduleId");
  if (!(await queueLoadRun(moduleId, str(fd, "preset")))) return;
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

/**
 * Accessibility scan of this module's screens, on Android (uploaded APK) or iOS (uploaded simulator build).
 * Started by hand from the Issues tab; the clicked button sends platform=Android|iOS.
 */
export async function startAccessibilityRun(fd: FormData) {
  await requireUser("QA");
  const moduleId = str(fd, "moduleId");
  const ios = str(fd, "platform") === "iOS";
  const mod = await db.module.findUnique({ where: { id: moduleId }, select: { apkPackage: true, iosBundleId: true } });
  if (ios ? !mod?.iosBundleId : !mod?.apkPackage) {
    throw new Error(ios ? "Upload an iOS simulator build in Setup before running the iOS accessibility scan." : "Upload an APK in Setup before running the accessibility scan.");
  }
  // Each scan shares its device with that platform's agent: never start a second run on top.
  const agent = ios ? "iOS accessibility" : "Accessibility";
  const sharing = ios ? ["iOS accessibility", "iOS", "iOS design"] : ["Accessibility", "Mobile", "Design"];
  const active = await db.run.count({ where: { moduleId, agent: { in: sharing }, status: { in: ["QUEUED", "RUNNING", "PAUSED"] } } });
  if (!active) {
    // Optional: only these screens (comma or new line separated). Empty = the module's screens.
    const screens = [...new Set(str(fd, "screens").split(/[,\n]/).map((s) => s.trim()).filter(Boolean))].slice(0, 10);
    const run = await db.run.create({ data: { moduleId, agent } });
    try {
      await enqueue(ios ? QUEUES.runIosAccessibility : QUEUES.runAccessibility, { runId: run.id, moduleId, screens }, { expireInSeconds: 2 * 60 * 60, retryLimit: 0 });
    } catch (err) {
      await db.run.update({ where: { id: run.id }, data: { status: "FAILED", error: `Could not queue the scan: ${(err as Error).message}`, finishedAt: new Date() } });
      throw err;
    }
  }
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
  const last = await db.run.findFirst({
    where: { moduleId, agent: source, status: "DONE" },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  if (!last) redirect(`/modules/${moduleId}?tab=run`);
  await db.run.update({ where: { id: last.id }, data: { status: "RUNNING", finishedAt: null, error: null } });
  await enqueue(QUEUES.runDesignCompare, { runId: last.id, moduleId, source, attach: true });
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
  const last = await db.run.findFirst({
    where: { moduleId, agent: "Web", status: "DONE" },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  if (last) {
    await db.run.update({ where: { id: last.id }, data: { status: "RUNNING", finishedAt: null, error: null } });
    await enqueue(QUEUES.runWebDesign, { runId: last.id, moduleId });
  } else {
    // Stub / no web run yet — keep a dedicated design run that builds throwaway pages.
    const run = await db.run.create({ data: { moduleId, agent: "Web design" } });
    await enqueue(QUEUES.runWebDesign, { runId: run.id, moduleId });
  }
  redirect(`/modules/${moduleId}?tab=run`);
}

/** Pause a live run — worker waits between steps until Resume or Stop. */
export async function pauseRun(fd: FormData) {
  await requireUser("QA");
  const runId = str(fd, "runId");
  const moduleId = str(fd, "moduleId");
  if (!runId) return;
  const run = await db.run.findUnique({ where: { id: runId }, select: { status: true, log: true } });
  if (!run) return;
  if (run.status === "RUNNING" || run.status === "QUEUED") {
    const stamp = new Date().toTimeString().slice(0, 8);
    await db.run.update({
      where: { id: runId },
      data: {
        status: "PAUSED",
        log: `${(run.log || "").trimEnd()}\n${stamp}  Paused by you\n`,
      },
    });
  }
  revalidatePath(`/modules/${moduleId}`, "page");
  revalidatePath(`/runs/${runId}`, "page");
}

/** Resume a paused run. */
export async function resumeRun(fd: FormData) {
  await requireUser("QA");
  const runId = str(fd, "runId");
  const moduleId = str(fd, "moduleId");
  if (!runId) return;
  const run = await db.run.findUnique({ where: { id: runId }, select: { status: true, log: true, startedAt: true } });
  if (run?.status === "PAUSED") {
    const stamp = new Date().toTimeString().slice(0, 8);
    await db.run.update({
      where: { id: runId },
      data: {
        status: run.startedAt ? "RUNNING" : "QUEUED",
        log: `${(run.log || "").trimEnd()}\n${stamp}  Resumed\n`,
      },
    });
  }
  revalidatePath(`/modules/${moduleId}`, "page");
  revalidatePath(`/runs/${runId}`, "page");
}

/** Stop / cancel a queued, running, or paused run. */
export async function stopRun(fd: FormData) {
  await requireUser("QA");
  const runId = str(fd, "runId");
  const moduleId = str(fd, "moduleId");
  if (!runId) return;
  const run = await db.run.findUnique({ where: { id: runId }, select: { status: true, log: true } });
  if (!run) return;
  if (run.status === "RUNNING" || run.status === "QUEUED" || run.status === "PAUSED") {
    const stamp = new Date().toTimeString().slice(0, 8);
    await db.run.update({
      where: { id: runId },
      data: {
        status: "CANCELLED",
        error: "Stopped by you",
        finishedAt: new Date(),
        log: `${(run.log || "").trimEnd()}\n${stamp}  Stopped by you\n`,
      },
    });
  }
  revalidatePath(`/modules/${moduleId}`, "page");
  revalidatePath(`/runs/${runId}`, "page");
}

export type UploadedStory = {
  id: string;
  name: string;
  storyKey: string;
  story: string;
  acceptanceCriteria: string;
  testData: string;
  /** Spreadsheet / Word file this row came from — used to remove one upload without clearing the rest. */
  sourceFile?: string;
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
        storyBundle: serializeStoryBundle([{ storyKey: story.key, story: story.story, acceptanceCriteria: story.acceptanceCriteria }]),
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
    const sourceFiles: string[] = [];
    for (const file of files) {
      if (file.size > SHEET_BYTES) return { ok: false, message: `${file.name} is larger than 5 MB.` };
      const fromFile = await storiesFromFile(Buffer.from(await file.arrayBuffer()), file.name);
      for (const story of fromFile) {
        stories.push(story);
        sourceFiles.push(file.name);
      }
    }
    // Only overwrite this module when the batch is for it (empty module, matching key, or matching name).
    // Extra uploads (e.g. another Jira export) stay as siblings so earlier stories are not wiped.
    const bindHere = shouldBindToModule(stories, mod);
    const primaryAt = bindHere ? pickPrimary(stories, mod.storyKey, mod.name) : -1;
    const primary = primaryAt >= 0 ? stories[primaryAt] : null;
    const testData = primary ? primary.testData || mod.testData : mod.testData;
    if (primary) {
      await db.module.update({
        where: { id: mod.id },
        data: {
          storyKey: primary.storyKey || null,
          story: primary.story,
          acceptanceCriteria: primary.acceptanceCriteria,
          testData,
        },
      });
    }
    const siblings = await db.module.findMany({
      where: { projectId: mod.projectId },
      select: { id: true, name: true, storyKey: true, testData: true },
    });
    const used = new Set<string>(primary ? [mod.id] : []);
    const listed: UploadedStory[] = [];
    if (primary && primaryAt >= 0) {
      listed[primaryAt] = {
        id: mod.id,
        name: mod.name,
        storyKey: primary.storyKey,
        story: primary.story,
        acceptanceCriteria: primary.acceptanceCriteria,
        testData,
        sourceFile: sourceFiles[primaryAt],
      };
    }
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
          sourceFile: sourceFiles[i],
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
        sourceFile: sourceFiles[i],
      };
    }
    // Add to the stories already uploaded on this module (a later upload must not drop an earlier one).
    const sameStory = (a: BundledStory, b: BundledStory) =>
      (!!a.storyKey && a.storyKey.toLowerCase() === (b.storyKey ?? "").toLowerCase()) ||
      `${a.story}\n${a.acceptanceCriteria}`.trim() === `${b.story}\n${b.acceptanceCriteria}`.trim();
    const fresh: BundledStory[] = listed.filter(Boolean).map((story) => ({
      name: story.name,
      storyKey: story.storyKey,
      story: story.story,
      acceptanceCriteria: story.acceptanceCriteria,
    }));
    const bundled = [...parseStoryBundle(mod.storyBundle).filter((old) => !fresh.some((item) => sameStory(old, item))), ...fresh];
    if (bundled.length) {
      await db.module.update({
        where: { id: mod.id },
        data: { storyBundle: serializeStoryBundle(bundled) },
      });
    }
    revalidatePath(`/modules/${moduleId}`);
    revalidatePath("/", "layout");
    const read = stories.length > 1 ? `Read ${stories.length} stories.` : primary?.storyKey ? `Read ${primary.storyKey}.` : "Read the story from your file.";
    return {
      ok: true,
      storyKey: primary ? primary.storyKey : mod.storyKey || "",
      story: primary ? primary.story : mod.story,
      acceptanceCriteria: primary ? primary.acceptanceCriteria : mod.acceptanceCriteria,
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

/** True when this upload should fill/replace the open module, not only add sibling stories. */
function shouldBindToModule(
  stories: ImportedStory[],
  mod: { storyKey: string | null; name: string; story: string },
) {
  if (!mod.story.trim() && !mod.storyKey) return true;
  if (mod.storyKey && stories.some((story) => story.storyKey.toLowerCase() === mod.storyKey!.toLowerCase())) return true;
  if (stories.some((story) => story.name.toLowerCase() === mod.name.toLowerCase())) return true;
  return false;
}

/**
 * After an upload file is removed: the run reads exactly the stories still listed on the page.
 * `clearOwn` also empties this module's own story text (its file was the one removed). Test data stays.
 */
export async function keepModuleStories(
  moduleId: string,
  kept: BundledStory[],
  clearOwn: boolean,
): Promise<{ ok: boolean; message: string }> {
  const denied = await notQa();
  if (denied) return { ok: false, message: denied.message };
  const mod = await db.module.findUnique({ where: { id: moduleId }, select: { id: true } });
  if (!mod) return { ok: false, message: "That module no longer exists." };
  const bundle = kept.filter((story) => story.story.trim() || story.acceptanceCriteria.trim());
  await db.module.update({
    where: { id: moduleId },
    data: {
      ...(clearOwn ? { storyKey: null, story: "", acceptanceCriteria: "" } : {}),
      storyBundle: bundle.length ? serializeStoryBundle(bundle) : "",
    },
  });
  revalidatePath(`/modules/${moduleId}`);
  return { ok: true, message: bundle.length ? `${bundle.length} story file(s) left on this module.` : "Cleared the story from this module." };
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
