/**
 * Web agent: opens the web app in Chromium (Playwright), crawls same-site pages, and reports what a
 * manual QA would catch on a first pass:
 *  - JS errors, uncaught exceptions, failed API calls (4xx/5xx), broken links and images
 *  - slow pages, layout overflow on a phone-sized viewport, basic accessibility gaps
 *  - functional tests on forms: empty submit, invalid email, wrong password, password masking,
 *    valid login with the test account (then the pages behind the login are crawled too)
 * Each page's screenshot and text styles (from the DOM) are saved for the Figma compare.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";
import type { Prisma, Severity } from "@prisma/client";
import { db } from "../src/lib/db";
import { runDir, runFileUrl } from "../src/lib/storage";
import { aiMode } from "../src/lib/ai";
import { actionableStorySteps, buildStoryPlan, screenLabelsToCheck, combineStoryCorpus, describeStep, extractStoryActions, keywordHits, parsePath, storyClaimOutcome, storyKeywords, storySlotPattern, type PathStep } from "../src/lib/flow";
import { honourRunControl, isRunStoppedError, RunStoppedError } from "./run-control";

const MAX_PAGES = Number(process.env.WEB_MAX_PAGES) || 15;
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };
const SLOW_MS = 3000;
const MAX_SHOT_HEIGHT = 8000;
// Never follow or press these: they can change real data or end the session.
const DANGEROUS =
  /log ?out|sign ?out|delete|remove|deactivate|pay|purchase|buy now|checkout|place order|confirm order|unsubscribe|register|sign ?up|create account/i;
const SUBMIT = /^(log ?in|sign ?in|send( code| link)?|submit|continue|next|reset( password)?|verify|get otp|send otp|search|go)$/i;
const WRONG_PASSWORD = "WrongPass9x!";
const BAD_EMAIL = "qa.test";

export type DomText = {
  t: string;
  b: [number, number, number, number]; // page px: x1, y1, x2, y2
  size: number;
  weight: number;
  color: string | null;
  font: string;
  lineHeight: number;
  edit?: boolean;
  container: { b: [number, number, number, number]; fill: string | null; stroke: string | null; radius: number } | null;
};
export type DomSnapshot = {
  url: string;
  title: string;
  heading: string;
  width: number;
  height: number;
  texts: DomText[];
  links: { href: string; text: string }[];
  brokenImages: string[];
  noAlt: string[];
  unlabelled: string[];
  unnamedButtons: string[];
  overflow: number; // px wider than the viewport
  lang: string;
};
export type WebStep = { n: number; file: string; dom: string; action: string; screen: string; url: string; width: number; loadMs: number | null; loggedIn: boolean; status: number };
export type WebResult = { id: string; screen: string; title: string; status: "PASS" | "FAIL" | "SKIP"; expected: string; actual: string; file?: string };
type Found = {
  title: string;
  severity: Severity;
  category: string;
  expected: string;
  actual: string;
  confidence: number;
  reasoning: string;
  file?: string;
  url: string;
  log?: string;
  path: string[];
};

// Runs inside the page. Plain JS string so the TypeScript build cannot inject helpers the browser lacks.
export const SNAPSHOT_JS = `(() => {
  const W = innerWidth;
  const rgb = (c) => {
    const m = (c || "").match(/rgba?\\(([^)]+)\\)/);
    if (!m) return null;
    const p = m[1].split(/[ ,\\/]+/).filter(Boolean).map(Number);
    if (p.length > 3 && p[3] < 0.05) return null;
    return "#" + p.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
  };
  const box = (r) => [Math.round(r.left + scrollX), Math.round(r.top + scrollY), Math.round(r.right + scrollX), Math.round(r.bottom + scrollY)];
  const shown = (el) => {
    const s = getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden" || Number(s.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  };
  const container = (el) => {
    for (let a = el; a && a !== document.body && a !== document.documentElement; a = a.parentElement) {
      const s = getComputedStyle(a);
      const fill = rgb(s.backgroundColor);
      const bw = parseFloat(s.borderTopWidth) || 0;
      const stroke = bw && s.borderTopStyle !== "none" ? rgb(s.borderTopColor) : null;
      const r = a.getBoundingClientRect();
      if ((fill || stroke) && r.width < W * 0.9 && r.height < 600) return { b: box(r), fill, stroke, radius: parseFloat(s.borderTopLeftRadius) || 0 };
    }
    return null;
  };
  const style = (el) => {
    const s = getComputedStyle(el);
    const size = parseFloat(s.fontSize) || 0;
    return {
      size,
      weight: Number(s.fontWeight) || 400,
      color: rgb(s.color),
      font: (s.fontFamily.split(",")[0] || "").replace(/["']/g, "").trim(),
      lineHeight: s.lineHeight === "normal" ? Math.round(size * 1.2) : parseFloat(s.lineHeight) || size * 1.2,
    };
  };

  const texts = [];
  const INLINE = /^(inline|inline-block|contents)$/;
  for (const el of document.body.querySelectorAll("*")) {
    if (/^(SCRIPT|STYLE|NOSCRIPT|SVG|TEMPLATE|OPTION)$/i.test(el.tagName)) continue;
    const own = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
    if (!own || !shown(el)) continue;
    // Inline pieces (<b>, <a> inside a sentence) are covered by the block that holds them.
    const parent = el.parentElement;
    if (parent && INLINE.test(getComputedStyle(el).display) && [...parent.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
    const t = el.innerText.replace(/\\s+/g, " ").trim();
    if (!t || t.length > 300) continue;
    const range = document.createRange();
    range.selectNodeContents(el);
    const r = range.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    texts.push({ t, b: box(r), ...style(el), container: container(el) });
  }
  for (const el of document.querySelectorAll("input, textarea, select")) {
    if (el.type === "hidden" || !shown(el)) continue;
    const t = (el.placeholder || el.getAttribute("aria-label") || el.value || el.name || "").trim();
    texts.push({ t, b: box(el.getBoundingClientRect()), ...style(el), edit: true, container: container(el) });
  }

  const labelled = (el) =>
    el.getAttribute("aria-label") || el.getAttribute("aria-labelledby") || el.closest("label") || el.title ||
    (el.id && document.querySelector('label[for="' + CSS.escape(el.id) + '"]'));
  const name = (el) => (el.getAttribute("name") || el.id || el.placeholder || el.type || el.tagName).toString().slice(0, 60);

  return {
    url: location.href,
    title: document.title,
    heading: (document.querySelector("h1")?.innerText || "").trim().slice(0, 80),
    width: W,
    height: document.documentElement.scrollHeight,
    texts,
    links: [...document.querySelectorAll("a[href]")].filter(shown).map((a) => ({ href: a.href, text: (a.innerText || a.getAttribute("aria-label") || "").trim().slice(0, 80) })),
    brokenImages: [...document.images].filter((i) => i.complete && i.naturalWidth === 0 && i.currentSrc).map((i) => i.currentSrc),
    noAlt: [...document.images].filter((i) => shown(i) && !i.hasAttribute("alt") && i.getAttribute("role") !== "presentation").map((i) => i.currentSrc.startsWith("data:") ? "inline image" : i.currentSrc.split("/").pop().slice(0, 80)),
    unlabelled: [...document.querySelectorAll("input, textarea, select")].filter((e) => e.type !== "hidden" && e.type !== "submit" && e.type !== "button" && shown(e) && !labelled(e)).map(name),
    unnamedButtons: [...document.querySelectorAll("button, [role=button], input[type=submit]")].filter((b) => shown(b) && !(b.innerText || b.value || "").trim() && !b.getAttribute("aria-label") && !b.title && !b.querySelector("img[alt]:not([alt=''])")).map((b) => b.outerHTML.slice(0, 80)),
    overflow: Math.max(0, document.documentElement.scrollWidth - innerWidth),
    lang: document.documentElement.lang,
  };
})()`;

// Marks the visible form controls of the page and describes them, so the tests can fill them by index.
const FIELDS_JS = `(() => {
  const shown = (el) => { const s = getComputedStyle(el); const r = el.getBoundingClientRect(); return s.display !== "none" && s.visibility !== "hidden" && r.width > 1 && r.height > 1; };
  const labelOf = (el) => {
    const l = (el.id && document.querySelector('label[for="' + CSS.escape(el.id) + '"]')) || el.closest("label");
    return [l?.innerText, el.getAttribute("aria-label"), el.placeholder, el.name, el.id, el.autocomplete].filter(Boolean).join(" ").toLowerCase();
  };
  const fields = [...document.querySelectorAll("input, textarea")].filter((e) => !/^(hidden|submit|button|checkbox|radio|file|image|reset)$/.test(e.type) && shown(e) && !e.disabled && !e.readOnly);
  fields.forEach((e, i) => e.setAttribute("data-qa-field", String(i)));
  const buttons = [...document.querySelectorAll("button, input[type=submit], [role=button]")].filter((b) => shown(b) && !b.disabled);
  buttons.forEach((b, i) => b.setAttribute("data-qa-button", String(i)));
  const form = fields[0]?.form;
  return {
    fields: fields.map((e, i) => ({ i, type: e.type, label: labelOf(e), required: e.required, inForm: !!e.form && e.form === form })),
    buttons: buttons.map((b, i) => ({ i, text: (b.innerText || b.value || b.getAttribute("aria-label") || "").trim(), submit: (b.type === "submit" || (b.tagName === "BUTTON" && !b.getAttribute("type"))) && !!b.form && b.form === form })),
    method: (form?.method || "").toLowerCase(),
  };
})()`;

const STATE_JS = `(() => {
  const ctrls = [...document.querySelectorAll("input, textarea, select")];
  const bad = ctrls.find((e) => (e.willValidate && !e.checkValidity()) || e.getAttribute("aria-invalid") === "true");
  return {
    text: document.body.innerText,
    invalid: !!bad,
    message: bad ? (bad.validationMessage || "marked invalid") : "",
    password: !!document.querySelector("input[type=password]"),
  };
})()`;

type Fields = { fields: { i: number; type: string; label: string; required: boolean; inForm: boolean }[]; buttons: { i: number; text: string; submit: boolean }[]; method: string };

export async function runWebAgent(
  runId: string,
  moduleId: string,
  nextIssueCode: () => Promise<(n: number) => string>,
  opts: { useTestAccount: boolean } = { useTestAccount: true },
) {
  const log: string[] = [];
  const steps: WebStep[] = [];
  const results: WebResult[] = [];
  const note = async (line: string, data: Prisma.RunUpdateInput = {}) => {
    log.push(`${new Date().toISOString().slice(11, 19)}  ${line}`);
    const cur = await db.run.findUnique({ where: { id: runId }, select: { status: true } });
    if (!cur || cur.status === "CANCELLED") throw new RunStoppedError();
    const { status: nextStatus, ...rest } = data;
    const status = cur.status === "PAUSED" ? "PAUSED" : nextStatus === undefined ? undefined : nextStatus;
    await db.run.update({
      where: { id: runId },
      data: { ...rest, ...(status !== undefined ? { status } : {}), log: log.join("\n"), steps, results },
    });
  };

  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  try {
    await honourRunControl(runId);
    await note(`Started (AI mode: ${aiMode()}, ${opts.useTestAccount ? "logging in with the test account" : "without logging in"})`, {
      status: "RUNNING",
      startedAt: new Date(),
      total: MAX_PAGES,
    });
    const mod = await db.module.findUniqueOrThrow({ where: { id: moduleId } });
    if (!mod.webUrl) throw new Error("Add the web app URL in Setup before running the web agent.");
    const start = new URL(mod.webUrl);
    const origin = start.origin;
    const dir = runDir(runId);
    await mkdir(dir, { recursive: true });

    browser = await chromium.launch();
    const browserName = `Chromium ${browser.version()} · ${DESKTOP.width}×${DESKTOP.height}`;
    await note(`Browser: ${browserName}`);
    const ctx = await browser.newContext({ viewport: DESKTOP, ignoreHTTPSErrors: true });
    const page = await ctx.newPage();

    // ----- what the browser reports while we work -----
    let phase: "crawl" | "test" = "crawl";
    const jsErrors = new Map<string, { pages: Set<string>; stack: string; uncaught: boolean; thirdParty: boolean }>();
    const httpErrors = new Map<string, { status: number; method: string; pages: Set<string>; body: string; kind: string }>();
    const where = () => page.url();
    page.on("console", (m) => {
      if (m.type() !== "error") return;
      const src = m.location()?.url ?? "";
      const text = m.text().slice(0, 500);
      // The browser logs every failed request as a console error too; those are reported from the response.
      if (/^Failed to load resource/.test(text)) return;
      const e = jsErrors.get(text) ?? { pages: new Set(), stack: src, uncaught: false, thirdParty: !!src && !src.startsWith(origin) };
      e.pages.add(where());
      jsErrors.set(text, e);
    });
    page.on("pageerror", (err) => {
      const text = `${err.name}: ${err.message}`.slice(0, 500);
      const e = jsErrors.get(text) ?? { pages: new Set(), stack: (err.stack ?? "").slice(0, 1500), uncaught: true, thirdParty: false };
      e.pages.add(where());
      jsErrors.set(text, e);
    });
    page.on("response", async (res) => {
      const status = res.status();
      if (status < 400) return;
      const req = res.request();
      // During form tests a 400/401/422 is the expected answer to bad input; only server errors count.
      if (phase === "test" && status < 500) return;
      // Page status and broken images are reported from the page itself.
      if (["document", "image"].includes(req.resourceType())) return;
      const url = req.url().split("#")[0];
      const key = `${req.method()} ${url}`;
      const e = httpErrors.get(key) ?? { status, method: req.method(), pages: new Set(), body: "", kind: req.resourceType() };
      e.pages.add(where());
      if (!e.body) e.body = await res.text().then((t) => t.slice(0, 1500)).catch(() => "");
      httpErrors.set(key, e);
    });

    const found: Found[] = [];
    const visited = new Set<string>();
    const queued: { url: string; via: string[] }[] = [{ url: start.href, via: [`Open ${start.href}`] }];
    const allLinks = new Map<string, { text: string; from: string }>();
    type FormPage = { url: string; screen: string; via: string[]; loggedIn: boolean; viaPath: boolean };
    const formPages: FormPage[] = [];
    const corpus = combineStoryCorpus(mod);
    const storyText = corpus.story || mod.story;
    const criteriaText = corpus.acceptanceCriteria || mod.acceptanceCriteria;
    const seenText: string[] = [];
    const keywords = storyKeywords(storyText, criteriaText);
    if (corpus.titles.length > 1) await note(`Stories in this run: ${corpus.titles.join(", ")}`);
    if (keywords.length) await note(`Story keywords (links with these words are opened first): ${keywords.join(", ")}`);
    const { steps: pathSteps, errors: pathErrors } = parsePath(mod.targetPath);
    const storyPlan = pathSteps.length ? null : buildStoryPlan(storyText, criteriaText);
    const storyJourneys = storyPlan?.journeys ?? [];
    const storyActions = pathSteps.length ? [] : actionableStorySteps(extractStoryActions(storyText, criteriaText)).filter((action) => !storyPlan?.expect.dialogText.some((line) => line.toLowerCase() === action.text.toLowerCase())).filter((action) => action.surface !== "app");
    const focusedStoryRun = !pathSteps.length && storyJourneys.length > 0;
    if (storyActions.length) await note(`Story steps to follow: ${storyActions.map((action) => action.kind === "tap" && action.expect ? `tap "${action.text}" → "${action.expect}"` : `${action.kind} "${action.text}"`).join("; ")}`);
    if (storyPlan) {
      await note(`No screen path. Stories imply journey checks: ${storyJourneys.join(", ") || "none"}`);
      if (storyPlan.checks.length) await note(`Story checks from the uploaded text: ${storyPlan.checks.join(", ")}`);
      for (const line of storyPlan.qualityNotes) {
        await note(`Story text needs a fix: ${line}`);
        found.push(issue(line.slice(0, 180), "MINOR", "Story", "Story text that can be tested as written", line, start.href, ["Read the uploaded stories"], 80));
      }
      for (const line of storyPlan.unexercised) await note(`Story condition not exercised: ${line}`);
    }
    for (const e of pathErrors) await note(`Path: ${e}`);
    let target: string | null = null;
    let atPathEnd = false; // the next crawled page is where QA's path ends
    const key = (u: string) => {
      const x = new URL(u);
      x.hash = "";
      return x.href.replace(/\/$/, "");
    };

    const crawl = async (loggedIn: boolean, budget: number) => {
      let done = 0;
      while (queued.length && done < budget) {
        const { url, via } = queued.shift()!;
        const k = key(url);
        if (visited.has(k)) continue;
        visited.add(k);
        done += 1;
        const t0 = Date.now();
        const res = await page.goto(url, { waitUntil: "load", timeout: 30_000 }).catch((err: Error) => {
          found.push(issue("Page did not load", "CRITICAL", "Functional", "The page loads", err.message.split("\n")[0], url, via, 90));
          return null;
        });
        if (!res) continue;
        await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
        const loadMs = await page
          .evaluate("(() => { const n = performance.getEntriesByType('navigation')[0]; return n ? Math.round(n.loadEventEnd || n.domContentLoadedEventEnd) : null; })()")
          .then((v) => (typeof v === "number" && v > 0 ? v : null))
          .catch(() => null);
        const elapsed = loadMs ?? Date.now() - t0;
        if (key(page.url()) !== k) visited.add(key(page.url())); // redirected

        const n = steps.length + 1;
        const tag = String(n).padStart(2, "0");
        const snap = (await page.evaluate(SNAPSHOT_JS)) as DomSnapshot;
        const screen = snap.heading || snap.title || new URL(page.url()).pathname;
        seenText.push(snap.heading, snap.title, ...snap.texts.map((text) => text.t));
        const file = `page-${tag}.png`;
        await page.screenshot({
          path: path.join(dir, file),
          fullPage: snap.height <= MAX_SHOT_HEIGHT,
          clip: snap.height > MAX_SHOT_HEIGHT ? { x: 0, y: 0, width: DESKTOP.width, height: MAX_SHOT_HEIGHT } : undefined,
        });
        const dom = `dom-${tag}.json`;
        await writeFile(path.join(dir, dom), JSON.stringify(snap));
        steps.push({ n, file, dom, action: `${loggedIn ? "🔒 " : ""}${new URL(page.url()).pathname}`, screen, url: page.url(), width: snap.width, loadMs, loggedIn, status: res.status() });
        await note(`Page ${n}: ${page.url()} · "${screen}" · HTTP ${res.status()} · ${elapsed} ms`, { completed: steps.length });

        // ----- checks on this page -----
        const here = [...via];
        if (res.status() >= 400) {
          found.push(issue(`${screen}: page returns HTTP ${res.status()}`, res.status() >= 500 ? "CRITICAL" : "MAJOR", "Functional", "HTTP 200", `HTTP ${res.status()} for ${page.url()}`, page.url(), here, 95, file));
        }
        if (res.status() >= 400) continue; // an error page: nothing else to check, no links to follow
        if (elapsed > SLOW_MS) {
          found.push(issue(`${screen}: page takes ${(elapsed / 1000).toFixed(1)} s to load`, elapsed > 2 * SLOW_MS ? "MAJOR" : "MINOR", "Performance", `Loads in under ${SLOW_MS / 1000} s`, `${elapsed} ms until the load event (local run, no throttling)`, page.url(), here, 70, file));
        }
        if (snap.brokenImages.length) {
          found.push(issue(`${screen}: ${snap.brokenImages.length} image(s) do not load`, "MINOR", "UI", "All images load", snap.brokenImages.slice(0, 10).join("\n"), page.url(), here, 90, file));
        }
        if (snap.overflow > 2) {
          found.push(issue(`${screen}: page scrolls sideways at ${DESKTOP.width}px`, "MINOR", "UI", "No horizontal scroll", `Content is ${snap.overflow}px wider than the window`, page.url(), here, 85, file));
        }
        const a11y = [
          ...(snap.noAlt.length ? [`Images without alt text: ${snap.noAlt.slice(0, 8).join(", ")}`] : []),
          ...(snap.unlabelled.length ? [`Form fields without a label: ${snap.unlabelled.slice(0, 8).join(", ")}`] : []),
          ...(snap.unnamedButtons.length ? [`Buttons without a name: ${snap.unnamedButtons.length}`] : []),
          ...(!snap.title ? ["Page has no <title>"] : []),
          ...(!snap.lang ? ["<html> has no lang attribute"] : []),
        ];
        if (a11y.length) {
          found.push(issue(`${screen}: accessibility gaps (${a11y.length})`, "MINOR", "Accessibility", "Images have alt text, fields and buttons have names, page has a title and language", a11y.join("\n"), page.url(), here, 85, file));
        }
        if (!target && (atPathEnd || (keywords.length && keywordHits(snap.texts.map((t) => t.t).join(" "), keywords) >= Math.min(2, keywords.length)))) {
          target = page.url();
          await note(`Target page: "${screen}" (found from ${atPathEnd ? "the path" : "the story"})`);
        }
        const fromPath = atPathEnd;
        atPathEnd = false;
        if (snap.texts.some((t) => t.edit)) formPages.push({ url: page.url(), screen, via: here, loggedIn, viaPath: fromPath });

        for (const l of snap.links) {
          let u: URL;
          try {
            u = new URL(l.href);
          } catch {
            continue;
          }
          if (!/^https?:$/.test(u.protocol) || u.origin !== origin) continue;
          if (DANGEROUS.test(l.text) || DANGEROUS.test(u.pathname)) continue;
          if (!allLinks.has(key(u.href))) allLinks.set(key(u.href), { text: l.text, from: page.url() });
          if (!visited.has(key(u.href)) && !queued.some((q) => key(q.url) === key(u.href))) {
            const next = { url: u.href, via: [...here, `Click "${l.text || u.pathname}"`] };
            // Links that mention the story go first, so the module's pages are reached within the page budget.
            if (keywordHits(`${l.text} ${u.pathname.replace(/[-_/]/g, " ")}`, keywords)) queued.unshift(next);
            else queued.push(next);
          }
        }
      }
    };

    // ----- 1. crawl the public pages -----
    await crawl(false, MAX_PAGES);

    // ----- 2. links that were not crawled: check they answer -----
    const unchecked = [...allLinks.entries()].filter(([u]) => !visited.has(u)).slice(0, 40);
    for (const [u, l] of unchecked) {
      const r = await ctx.request.get(u, { timeout: 15_000, maxRedirects: 5 }).catch(() => null);
      if (!r || r.status() >= 400) {
        found.push(issue(`Broken link "${l.text || new URL(u).pathname}"`, "MAJOR", "Functional", "Link opens a page", r ? `HTTP ${r.status()} for ${u}` : `No response from ${u}`, l.from, [`Open ${l.from}`, `Click "${l.text}"`], 90));
      }
    }

    // ----- 3. phone-sized viewport: content wider than the screen -----
    const phone = await browser.newContext({ viewport: PHONE, isMobile: true, hasTouch: true, ignoreHTTPSErrors: true });
    const pp = await phone.newPage();
    for (const s of steps.filter((x) => !x.loggedIn && x.status < 400)) {
      if (!(await pp.goto(s.url, { waitUntil: "load", timeout: 30_000 }).catch(() => null))) continue;
      await pp.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {});
      // Mobile Chrome zooms out to fit wide content, so compare with the phone's real width, not innerWidth.
      const over = (await pp.evaluate(`Math.max(0, document.documentElement.scrollWidth - ${PHONE.width})`)) as number;
      if (over > 2) {
        const file = `phone-${String(s.n).padStart(2, "0")}.png`;
        await pp.screenshot({ path: path.join(dir, file) });
        found.push(issue(`${s.screen}: layout breaks on a phone (${PHONE.width}px wide)`, "MAJOR", "UI", "Page fits the screen; no sideways scroll", `Content is ${over}px wider than the screen`, s.url, [`Open ${s.url} on a ${PHONE.width}px wide phone`], 85, file));
      }
    }
    await phone.close();
    await note(`Checked ${steps.length} pages on a ${PHONE.width}px phone viewport`);

    // ----- 4. functional tests on the forms found -----
    phase = "test";
    const fromData = (re: RegExp) => mod.testData.match(re)?.[1];
    const account = opts.useTestAccount ? { email: fromData(/([\w.+-]+@[\w-]+\.[\w.]+)/), password: fromData(/password\s*[:=]\s*(\S+)/i) } : {};
    let loginLanding: string | null = null;
    let login: (() => Promise<void>) | null = null;
    let loginForm: { url: string; email: number; password: number; button: string } | null = null;
    /** Logs in with the test account through the login form found earlier. */
    const signIn = async () => {
      if (!loginForm || !account.email || !account.password) return false;
      await page.goto(loginForm.url, { waitUntil: "load", timeout: 30_000 });
      await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {});
      const fl = (await page.evaluate(FIELDS_JS)) as Fields;
      await page.locator(`[data-qa-field="${loginForm.email}"]`).fill(account.email, { timeout: 5000 }).catch(() => {});
      await page.locator(`[data-qa-field="${loginForm.password}"]`).fill(account.password, { timeout: 5000 }).catch(() => {});
      const btn = fl.buttons.find((b) => b.text === loginForm!.button) ?? fl.buttons.find((b) => b.submit);
      await page.locator(`[data-qa-button="${btn?.i ?? 0}"]`).click({ timeout: 5000 }).catch(() => {});
      await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
      return !(await page.locator("input[type=password]").count());
    };
    /** Clicks Next / Get Started / Skip when the named control is not on the page yet. */
    const clickForward = async () => {
      for (const label of ["Get Started", "Next", "Skip", "Continue", "Close", "OK", "Got it"]) {
        const b = page.getByRole("button", { name: new RegExp(`^${label}$`, "i") }).or(page.getByRole("link", { name: new RegExp(`^${label}$`, "i") })).first();
        if (await b.waitFor({ state: "visible", timeout: 600 }).then(() => true, () => false)) {
          await b.click({ timeout: 5000 }).catch(() => {});
          await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {});
          return true;
        }
      }
      return false;
    };

    /** Follows QA's Screen path. Returns the failing step, if any. */
    const followPath = async (steps: PathStep[]): Promise<string | null> => {
      for (const [i, s] of steps.entries()) {
        const fail = (why: string) => `Path step ${i + 1} (${describeStep(s)}) failed: ${why}`;
        try {
          if (s.kind === "login") {
            if (!(await signIn())) return fail(loginForm ? "the test account could not log in" : "no login form was found on the site");
          } else if (s.kind === "open") {
            await page.goto(new URL(s.target, start).href, { waitUntil: "load", timeout: 30_000 });
          } else if (s.kind === "reach") {
            const name = new RegExp(s.text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
            let ok = false;
            for (let k = 0; k < 12 && !ok; k++) {
              const target = page.getByRole("link", { name }).or(page.getByRole("button", { name })).or(page.getByText(s.text, { exact: false })).first();
              if (await target.waitFor({ state: "visible", timeout: 1500 }).then(() => true, () => false)) {
                // Stay on the landing that shows the label — do not auto-drill into cards.
                const heading = page.getByRole("heading", { name }).first();
                if (await heading.waitFor({ state: "visible", timeout: 400 }).then(() => true, () => false)) {
                  ok = true;
                  break;
                }
                await target.click({ timeout: 8000 }).catch(() => {});
                ok = true;
                break;
              }
              if (!(await clickForward())) break;
            }
            if (!ok) return fail(`could not reach "${s.text}"`);
          } else if (s.kind === "enter") {
            // Explicit inside: reach the section label, then open the first content-sized control below it.
            const name = new RegExp(s.text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
            const section = page.getByRole("heading", { name }).or(page.getByText(s.text, { exact: false })).first();
            if (!(await section.waitFor({ state: "visible", timeout: 4000 }).then(() => true, () => false))) {
              for (let k = 0; k < 8; k++) {
                if (await section.waitFor({ state: "visible", timeout: 800 }).then(() => true, () => false)) break;
                if (!(await clickForward())) break;
              }
            }
            if (!(await section.waitFor({ state: "visible", timeout: 1500 }).then(() => true, () => false))) {
              return fail(`could not find section "${s.text}" to go into`);
            }
            await section.scrollIntoViewIfNeeded().catch(() => {});
            const box = await section.boundingBox();
            const want = s.text.toLowerCase();
            const handle = await page.evaluateHandle((args: { top: number; want: string }) => {
              const dangerous = /log\s*out|sign\s*out|delete|remove account|uninstall/i;
              const nodes = [...document.querySelectorAll("a, button, [role='link'], [role='button']")] as HTMLElement[];
              const scored = nodes
                .map((el) => {
                  const r = el.getBoundingClientRect();
                  const text = (el.innerText || el.getAttribute("aria-label") || "").trim();
                  return { el, r, text };
                })
                .filter(({ r, text }) => r.width >= 72 && r.height >= 40 && r.top >= args.top - 8 && text && !dangerous.test(text))
                .filter(({ text }) => text.toLowerCase() !== args.want)
                .sort((a, b) => a.r.top - b.r.top || b.r.width * b.r.height - a.r.width * a.r.height);
              return scored[0]?.el ?? null;
            }, { top: box?.y ?? 0, want });
            const el = handle.asElement();
            if (!el) return fail(`no content card under "${s.text}" to go into`);
            await el.click({ timeout: 8000 });
          } else if (s.kind === "flow") {
            return fail(`auth flow "${s.name}" is supported on mobile agents (Android/iOS) for now`);
          } else if (s.kind === "tap") {
            const name = new RegExp(s.text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
            const target = page
              .getByRole("link", { name })
              .or(page.getByRole("button", { name }))
              .or(page.getByText(s.text, { exact: true }))
              .first();
            // An optional step is skipped when the page does not show it.
            if (s.optional && !(await target.waitFor({ state: "visible", timeout: 2000 }).then(() => true, () => false))) continue;
            if (!(await target.waitFor({ state: "visible", timeout: 2000 }).then(() => true, () => false))) {
              for (let k = 0; k < 4 && !(await target.waitFor({ state: "visible", timeout: 800 }).then(() => true, () => false)); k++) {
                if (!(await clickForward())) break;
              }
            }
            await target.click({ timeout: 8000 });
          } else if (s.kind === "type") {
            await page.getByLabel(s.field).or(page.getByPlaceholder(s.field)).first().fill(s.value, { timeout: 8000 });
          } else if (s.kind === "back") {
            await page.goBack();
          } else if (s.kind === "wait") {
            await page.waitForTimeout(s.seconds * 1000);
          }
          await page.waitForLoadState("networkidle", { timeout: 6000 }).catch(() => {});
        } catch (err) {
          return fail((err as Error).message.split("\n")[0]);
        }
      }
      return null;
    };
    let shot = 0;
    const result = async (r: Omit<WebResult, "id" | "file">, finding?: Omit<Found, "file" | "url" | "path"> & { path: string[]; url: string }) => {
      shot += 1;
      const file = `fn-${String(shot).padStart(2, "0")}.png`;
      await page.screenshot({ path: path.join(dir, file) }).catch(() => {});
      results.push({ id: `FT-${String(results.length + 1).padStart(2, "0")}`, ...r, file });
      if (finding && r.status === "FAIL") found.push({ ...finding, file });
      await note(`${r.status}  ${r.screen} · ${r.title}${r.status !== "PASS" ? ` — ${r.actual}` : ""}`);
    };

    const seenForms = new Set<string>();
    const testForms = async (list: FormPage[]) => {
    for (const fp of list.sort((a, b) => Number(b.url === target) - Number(a.url === target))) {
      const open = async () => {
        await ctx.clearCookies();
        // Pages behind the login (or at the end of QA's path) are reached the same way every time.
        if (fp.viaPath) {
          const err = await followPath(pathSteps);
          if (err) throw new Error(err);
        } else {
          if (fp.loggedIn && !(await signIn())) throw new Error("could not log in again");
          await page.goto(fp.url, { waitUntil: "load", timeout: 30_000 });
        }
        await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {});
        return (await page.evaluate(FIELDS_JS)) as Fields;
      };
      const f = await open().catch(() => null);
      if (!f || !f.fields.length) continue;
      const sig = f.fields.map((x) => `${x.type}:${x.label}`).join("|");
      if (seenForms.has(sig)) continue; // same form on another page (e.g. a header search box)
      seenForms.add(sig);

      const kind = (x: Fields["fields"][number]) =>
        x.type === "password" || /pass(word)?|pwd/.test(x.label) ? "password" : x.type === "email" || /e-?mail|user ?name|login/.test(x.label) ? "email" : x.type === "search" || /search/.test(x.label) ? "search" : "other";
      const pwd = f.fields.filter((x) => kind(x) === "password");
      const email = f.fields.find((x) => kind(x) === "email");
      const submitBtn = f.buttons.find((b) => b.submit) ?? f.buttons.find((b) => SUBMIT.test(b.text));
      const name = submitBtn?.text || fp.screen;
      const isLogin = !fp.loggedIn && pwd.length === 1 && !!email && f.fields.length <= 3 && !DANGEROUS.test(name);
      const steps0 = [...fp.via];

      // Password masking needs no submit.
      for (const p of pwd) {
        if (p.type !== "password") {
          await result(
            { screen: fp.screen, title: "Password field hides what is typed", status: "FAIL", expected: "type=password", actual: `Field "${p.label}" is type=${p.type}; the password shows in plain text` },
            { ...issue(`${fp.screen}: password is shown in plain text`, "CRITICAL", "Security", "Password field masks the input", `Field "${p.label}" is type=${p.type}`, fp.url, steps0, 95) },
          );
        } else {
          await result({ screen: fp.screen, title: "Password field hides what is typed", status: "PASS", expected: "type=password", actual: "Masked" });
        }
      }
      if (f.fields.every((x) => kind(x) === "search")) continue;
      if (!submitBtn) {
        await result({ screen: fp.screen, title: "Form tests", status: "SKIP", expected: "", actual: "No submit button found" });
        continue;
      }
      if (DANGEROUS.test(submitBtn.text)) {
        await result({ screen: fp.screen, title: "Form tests", status: "SKIP", expected: "", actual: `"${submitBtn.text}" could create or change data, so it was not pressed` });
        continue;
      }

      const submit = async (fill: (fl: Fields) => Promise<void>) => {
        const fl = await open();
        await fill(fl);
        const before = (await page.evaluate(STATE_JS)) as { text: string };
        const url0 = page.url();
        const sent: string[] = [];
        const onReq = (r: { method(): string; url(): string; resourceType(): string }) => {
          if (["xhr", "fetch", "document"].includes(r.resourceType()) && r.method() !== "GET") sent.push(`${r.method()} ${r.url()}`);
          else if (r.resourceType() === "document" && key(r.url()) !== key(url0)) sent.push(`GET ${r.url()}`);
        };
        page.on("request", onReq);
        const btn = fl.buttons.find((b) => b.text === submitBtn.text && b.submit === submitBtn.submit) ?? fl.buttons[submitBtn.i];
        await page.locator(`[data-qa-button="${btn?.i ?? submitBtn.i}"]`).click({ timeout: 5000 }).catch(() => {});
        await page.waitForLoadState("networkidle", { timeout: 6000 }).catch(() => {});
        await page.waitForTimeout(800);
        page.off("request", onReq);
        const after = (await page.evaluate(STATE_JS).catch(() => ({ text: "", invalid: false, message: "", password: false }))) as {
          text: string;
          invalid: boolean;
          message: string;
          password: boolean;
        };
        const was = new Set(before.text.split("\n").map((l) => l.trim()));
        const added = after.text.split("\n").map((l) => l.trim()).filter((l) => l && !was.has(l));
        // Coming back to the same page with ?error=… is the form answering, not moving on.
        const moved = new URL(page.url()).pathname.replace(/\/$/, "") !== new URL(url0).pathname.replace(/\/$/, "");
        return { after, added, moved, sent, url: page.url() };
      };
      const fillField = (i: number, v: string) => page.locator(`[data-qa-field="${i}"]`).fill(v, { timeout: 5000 }).catch(() => {});
      const message = (o: Awaited<ReturnType<typeof submit>>) =>
        o.after.invalid ? `Browser validation: "${o.after.message}"` : o.added.length ? `Message: "${o.added.slice(0, 2).join(" / ").slice(0, 160)}"` : "";

      // Empty submit
      {
        const o = await submit(async () => {});
        const msg = message(o);
        if (o.moved || (o.sent.length && !msg)) {
          await result(
            { screen: fp.screen, title: "Submit with all fields empty", status: "FAIL", expected: "Stays and asks for the required fields", actual: o.moved ? `Moved to ${o.url} with an empty form` : `Sent ${o.sent[0]} with an empty form and showed nothing` },
            issue(`${fp.screen}: empty form is accepted`, "MAJOR", "Validation", "Required fields are checked before the form is sent", o.moved ? `Empty form submitted; moved to ${o.url}` : `Empty form sent to the server (${o.sent[0]}), no message`, fp.url, [...steps0, `Leave all fields empty`, `Click "${submitBtn.text}"`], 85),
          );
        } else if (!msg) {
          await result(
            { screen: fp.screen, title: "Submit with all fields empty", status: "FAIL", expected: "A message says which fields are required", actual: "Nothing happened and no message was shown" },
            issue(`${fp.screen}: no message when the form is submitted empty`, "MINOR", "Validation", "A message says which fields are required", "Clicking the button with empty fields does nothing visible", fp.url, [...steps0, `Leave all fields empty`, `Click "${submitBtn.text}"`], 75),
          );
        } else {
          await result({ screen: fp.screen, title: "Submit with all fields empty", status: "PASS", expected: "Asks for the required fields", actual: msg });
        }
      }

      // Invalid email
      if (email) {
        const o = await submit(async (fl) => {
          for (const x of fl.fields) {
            const k = kind(x);
            await fillField(x.i, x.i === email.i ? BAD_EMAIL : k === "password" ? WRONG_PASSWORD : k === "search" ? "" : "QA Test");
          }
        });
        const msg = message(o);
        // "Saved" / "Applied" after a bad email means it was accepted.
        const accepted = !o.after.invalid && o.added.length > 0 && o.added.every((l) => /\b(saved|success(fully)?|updated|sent|submitted|thank you|added|applied)\b/i.test(l));
        const ok = !!msg && !o.moved && !accepted;
        await result(
          { screen: fp.screen, title: `Invalid email "${BAD_EMAIL}"`, status: ok ? "PASS" : "FAIL", expected: "Says the email is not valid", actual: ok ? msg : o.moved ? `Accepted; moved to ${o.url}` : accepted ? `Accepted: ${msg}` : "No message about the email" },
          ok ? undefined : issue(`${fp.screen}: invalid email "${BAD_EMAIL}" is not rejected`, "MAJOR", "Validation", "The form says the email address is not valid", o.moved ? `Form accepted it and moved to ${o.url}` : msg || "No message shown", fp.url, [...steps0, `Enter "${BAD_EMAIL}" as the email`, `Click "${submitBtn.text}"`], 80),
        );
      }

      if (!isLogin) continue;
      const pw = pwd[0];
      const user = account.email ?? "qa.lens.test@example.com";
      loginForm ??= { url: fp.url, email: email!.i, password: pw.i, button: submitBtn.text };

      // Wrong password
      {
        const o = await submit(async (fl) => {
          for (const x of fl.fields) await fillField(x.i, x.i === email!.i ? user : x.i === pw.i ? WRONG_PASSWORD : "QA Test");
        });
        if (o.url.includes(encodeURIComponent(WRONG_PASSWORD)) || o.url.includes(WRONG_PASSWORD)) {
          found.push(issue(`${fp.screen}: password is sent in the page address`, "CRITICAL", "Security", "Login uses POST; the password never appears in the URL", `After login the address is ${o.url.replace(/(password|pass|pwd)=[^&]*/gi, "$1=…")}`, fp.url, [...steps0, "Enter an email and a password", `Click "${submitBtn.text}"`], 95));
        }
        const msg = message(o);
        const loggedIn = o.moved && !o.after.password;
        await result(
          {
            screen: fp.screen,
            title: "Log in with a wrong password",
            status: loggedIn || !msg ? "FAIL" : "PASS",
            expected: "Stays on the login page and shows an error",
            actual: loggedIn ? `Logged in with a wrong password (moved to ${o.url})` : msg || "No error message shown",
          },
          loggedIn
            ? issue(`${fp.screen}: a wrong password logs the user in`, "BLOCKER", "Security", "Wrong password is refused", `Moved to ${o.url} after a wrong password`, fp.url, [...steps0, `Enter "${user}" and a wrong password`, `Click "${submitBtn.text}"`], 85)
            : msg
              ? undefined
              : issue(`${fp.screen}: no error message for a wrong password`, "MAJOR", "Validation", "An error says the email or password is wrong", "Nothing shown after a wrong password", fp.url, [...steps0, `Enter "${user}" and a wrong password`, `Click "${submitBtn.text}"`], 75),
        );
      }

      // Valid login with the test account; the session is kept for crawling the pages behind it.
      if (!opts.useTestAccount) {
        await result({ screen: fp.screen, title: "Log in with the test account", status: "SKIP", expected: "", actual: "Turned off for this run" });
      } else if (!account.email || !account.password) {
        await result({ screen: fp.screen, title: "Log in with the test account", status: "SKIP", expected: "", actual: "Add `email: …` and `password: …` lines to Test data" });
      } else if (!login) {
        // Done last: the other form tests clear cookies, which would end the session.
        login = async () => {
          const o = await submit(async (fl) => {
            for (const x of fl.fields) await fillField(x.i, x.i === email!.i ? account.email! : x.i === pw.i ? account.password! : "QA Test");
          });
          const ok = o.moved || !o.after.password;
          await result(
            { screen: fp.screen, title: "Log in with the test account", status: ok ? "PASS" : "FAIL", expected: "Opens the app after login", actual: ok ? `Logged in, now on ${new URL(o.url).pathname}` : message(o) || "Still on the login page" },
            ok ? undefined : issue(`${fp.screen}: test account cannot log in`, "CRITICAL", "Functional", "Valid credentials open the app", message(o) || "Still on the login page, no message", fp.url, [...steps0, "Enter the test account email and password", `Click "${submitBtn.text}"`], 70),
          );
          if (ok) loginLanding = o.url;
        };
      }
    }
    };
    await testForms([...formPages]);
    // Set inside testForms; TypeScript cannot see that assignment.
    const doLogin = login as (() => Promise<void>) | null;
    if (!pathSteps.length && storyPlan?.checks.length) {
      phase = "test";
      await note("Story checks: login page UI and validations from the uploaded stories");
      const form = loginForm as { url: string; email: number; password: number; button: string } | null;
      if (!form) {
        await result({ screen: "Login", title: "Login page for story checks", status: "SKIP", expected: "A login form", actual: "No login form was found" });
      } else {
        const openLogin = async () => {
          await ctx.clearCookies();
          await page.goto(form.url, { waitUntil: "load", timeout: 30_000 });
          await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {});
          await page.evaluate(FIELDS_JS);
        };
        const bodyText = async () => (await page.locator("body").innerText().catch(() => "")) || "";
        await openLogin();
        let text = await bodyText();
        seenText.push(text);
        if (storyPlan.checks.includes("login-ui")) {
          const labels = screenLabelsToCheck(storyPlan, "web");
          const missing = labels.filter((label) => !text.toLowerCase().includes(label.toLowerCase().replace(/[!.]+$/, "")));
          await result(
            { screen: "Login", title: "Login page shows the story labels", status: !labels.length ? "SKIP" : missing.length ? "FAIL" : "PASS", expected: labels.join(", ") || "Labels named in the story", actual: !labels.length ? "Story named no short login labels" : missing.length ? `Not on the page: ${missing.join(", ")}` : "Story labels are on the login page" },
            missing.length ? issue("Login page is missing story labels", "MAJOR", "UI", labels.join(", "), `Not on the page: ${missing.join(", ")}`, page.url(), ["Open the login page"], 75) : undefined,
          );
        }
        if (storyPlan.checks.includes("login-button")) {
          const loginBtn = page.getByRole("button", { name: /^(log ?in|sign ?in)$/i }).first();
          const emptyDisabled = await loginBtn.isDisabled().catch(() => false);
          await page.locator(`[data-qa-field="${form.email}"]`).fill("qa.story@example.com").catch(() => {});
          await page.locator(`[data-qa-field="${form.password}"]`).fill("Password1").catch(() => {});
          const filledDisabled = await loginBtn.isDisabled().catch(() => false);
          const ok = emptyDisabled && !filledDisabled;
          await result(
            { screen: "Login", title: "Login stays off until both fields are filled", status: ok ? "PASS" : "FAIL", expected: "Login disabled when empty, enabled after both fields", actual: `Empty: ${emptyDisabled ? "disabled" : "enabled"}; filled: ${filledDisabled ? "disabled" : "enabled"}` },
            ok ? undefined : issue("Login button state does not follow the story", "MAJOR", "Functional", "Login disabled when empty and enabled after both fields", `Empty disabled=${emptyDisabled}, filled disabled=${filledDisabled}`, page.url(), ["Open login", "Fill email and password"], 70),
          );
        }
        if (storyPlan.checks.includes("blur-required")) {
          await openLogin();
          await page.locator(`[data-qa-field="${form.email}"]`).click().catch(() => {});
          await page.locator("body").click({ position: { x: 8, y: 8 } }).catch(() => {});
          await page.waitForTimeout(500);
          text = await bodyText();
          seenText.push(text);
          const expected = storyPlan.messages.find((message) => /required/i.test(message)) ?? "required";
          const ok = text.toLowerCase().includes(expected.toLowerCase()) || /\brequired\b/i.test(text);
          await result(
            { screen: "Login", title: "Empty field shows a required message after leaving it", status: ok ? "PASS" : "FAIL", expected, actual: ok ? "Required message shown" : "No required message after leaving the empty field" },
            ok ? undefined : issue("Empty login field shows no required message", "MAJOR", "Validation", expected, "No required message after leaving the empty field", page.url(), ["Open login", "Focus the email field", "Click outside"], 70),
          );
        }
        if (storyPlan.messages.some((message) => /valid email/i.test(message))) {
          await openLogin();
          await page.locator(`[data-qa-field="${form.email}"]`).fill("qa.test").catch(() => {});
          await page.locator(`[data-qa-field="${form.password}"]`).fill("Password1").catch(() => {});
          await page.getByRole("button", { name: /^(log ?in|sign ?in)$/i }).first().click({ timeout: 5000 }).catch(() => {});
          await page.waitForTimeout(800);
          text = await bodyText();
          seenText.push(text);
          const expected = storyPlan.messages.find((message) => /valid email/i.test(message)) ?? "A valid-email message";
          const ok = text.toLowerCase().includes(expected.toLowerCase()) || /\bvalid email\b/i.test(text);
          await result(
            { screen: "Login", title: "Invalid email format is rejected", status: ok ? "PASS" : "FAIL", expected, actual: ok ? "Email format message shown" : "No valid-email message for qa.test" },
            ok ? undefined : issue("Invalid email shows no story message", "MAJOR", "Validation", expected, "No valid-email message", page.url(), ["Enter qa.test", "Submit login"], 70),
          );
        }
        if (storyPlan.checks.includes("password-length")) {
          await openLogin();
          const min = storyPlan.passwordMin ?? 8;
          const short = "A1".padEnd(Math.max(1, min - 1), "b").slice(0, Math.max(1, min - 1));
          await page.locator(`[data-qa-field="${form.email}"]`).fill(account.email || "qa.story@example.com").catch(() => {});
          await page.locator(`[data-qa-field="${form.password}"]`).fill(short).catch(() => {});
          await page.getByRole("button", { name: /^(log ?in|sign ?in)$/i }).first().click({ timeout: 5000 }).catch(() => {});
          await page.waitForTimeout(800);
          text = await bodyText();
          seenText.push(text);
          const expected = storyPlan.messages.find((message) => /character|between/i.test(message)) ?? `Password shorter than ${min} characters is rejected`;
          const ok = text.toLowerCase().includes(expected.toLowerCase()) || /\b(character|between|at least)\b/i.test(text);
          await result(
            { screen: "Login", title: "Short password is rejected", status: ok ? "PASS" : "FAIL", expected, actual: ok ? "Password length message shown" : `No length message after a ${short.length}-character password` },
            ok ? undefined : issue("Short password shows no story message", "MAJOR", "Validation", expected, "No password-length message", page.url(), ["Enter a short password", "Submit login"], 70),
          );
        }
        if (storyPlan.checks.includes("invalid-phone")) {
          await openLogin();
          await page.locator(`[data-qa-field="${form.email}"]`).fill("12345").catch(() => {});
          await page.locator(`[data-qa-field="${form.password}"]`).fill("Password1").catch(() => {});
          await page.getByRole("button", { name: /^(log ?in|sign ?in)$/i }).first().click({ timeout: 5000 }).catch(() => {});
          await page.waitForTimeout(800);
          text = await bodyText();
          seenText.push(text);
          const expected = storyPlan.messages.find((message) => /phone/i.test(message)) ?? "A phone-format message";
          const ok = text.toLowerCase().includes(expected.toLowerCase()) || /\bvalid phone\b/i.test(text);
          await result(
            { screen: "Login", title: "Invalid phone number is rejected", status: ok ? "PASS" : "FAIL", expected, actual: ok ? "Phone validation shown" : "No phone-format message for 12345" },
            ok ? undefined : issue("Invalid phone shows no story message", "MAJOR", "Validation", expected, "No phone-format message", page.url(), ["Enter 12345", "Submit login"], 70),
          );
        }
        if (storyPlan.journeys.includes("forgot-password")) {
          await openLogin();
          const forgot = page.getByRole("link", { name: /forgot password|reset password/i }).or(page.getByRole("button", { name: /forgot password|reset password/i })).first();
          if (!(await forgot.waitFor({ state: "visible", timeout: 1500 }).then(() => true, () => false))) {
            await result({ screen: "Login", title: "Forgot password opens", status: "FAIL", expected: "Forgot password control", actual: "Forgot password was not on the login page" }, issue("Forgot password control was not found", "MAJOR", "Functional", "Forgot password on the login page", "Not found", page.url(), ["Open login"], 75));
          } else {
            await forgot.click({ timeout: 5000 }).catch(() => {});
            await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
            const resetField = await page.locator("input[type=email], input[type=text], input[type=tel]").count();
            await result(
              { screen: "Forgot password", title: "Forgot password opens", status: resetField ? "PASS" : "FAIL", expected: "Forgot password screen with an account field", actual: resetField ? `Opened ${new URL(page.url()).pathname}` : "No account field after Forgot password" },
              resetField ? undefined : issue("Forgot password did not open a reset form", "MAJOR", "Functional", "Reset form after Forgot password", page.url(), page.url(), ["Open login", "Click Forgot password"], 75),
            );
          }
        }
        if (storyPlan.checks.includes("create-account")) {
          await openLogin();
          const create = page.getByRole("link", { name: /register|sign ?up|create .*account/i }).or(page.getByRole("button", { name: /register|sign ?up|create .*account/i })).first();
          if (!(await create.waitFor({ state: "visible", timeout: 1500 }).then(() => true, () => false))) {
            await result({ screen: "Login", title: "Register opens", status: "FAIL", expected: "Register or create-account control", actual: "No Register control on the login page" }, issue("Register control was not found", "MAJOR", "Functional", "Register on the login page", "Not found", page.url(), ["Open login"], 70));
          } else {
            const before = page.url();
            await create.click({ timeout: 5000 }).catch(() => {});
            await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
            const moved = page.url() !== before || /sign ?up|register|create/i.test(await bodyText());
            await result(
              { screen: "Login", title: "Register opens", status: moved ? "PASS" : "FAIL", expected: "Register opens the sign-up page", actual: moved ? `Opened ${new URL(page.url()).pathname}` : "Page did not change" },
              moved ? undefined : issue("Register did not open sign up", "MAJOR", "Functional", "Sign-up page", "Login page stayed put", before, ["Open login", "Click Register"], 70),
            );
          }
        }
      }
    }
    if (!pathSteps.length && storyActions.length) {
      phase = "test";
      const storyLogin = loginForm as { url: string } | null;
      if (focusedStoryRun && storyLogin) {
        await ctx.clearCookies();
        await page.goto(storyLogin.url, { waitUntil: "load", timeout: 30_000 }).catch(() => {});
      }
      await note("Story steps: following see, tap, and reach points from the uploaded stories");
      for (const [index, action] of storyActions.entries()) {
        const body = async () => (await page.locator("body").innerText().catch(() => "")) || "";
        const has = (text: string, hay: string) => {
          const slots = storySlotPattern(text);
          return slots ? slots.test(hay) : hay.toLowerCase().includes(text.toLowerCase());
        };
        if (action.kind === "visual") {
          await result({ screen: "Story", title: `Story look: ${action.text}`.slice(0, 140), status: "SKIP", expected: action.text, actual: "Not readable from the page text (look, colour, icon or layout): check the screenshot" });
          continue;
        }
        if (action.kind === "range") {
          await result({ screen: "Story", title: `Story limit: up to ${action.max} ${action.text}s`, status: "SKIP", expected: `Up to ${action.max} ${action.text}s`, actual: "Scroll limits are checked in the app runs only" });
          continue;
        }
        if (action.kind === "see") {
          let text = await body();
          if (!has(action.text, text)) {
            const link = page.getByRole("link", { name: new RegExp(action.text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") }).first();
            if (await link.waitFor({ state: "visible", timeout: 800 }).then(() => true, () => false)) {
              await link.click({ timeout: 5000 }).catch(() => {});
              await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {});
              text = await body();
            }
          }
          seenText.push(text);
          const ok = has(action.text, text);
          await result(
            { screen: "Story", title: `Story point visible ("${action.text}")`, status: ok ? "PASS" : "FAIL", expected: `"${action.text}" is on the page`, actual: ok ? "Found" : `Could not find "${action.text}"` },
            ok ? undefined : issue(`Story point "${action.text}" was not visible`, "MAJOR", "UI", action.text, "Not found while following the story", page.url(), ["Follow the uploaded story"], 70),
          );
          continue;
        }
        if (/^(log ?in|sign ?in|log ?out|sign ?out|forgot password|reset password)$/i.test(action.text) && action.kind === "tap") {
          await result({ screen: "Story", title: `Story tap "${action.text}"`, status: "SKIP", expected: "Login and logout journeys cover this control", actual: "Left to the login or logout journey" });
          continue;
        }
        if (/delete|remove account|pay|purchase|place order|checkout/i.test(action.text)) {
          await result({ screen: "Story", title: `Story ${action.kind} "${action.text}"`, status: "SKIP", expected: "Safe story step", actual: "This control can change or pay for data, so it was not used" });
          continue;
        }
        const name = new RegExp(action.text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
        const control = page.getByRole("link", { name }).or(page.getByRole("button", { name })).or(page.getByText(action.text, { exact: false })).first();
        const visible = await control.waitFor({ state: "visible", timeout: 1500 }).then(() => true, () => false);
        if (!visible) {
          const dialogOnly = action.kind === "tap" && /^(cancel|yes|no|confirm|ok|continue)$/i.test(action.text);
          await result(
            { screen: "Story", title: action.kind === "reach" ? `Story goes to "${action.text}"` : `Story tap "${action.text}"`, status: dialogOnly ? "SKIP" : "FAIL", expected: `"${action.text}" is available`, actual: dialogOnly ? "Confirm-dialog control is checked in the logout journey" : `"${action.text}" was not found` },
            dialogOnly ? undefined : issue(`Story could not open "${action.text}"`, "MAJOR", "Functional", action.text, "Control or screen was not found", page.url(), ["Follow the uploaded story", `${action.kind} ${action.text}`], 70),
          );
          continue;
        }
        const before = page.url();
        if (action.kind === "tap" || action.kind === "reach") await control.click({ timeout: 5000 }).catch(() => {});
        await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
        const text = await body();
        seenText.push(text);
        const ok = action.expect ? has(action.expect, text) || page.url() !== before : page.url() !== before || has(action.text, text);
        await result(
          { screen: "Story", title: action.expect ? `Story ${action.kind} "${action.text}" opens "${action.expect}"` : `Story ${action.kind} "${action.text}"`, status: ok ? "PASS" : "FAIL", expected: action.expect ? `"${action.expect}" after "${action.text}"` : `"${action.text}" responds`, actual: ok ? `Now on ${new URL(page.url()).pathname}` : "Page did not show the story result" },
          ok ? undefined : issue(`Story step "${action.text}" did not open the expected screen`, "MAJOR", "Functional", action.expect || action.text, page.url(), page.url(), ["Follow the uploaded story"], 70),
        );
        void index;
      }
    }
    if (doLogin) await doLogin();
    if (!formPages.length) await note("No forms found to test");

    // ----- 5. QA's path and the pages behind the login -----
    const testedBefore = formPages.length;
    const behindLogin = !!loginLanding || pathSteps.some((s) => s.kind === "login");
    queued.length = 0;
    if (pathSteps.length) {
      phase = "crawl";
      await ctx.clearCookies();
      await page.goto(start.href, { waitUntil: "load", timeout: 30_000 }).catch(() => {});
      const err = await followPath(pathSteps);
      if (err) await note(`${err}. Crawling without it.`);
      else {
        await note(`Followed the path (${pathSteps.length} steps) to ${page.url()}`);
        atPathEnd = true;
        visited.delete(key(page.url()));
        queued.push({ url: page.url(), via: [`Open ${start.href}`, ...pathSteps.map(describeStep)] });
      }
    }
    if (loginLanding) {
      visited.delete(key(loginLanding));
      queued.push({ url: loginLanding, via: ["Log in with the test account"] });
    }
    if (queued.length && focusedStoryRun) {
      await note("No screen path. Login or logout stories stay on those flows and do not crawl other signed-in pages.");
    } else if (queued.length) {
      phase = "crawl";
      if (loginLanding && !atPathEnd) {
        await ctx.clearCookies();
        await signIn();
      }
      await note(`Crawling ${behindLogin ? "the pages behind the login" : "from the path"}`);
      // Same browser session as the path or login, so the crawl sees the signed-in pages.
      await crawl(behindLogin, MAX_PAGES);
      // Forms found behind the login: tested after logging in again before each test.
      phase = "test";
      const later = formPages.slice(testedBefore);
      if (later.length) {
        await note(`Testing ${later.length} form(s) found behind the login or at the path's end`);
        await testForms(later);
      }
    }

    // ----- 5b. no path: stories can still imply login / logout journeys -----
    if (!pathSteps.length && storyJourneys.some((journey) => journey === "logout" || journey === "login-logout")) {
      phase = "test";
      await note("Story journey: logout (no screen path — minimum end-to-end from the stories)");
      if (opts.useTestAccount && !(await signIn())) {
        await result({
          screen: "Logout",
          title: "Log in before logout",
          status: "SKIP",
          expected: "A signed-in session",
          actual: loginForm ? "The test account could not log in" : "No login form was found",
        });
      } else {
        const logoutControl = page.getByRole("button", { name: /log ?out|sign ?out/i }).or(page.getByRole("link", { name: /log ?out|sign ?out/i })).or(page.getByText(/^(log ?out|sign ?out)$/i)).first();
        let opened = await logoutControl.waitFor({ state: "visible", timeout: 1500 }).then(() => true, () => false);
        if (!opened) {
          for (const hub of ["More", "Menu", "Account", "Profile", "Settings"]) {
            const tab = page.getByRole("link", { name: new RegExp(`^${hub}$`, "i") }).or(page.getByRole("button", { name: new RegExp(`^${hub}$`, "i") })).first();
            if (!(await tab.waitFor({ state: "visible", timeout: 800 }).then(() => true, () => false))) continue;
            await tab.click({ timeout: 5000 }).catch(() => {});
            await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {});
            opened = await logoutControl.waitFor({ state: "visible", timeout: 1500 }).then(() => true, () => false);
            if (opened) break;
          }
        }
        if (!opened) {
          await result(
            { screen: "Logout", title: "Find Logout", status: "FAIL", expected: "A Log out or Sign out control", actual: "Logout was not found after login" },
            issue("Logout control was not found", "MAJOR", "Functional", "A signed-in user can open Logout", "No Log out or Sign out control", page.url(), ["Log in with the test account", "Look for Logout"], 75),
          );
        } else {
          await logoutControl.click({ timeout: 5000 }).catch(() => {});
          await page.waitForTimeout(800);
          const cancel = page.getByRole("button", { name: /^(cancel|no|stay)$/i }).first();
          const confirm = page.getByRole("button", { name: /^(log ?out|sign ?out|yes|confirm)$/i }).first();
          const hasCancel = await cancel.waitFor({ state: "visible", timeout: 1500 }).then(() => true, () => false);
          const dialogText = await page.locator("body").innerText().catch(() => "");
          seenText.push(dialogText);
          if (storyPlan?.checks.includes("logout-dialog")) {
            const wantsConfirm = /are you sure|logout/i.test(dialogText) && hasCancel;
            await result({
              screen: "Logout",
              title: "Logout confirmation text",
              status: wantsConfirm ? "PASS" : "FAIL",
              expected: "Logout confirmation with Cancel",
              actual: wantsConfirm ? "Confirmation dialog is visible" : "Logout confirmation text or Cancel was not shown",
            });
          }
          if (hasCancel) {
            await cancel.click({ timeout: 5000 }).catch(() => {});
            await page.waitForTimeout(600);
            const stillIn = !(await page.locator("input[type=password]").count());
            await result(
              { screen: "Logout", title: "Cancel keeps the session", status: stillIn ? "PASS" : "FAIL", expected: "Cancel closes the confirm dialog and stays signed in", actual: stillIn ? "Still signed in" : "Cancel logged the user out" },
              stillIn ? undefined : issue("Logout Cancel ended the session", "MAJOR", "Functional", "Cancel keeps the user signed in", "Password field appeared after Cancel", page.url(), ["Open Logout", "Click Cancel"], 80),
            );
            await logoutControl.click({ timeout: 5000 }).catch(() => {});
            await page.waitForTimeout(600);
          } else {
            await result({ screen: "Logout", title: "Logout confirmation", status: "SKIP", expected: "Cancel and confirm on a logout dialog", actual: "No confirm dialog; logout continued" });
          }
          const hasConfirm = await confirm.waitFor({ state: "visible", timeout: 1500 }).then(() => true, () => false);
          if (hasConfirm) await confirm.click({ timeout: 5000 }).catch(() => {});
          await page.waitForLoadState("networkidle", { timeout: 6000 }).catch(() => {});
          const afterLogout = await page.locator("body").innerText().catch(() => "");
          seenText.push(afterLogout);
          const loggedOut = (await page.locator("input[type=password]").count()) > 0 || /log ?in|sign ?in/i.test(afterLogout);
          await result(
            { screen: "Logout", title: "Confirm logs out", status: loggedOut ? "PASS" : "FAIL", expected: "Confirm returns the user to the login screen", actual: loggedOut ? `Logged out, now on ${new URL(page.url()).pathname}. ${afterLogout.slice(0, 180)}` : "Still looks signed in" },
            loggedOut ? undefined : issue("Logout did not return to login", "CRITICAL", "Functional", "Confirm logout opens the login screen", `Still on ${page.url()}`, page.url(), ["Open Logout", "Confirm logout"], 80),
          );
        }
      }
    }
    if (!pathSteps.length && storyPlan) {
      const ran = results.map((row) => `${row.title} ${row.status}`).join("\n");
      const observed = `${seenText.join("\n")}\n${results.map((row) => `${row.title} ${row.expected} ${row.actual}`).join("\n")}\n${await page.locator("body").innerText().catch(() => "")}`;
      for (const claim of storyPlan.messages) {
        const outcome = storyClaimOutcome(claim, observed, ran);
        if (outcome === "seen") continue;
        if (outcome === "not-run") {
          await note(`Story message not exercised: "${claim}"`);
          continue;
        }
        found.push(issue(`Story expects "${claim}", and the matching check did not show it`, "MAJOR", "Functional", claim, "The matching check ran, and the page did not show this wording", page.url(), ["Read the uploaded stories", "Repeat the matching check"], 65));
      }
    }

    // ----- 6. errors the browser reported -----
    for (const [text, e] of jsErrors) {
      const pages = [...e.pages];
      found.push(
        issue(
          `${e.uncaught ? "Uncaught exception" : "JavaScript error"}: ${text.slice(0, 90)}`,
          e.uncaught ? "CRITICAL" : e.thirdParty ? "MINOR" : "MAJOR",
          "Functional",
          "No JavaScript errors in the console",
          `${text}\nSeen on ${pages.length} page(s): ${pages.slice(0, 5).join(", ")}`,
          pages[0] ?? start.href,
          [`Open ${pages[0] ?? start.href}`, "Open the browser console"],
          e.uncaught ? 90 : 80,
          undefined,
          e.stack,
        ),
      );
    }
    for (const [k, e] of httpErrors) {
      const pages = [...e.pages];
      const api = ["xhr", "fetch"].includes(e.kind);
      found.push(
        issue(
          `${api ? "API call fails" : "Resource fails"}: ${k.slice(0, 100)} → ${e.status}`,
          e.status >= 500 ? "CRITICAL" : api ? "MAJOR" : "MINOR",
          "Functional",
          `${k} answers 2xx`,
          `HTTP ${e.status} (${e.kind}). Seen on: ${pages.slice(0, 5).join(", ")}`,
          pages[0] ?? start.href,
          [`Open ${pages[0] ?? start.href}`, "Watch the Network tab"],
          e.status >= 500 ? 95 : 85,
          undefined,
          e.body,
        ),
      );
    }

    // ----- save -----
    // A new run replaces the previous runs' unreviewed issues; confirmed and false-positive ones stay.
    const replaced = await db.issue.deleteMany({ where: { moduleId, status: "OPEN", runId: { not: runId }, run: { agent: "Web" } } });
    if (replaced.count) await note(`Replaced ${replaced.count} unreviewed issues from earlier runs`);
    const code = await nextIssueCode();
    for (const [i, f] of found.entries()) {
      await db.issue.create({
        data: {
          moduleId,
          runId,
          code: code(i + 1),
          title: f.title,
          severity: f.severity,
          category: f.category,
          surface: "Web",
          expected: f.expected,
          actual: f.actual,
          steps: f.path,
          evidence: {
            type: "web",
            screenshot: f.file ? runFileUrl(runId, f.file) : null,
            url: f.url,
            browser: browserName,
            log: f.log ?? null,
          },
          confidence: f.confidence,
          reasoning: f.reasoning,
        },
      });
    }
    const pass = results.filter((r) => r.status === "PASS").length;
    const fail = results.filter((r) => r.status === "FAIL").length;
    await note(`Done: ${steps.length} pages, ${results.length} functional tests (${pass} passed, ${fail} failed), ${found.length} issues`, {
      status: "DONE",
      finishedAt: new Date(),
      total: steps.length,
      completed: steps.length,
    });
  } catch (err) {
    if (isRunStoppedError(err)) {
      console.log(`[run-web-agent] ${runId} stopped by user`);
      log.push(`${new Date().toISOString().slice(11, 19)}  Stopped by you`);
      await db.run.update({
        where: { id: runId },
        data: { status: "CANCELLED", error: "Stopped by you", finishedAt: new Date(), log: log.join("\n"), steps, results },
      });
    } else {
      console.error("[run-web-agent]", err);
      try {
        await note(`Failed: ${(err as Error).message}`, { status: "FAILED", error: (err as Error).message, finishedAt: new Date() });
      } catch (e) {
        if (!isRunStoppedError(e)) throw e;
      }
    }
  } finally {
    await browser?.close().catch(() => {});
  }

  function issue(
    title: string,
    severity: Severity,
    category: string,
    expected: string,
    actual: string,
    url: string,
    path: string[],
    confidence: number,
    file?: string,
    log?: string,
  ): Found {
    return {
      title,
      severity,
      category,
      expected,
      actual,
      url,
      path,
      confidence,
      file,
      log,
      reasoning: "Observed in Chromium by the web agent (page events, DOM and network).",
    };
  }
}

