import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright";
import sharp from "sharp";
import { db } from "../src/lib/db";
import { AndroidApp, center, ensureDevice, label, sleep, type MobileDevice, type UiNode } from "../src/lib/android";
import { ensureIosDevice, iosAppPath } from "../src/lib/ios";
import { annotate, auditScreen, elementInventory, reportImage, LEVEL_ORDER, LEVEL_SEVERITY, reportHtml, type A11yFinding, type A11yScreen } from "../src/lib/accessibility";
import { buildStoryPlan, combineStoryCorpus, describeStep, hasLoginCredentials, parsePath, type PathStep } from "../src/lib/flow";
import { apkPath, runDir, runFileUrl } from "../src/lib/storage";
import { loginHere, runPath } from "./mobile-path";
import { honourRunControl, isRunStoppedError, RunStoppedError } from "./run-control";

export const A11Y_REPORT = "accessibility-report.pdf";
const MAX_SCREENS = 25;
/** A module is one area of the app: fewer screens than a whole-app scan. */
const MODULE_MAX_SCREENS = 10;
/** Times the scan may walk back into the module after a tap or Back took it out. */
const MAX_REENTRIES = 4;
const MAX_TAPS = 120;
/** Taps in a row that found no new screen before the scan stops. */
const MAX_STALE = 20;
/** Android font scale for the large-text pass (iOS uses Dynamic Type "accessibility medium"). */
const LARGE_FONT = 1.3;
/** Run agent names: the two platforms keep separate scans, reports and issues. */
export const A11Y_AGENT = { Android: "Accessibility", iOS: "iOS accessibility" } as const;
// Never tap what could change data, money or the session; the scan only looks.
const DANGEROUS =
  /log ?out|sign ?out|delete|remove|deactivate|pay\b|purchase|buy|place order|confirm|unsubscribe|call|uninstall|register|sign ?up|submit|send|save|share|report|block|cancel (subscription|order|booking)/i;

type Step = { n: number; file: string; action: string; screen: string };

/** Same label shape in the same row = same kind of control (dates, list rows): one tap is enough. */
const tapKey = (n: UiNode) => `${label(n).toLowerCase().replace(/\d+/g, "#")}@${Math.round(n.bounds[1] / 50)}`;
const shortId = (n: UiNode) => n.id.split("/").pop() || "";
const screenKey = (nodes: UiNode[]) =>
  new Set(nodes.map((n) => shortId(n) || (n.text || n.desc).replace(/\d+/g, "#").trim().slice(0, 30)).filter(Boolean));
const same = (a: Set<string>, b: Set<string>) => {
  if (!a.size && !b.size) return true;
  let common = 0;
  for (const k of a) if (b.has(k)) common++;
  return common / (a.size + b.size - common) >= 0.7;
};
const title = (nodes: UiNode[]) => {
  const texts = nodes.filter((x) => x.text && x.text.length < 40 && !x.editable).sort((a, b) => a.bounds[1] - b.bounds[1]);
  const named = nodes.filter((x) => x.desc && x.desc.length < 40).sort((a, b) => a.bounds[1] - b.bounds[1]);
  return texts.find((x) => !x.clickable)?.text ?? texts[0]?.text ?? named[0]?.desc ?? "Untitled screen";
};

/**
 * `onlyScreens`: screens QA named on the Issues tab. Each is opened and checked on its own, nothing else.
 * Empty: this module's screens (its screen path or story subject, and the screens they lead to).
 */
export async function runAccessibilityScan(
  runId: string,
  moduleId: string,
  nextIssueCode: () => Promise<(n: number) => string>,
  onlyScreens: string[] = [],
  platform: "Android" | "iOS" = "Android",
) {
  const ios = platform === "iOS";
  const log: string[] = [];
  const steps: Step[] = [];
  const note = async (line: string, data: Record<string, unknown> = {}) => {
    log.push(`${new Date().toISOString().slice(11, 19)}  ${line}`);
    const cur = await db.run.findUnique({ where: { id: runId }, select: { status: true } });
    if (!cur || cur.status === "CANCELLED") throw new RunStoppedError();
    const { status, ...rest } = data as { status?: "RUNNING" | "DONE" | "FAILED" };
    await db.run.update({
      where: { id: runId },
      data: { ...rest, ...(status && cur.status !== "PAUSED" ? { status } : {}), log: log.join("\n"), steps },
    });
  };
  let app: MobileDevice | null = null;

  try {
    await honourRunControl(runId);
    await note(`Accessibility scan started (${platform})`, { status: "RUNNING", startedAt: new Date(), total: MAX_SCREENS });
    const mod = await db.module.findUniqueOrThrow({ where: { id: moduleId } });
    let pkg: string;
    let build: string;
    if (ios) {
      const appPath = iosAppPath(moduleId);
      if (!mod.iosBundleId || !appPath) throw new Error("Upload an iOS simulator build (.zip of the .app) in Setup before running the iOS accessibility scan.");
      pkg = mod.iosBundleId;
      build = `${mod.iosName} · ${pkg} v${mod.iosVersion}`;
      app = await ensureIosDevice({ bundleId: pkg, executable: await iosExecutable(appPath), appPath }, (m) => note(m));
    } else {
      const apk = apkPath(moduleId);
      if (!mod.apkPackage || !existsSync(apk)) throw new Error("Upload an APK in Setup before running the accessibility scan.");
      pkg = mod.apkPackage;
      build = `${mod.apkName} · ${pkg} v${mod.apkVersion}`;
      app = new AndroidApp(await ensureDevice((m) => note(m)), { pkg, activity: mod.apkActivity, apk });
    }
    const dir = runDir(runId);
    await mkdir(dir, { recursive: true });
    const device = app;
    const deviceName = await device.describe();
    await note(`Device: ${deviceName}`);
    await device.prepare();
    await note(`Installing ${build} (fresh install)`);
    await device.install();
    await device.resetApp();
    await device.setLargeText(false).catch(() => {});
    // Screenshot pixels per dp (Android) or per point (iOS: density is scale × 160).
    const pxPerDp = (await device.density()) / 160;
    const { width: screenW, height: screenH } = await screenSize(device);
    // Smallest comfortable tap size: 48 dp on Android (Material), 44 pt on iOS (Apple HIG).
    const minTarget = ios ? 44 : 48;

    // Where this module lives in the app: QA's screen path, else the story's subject screen.
    // With neither, the whole app is scanned as before.
    const { steps: pathSteps } = parsePath(mod.targetPath);
    const corpus = combineStoryCorpus(mod);
    const subject = pathSteps.length
      ? null
      : (buildStoryPlan(corpus.story || mod.story, corpus.acceptanceCriteria || mod.acceptanceCriteria).subjectScreens[0] ?? null);
    const picked = onlyScreens.length > 0;
    const entry: PathStep[] = picked ? [] : pathSteps.length ? pathSteps : subject ? [{ kind: "reach", text: subject }] : [];
    const scoped = entry.length > 0;
    const pathLogsIn = entry.some((s) => s.kind === "login");
    const maxScreens = picked ? onlyScreens.length : scoped ? MODULE_MAX_SCREENS : MAX_SCREENS;
    await note(
      picked
        ? `Checking only the chosen screens: ${onlyScreens.map((x) => `"${x}"`).join(", ")}`
        : pathSteps.length
        ? `Scanning this module only: its screen path (${pathSteps.map(describeStep).join(" → ")}) and the screens it leads to`
        : subject
          ? `Scanning this module only: the story's subject screen "${subject}" and the screens it leads to`
          : "This module has no screen path and its story names no screen, so the whole app is scanned",
      { total: maxScreens },
    );

    /** Another app's "isn't responding" / "keeps stopping" dialog hides the screen under test: close it. */
    const dismissSystemDialogs = async () => {
      for (let i = 0; i < 3; i++) {
        const all = await device.nodes();
        if (!all.some((n) => n.pkg !== pkg && /isn.t responding|keeps stopping|has stopped/i.test(n.text))) return;
        // The app under test freezing is worth waiting out; anything else is just closed.
        const ours = (await device.foreground()).window.includes(pkg);
        const button = all.find((n) => n.pkg !== pkg && (ours ? /^wait$/i : /^(close app|ok|close)$/i).test(n.text.trim()));
        if (!button) return;
        await note(`Closed a system dialog: "${all.find((n) => /responding|stopping|stopped/i.test(n.text))?.text}"`);
        await device.tap(...center(button));
        await sleep(1500);
      }
    };
    const appNodes = async () => (await device.nodes()).filter((n) => n.pkg === pkg);
    /** Waits until the screen stops changing, then returns its picture and elements. */
    const capture = async () => {
      await dismissSystemDialogs();
      let before = await appNodes();
      for (let i = 0; i < 4; i++) {
        await sleep(800);
        const after = await appNodes();
        if (after.map((n) => n.text + n.bounds.join()).join() === before.map((n) => n.text + n.bounds.join()).join()) break;
        before = after;
      }
      return { png: await device.screenshot(), nodes: before };
    };

    const screens: (A11yScreen & { image: Buffer; key: Set<string>; tried: Set<string> })[] = [];
    const audit = async (png: Buffer, nodes: UiNode[], name: string, how: string, only?: (f: A11yFinding) => boolean) => {
      const n = screens.length + 1;
      const repeats = screens.filter((x) => x.title === name || x.title.startsWith(`${name} (`)).length;
      if (repeats && !only) name = `${name} (${repeats + 1})`;
      const file = `a11y-${String(n).padStart(2, "0")}.png`;
      const annotated = `a11y-${String(n).padStart(2, "0")}-marked.png`;
      const findings = (await auditScreen(nodes, png, pxPerDp, minTarget)).filter(only ?? (() => true));
      const image = await annotate(png, findings);
      await writeFile(path.join(dir, file), png);
      await writeFile(path.join(dir, annotated), image);
      // The large-text pass only looks for overlap; its controls are already in the inventory.
      const elements = only ? [] : elementInventory(nodes, findings, { width: screenW, height: screenH });
      const entry = { title: name, file, annotated, findings, elements, image, key: screenKey(nodes), tried: new Set<string>() };
      screens.push(entry);
      steps.push({ n, file: annotated, action: how, screen: name });
      await note(`Screen ${n} "${name}": ${findings.length} issue${findings.length === 1 ? "" : "s"}`, { completed: n });
      return entry;
    };
    const known = (nodes: UiNode[]) => {
      const k = screenKey(nodes);
      return screens.find((s) => same(s.key, k));
    };

    // ----- 1. open the app and audit the first screen -----
    await device.launch();
    await sleep(3000);
    let cur = await capture();
    /** Screens passed on the way into the module (launch, login, Home…): not part of it, never scanned. */
    const outside: Set<string>[] = [];
    if (scoped || picked) outside.push(screenKey(cur.nodes));
    else await audit(cur.png, cur.nodes, title(cur.nodes), "App opened");

    // ----- 2. sign in when the module has a test account, so screens behind login are scanned too -----
    if (pathLogsIn) {
      await note("The screen path signs in itself");
    } else if (hasLoginCredentials(mod.testData)) {
      await note("Signing in with the test account from Setup → Story");
      const login = await loginHere({ device, pkg, testData: mod.testData, runId });
      await note(login.ok ? "Signed in" : `Could not sign in (${login.why}); scanning the screens reachable without an account`);
      await sleep(2000);
      if (scoped) outside.push(screenKey(await appNodes()));
    } else {
      await note("No test account in Setup → Story, so only screens reachable without signing in are scanned");
    }

    // ----- 2b. go to the module's screen -----
    const pctx = { device, pkg, testData: mod.testData, runId };
    const flowCtx = { dir, screenTitle: title, note: (line: string) => note(line) };
    /** Walks into the module. Again after a relaunch the app is still signed in, so login and auth flows are skipped. */
    const enter = async (first: boolean) => {
      const steps = first ? entry : entry.filter((s) => s.kind !== "login" && s.kind !== "flow");
      if (!first) {
        await device.launch();
        await sleep(3000);
      }
      return runPath(pctx, steps, {
        flowCtx,
        onAfterStep: ({ index, nodes }) => {
          if (index < steps.length - 1) outside.push(screenKey(nodes.filter((n) => n.pkg === pkg)));
        },
      });
    };
    if (scoped) {
      const r = await enter(true);
      if (!r.ok) throw new Error(`Could not reach this module's screen: step ${r.step} (${describeStep(entry[r.step - 1])}) failed: ${r.why}`);
      await sleep(1500);
      cur = await capture();
      await audit(cur.png, cur.nodes, title(cur.nodes), pathSteps.length ? "Followed the module's screen path" : `Opened "${subject}"`);
    }

    // ----- 2c. chosen screens: open each from the app's start and check just that screen -----
    const reachedScreens: string[] = [];
    for (const [i, name] of (picked ? onlyScreens : []).entries()) {
      await honourRunControl(runId);
      if (i > 0) {
        await device.launch();
        await sleep(3000);
      }
      const r = await runPath(pctx, [{ kind: "reach", text: name }], { flowCtx });
      if (!r.ok) {
        await note(`Could not open "${name}": ${r.why}`);
        continue;
      }
      await sleep(1500);
      cur = await capture();
      await audit(cur.png, cur.nodes, title(cur.nodes), `Opened "${name}"`);
      reachedScreens.push(name);
    }
    if (picked && !reachedScreens.length) throw new Error(`Could not open any of the chosen screens (${onlyScreens.join(", ")}). Check the names match what the app shows.`);

    // ----- 3. visit screens by tapping safe controls, until no new screen appears -----
    let reentries = 0;
    let taps = 0;
    let stale = 0;
    let lastTap = "App opened";
    while (!picked && screens.length < maxScreens && taps < MAX_TAPS && stale < MAX_STALE) {
      await honourRunControl(runId);
      cur = await capture();
      if ((await device.foreground()).pkg !== pkg || !cur.nodes.length) {
        await device.back();
        await sleep(1000);
        if ((await device.foreground()).pkg !== pkg) {
          await device.launch();
          await sleep(2500);
        }
        stale++;
        continue;
      }
      let screen = known(cur.nodes);
      if (scoped && !screen && outside.some((k) => same(k, screenKey(cur.nodes)))) {
        // A tap or Back left the module (e.g. back on Home): walk in again instead of scanning there.
        if (++reentries > MAX_REENTRIES) {
          await note("Left the module too many times; stopping here");
          break;
        }
        await note(`Left the module ("${title(cur.nodes)}"); going back in`);
        const r = await enter(false);
        if (!r.ok) {
          await note(`Could not get back into the module: ${r.why}`);
          break;
        }
        lastTap = "Back into the module";
        stale++;
        continue;
      }
      if (!screen) {
        screen = await audit(cur.png, cur.nodes, title(cur.nodes), lastTap);
        stale = 0;
      } else {
        stale++;
      }
      const tried = screen.tried;
      const next = cur.nodes
        .filter((n) => n.clickable && n.enabled && !n.editable && !n.password)
        .filter((n) => {
          const [x1, y1, x2, y2] = n.bounds;
          const a = (x2 - x1) * (y2 - y1);
          return a > 0 && a < screenW * screenH * 0.5 && y1 >= 0 && y2 <= screenH;
        })
        .filter((n) => !DANGEROUS.test(`${n.text} ${n.desc} ${shortId(n)}`))
        // Tab bars and menus lead to new screens: try the bottom bar first, then top to bottom.
        .sort((a, b) => Number(b.bounds[1] > screenH * 0.85) - Number(a.bounds[1] > screenH * 0.85) || a.bounds[1] - b.bounds[1])
        .find((n) => !tried.has(tapKey(n)));
      if (!next && scoped && screen === screens[0]) {
        await note("Every safe control on the module's screen was tried");
        break;
      }
      if (!next) {
        await device.back();
        await sleep(1500);
        lastTap = "Back";
        continue;
      }
      tried.add(tapKey(next));
      const [x, y] = center(next);
      await device.tap(x, y);
      taps++;
      lastTap = `Tap "${label(next)}"`;
      await sleep(1500);
      await device.hideKeyboard().catch(() => {});
    }
    if (!picked) await note(
      screens.length >= maxScreens
        ? `Reached the ${maxScreens}-screen limit`
        : taps >= MAX_TAPS
          ? `Stopped after ${MAX_TAPS} taps`
          : "No new screens appeared; every reachable safe control was tried",
    );

    // ----- 4. large text: reopen with a bigger font and look for text drawn over other text -----
    const bigText = ios ? "the largest standard text size" : `${Math.round(LARGE_FONT * 100)}% font size`;
    await note(`Checking the ${picked ? `"${reachedScreens[0]}"` : scoped ? "module's" : "first"} screen at ${bigText}`);
    await device.setLargeText(true);
    try {
      if (picked) {
        await device.launch();
        await sleep(3000);
        const r = await runPath(pctx, [{ kind: "reach", text: reachedScreens[0] }], { flowCtx });
        if (!r.ok) await note(`Large text: could not open "${reachedScreens[0]}" again (${r.why}); checking the screen it stopped on`);
        await sleep(1500);
      } else if (scoped) {
        const r = await enter(false);
        if (!r.ok) await note(`Large text: could not get back into the module (${r.why}); checking the screen it stopped on`);
        await sleep(1500);
      } else {
        await device.launch();
        await sleep(3000);
      }
      cur = await capture();
      await audit(cur.png, cur.nodes, `${title(cur.nodes)} (large text)`, `Reopened at ${bigText}`, (f) =>
        f.rule === "Text overlap",
      );
    } finally {
      await device.setLargeText(false).catch(() => {});
    }

    // ----- 5. PDF report -----
    const notes = [
      picked
        ? `Chosen screens only: ${reachedScreens.map((x) => `"${x}"`).join(", ")}${reachedScreens.length < onlyScreens.length ? `; could not open ${onlyScreens.filter((x) => !reachedScreens.includes(x)).map((x) => `"${x}"`).join(", ")}` : ""}.`
        : scoped
        ? `Module scan: only this module's screens (reached by ${pathSteps.length ? "its screen path" : `its story's subject "${subject}"`}) were scanned; screens on the way in were skipped.`
        : "Whole-app scan: this module has no screen path and its story names no screen.",
      `${screens.length} screens scanned with ${taps} taps. Controls that could change data, money or the session (delete, pay, logout, submit…) were never tapped.`,
      hasLoginCredentials(mod.testData) ? "Signed in with the module's test account." : "No test account set: screens behind login were not scanned.",
    ];
    const html = reportHtml({
      app: build,
      device: deviceName,
      date: new Date(),
      screens: await Promise.all(screens.map(async (s) => ({ ...s, image: await reportImage(s.image) }))),
      notes,
    });
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.setContent(html, { waitUntil: "load" });
      await page.pdf({ path: path.join(dir, A11Y_REPORT), format: "A4", printBackground: true, margin: { top: "14mm", bottom: "14mm", left: "12mm", right: "12mm" } });
    } finally {
      await browser.close();
    }
    await note("PDF report ready");

    // ----- 6. issues: one per rule per screen, so the list stays readable -----
    const replaced = await db.issue.deleteMany({ where: { moduleId, status: "OPEN", runId: { not: runId }, run: { agent: A11Y_AGENT[platform] } } });
    if (replaced.count) await note(`Replaced ${replaced.count} unreviewed accessibility issues from earlier scans`);
    const code = await nextIssueCode();
    let count = 0;
    for (const s of screens) {
      const groups = new Map<string, A11yFinding[]>();
      for (const f of s.findings) groups.set(f.rule, [...(groups.get(f.rule) ?? []), f]);
      for (const [rule, list] of groups) {
        const worst = LEVEL_ORDER.find((l) => list.some((f) => f.level === l))!;
        const nums = list.map((f) => s.findings.indexOf(f) + 1);
        await db.issue.create({
          data: {
            moduleId,
            runId,
            code: code(++count),
            title: `${rule} on "${s.title}" (${list.length} element${list.length === 1 ? "" : "s"})`.slice(0, 180),
            severity: LEVEL_SEVERITY[worst],
            category: "Accessibility",
            surface: "App",
            expected: list[0].fix,
            actual: list.map((f, i) => `#${nums[i]} ${f.element}: ${f.description}`).join("\n").slice(0, 2000),
            steps: steps.slice(0, steps.findIndex((x) => x.file === s.annotated) + 1).map((x) => x.action).slice(-10),
            evidence: { type: "mobile", screenshot: runFileUrl(runId, s.annotated), log: null, device: deviceName, build, wcag: list[0].wcag },
            confidence: rule === "Color contrast" || rule === "Duplicate name" ? 70 : 85,
            reasoning: `Automated accessibility check (WCAG ${list[0].wcag}). Numbers match the boxes on the screenshot and the PDF report.`,
          },
        });
      }
    }
    await note(`Done: ${screens.length} screens, ${screens.reduce((n, s) => n + s.findings.length, 0)} findings in ${count} issues`, {
      status: "DONE",
      finishedAt: new Date(),
      total: screens.length,
      completed: screens.length,
    });
  } catch (err) {
    await app?.setLargeText(false).catch(() => {});
    if (isRunStoppedError(err)) {
      log.push(`${new Date().toISOString().slice(11, 19)}  Stopped by you`);
      await db.run.update({ where: { id: runId }, data: { status: "CANCELLED", error: "Stopped by you", finishedAt: new Date(), log: log.join("\n"), steps } });
      return;
    }
    console.error("[run-accessibility]", err);
    try {
      await note(`Failed: ${(err as Error).message}`, { status: "FAILED", error: (err as Error).message, finishedAt: new Date() });
    } catch (e) {
      if (!isRunStoppedError(e)) throw e;
    }
  }
}

/** Screen size in screenshot pixels, the same units as the element bounds on both platforms. */
async function screenSize(device: MobileDevice) {
  const meta = await sharp(await device.screenshot()).metadata();
  return { width: meta.width || 1080, height: meta.height || 2400 };
}

/** CFBundleExecutable names the app's process and crash reports; usually the .app name. */
async function iosExecutable(appPath: string) {
  const fallback = path.basename(appPath, ".app");
  const { stdout } = await promisify(execFile)("plutil", ["-extract", "CFBundleExecutable", "raw", path.join(appPath, "Info.plist")]).catch(() => ({ stdout: fallback }));
  return stdout.trim() || fallback;
}
