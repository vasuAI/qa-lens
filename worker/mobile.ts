import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Prisma, Severity } from "@prisma/client";
import { db } from "../src/lib/db";
import { AndroidApp, center, ensureDevice, label, sleep, type MobileDevice, type UiNode } from "../src/lib/android";
import { ensureIosDevice, iosAppPath } from "../src/lib/ios";
import { apkPath, runDir, runFileUrl } from "../src/lib/storage";
import { aiMode, reviewScreen } from "../src/lib/ai";
import type { AuthFlowResult } from "./auth-flow";
import { runFunctionalTests, type FormScreen, type ScreenUnderTest, type TestResult } from "./functional";
import { loginHere, runPath } from "./mobile-path";
import { honourRunControl, isRunStoppedError, RunStoppedError } from "./run-control";
import {
  AUTH_OWNED_FLOWS,
  describeStep,
  EMAIL_HINT,
  hasLoginCredentials,
  keywordHits,
  parsePath,
  pathNeedsTestAccount,
  PASSWORD_HINT,
  resolveBuiltInFromCustomTarget,
  storyKeywords,
  combineStoryCorpus,
  buildStoryPlan,
  extractStoryActions,
  actionableStorySteps,
  inferStoryJourneys,
  storyClaimOutcome,
} from "../src/lib/flow";
import { runMobileStoryChecks } from "./story-checks";
import { walkMobileStory } from "./story-walk";

const MAX_STEPS = Number(process.env.MOBILE_MAX_STEPS) || 50;
const SETTLE_MS = 2000;
// Never tap these during exploration: they can change real data or end the session.
// Register/sign-up/submit are skipped too: a release build may point at a live backend.
const DANGEROUS =
  /log ?out|sign ?out|delete|remove|deactivate|pay|purchase|buy now|place order|confirm order|unsubscribe|call|uninstall|register|sign ?up|submit/i;

export type StepText = { t: string; b: [number, number, number, number]; edit?: boolean };
export type Step = { n: number; file: string; action: string; activity: string; screen: string; texts?: StepText[]; width?: number; density?: number };
type Found = {
  title: string;
  severity: Severity;
  category: string;
  expected: string;
  actual: string;
  confidence: number;
  reasoning: string;
  stepFile?: string;
  log?: string;
  path: string[];
};

export async function runMobileAgent(
  runId: string,
  moduleId: string,
  nextIssueCode: () => Promise<(n: number) => string>,
  opts: {
    useTestAccount: boolean;
    freshInstall?: boolean;
    runFunctionalTests?: boolean;
    platform?: "android" | "ios";
  } = { useTestAccount: true },
) {
  const ios = opts.platform === "ios";
  const freshInstall = opts.freshInstall === true;
  const doFunctional = opts.runFunctionalTests !== false;
  const log: string[] = [];
  const steps: Step[] = [];
  const note = async (line: string, data: Prisma.RunUpdateInput = {}) => {
    log.push(`${new Date().toISOString().slice(11, 19)}  ${line}`);
    const cur = await db.run.findUnique({ where: { id: runId }, select: { status: true } });
    if (!cur || cur.status === "CANCELLED") throw new RunStoppedError();
    // While paused, keep writing the log but never force status back to RUNNING.
    const { status: nextStatus, ...rest } = data;
    const status =
      cur.status === "PAUSED" ? "PAUSED" : nextStatus === undefined ? undefined : nextStatus;
    await db.run.update({
      where: { id: runId },
      data: { ...rest, ...(status !== undefined ? { status } : {}), log: log.join("\n"), steps },
    });
  };

  try {
    await honourRunControl(runId);
    await note(
      `Started (AI mode: ${aiMode()}, ${opts.useTestAccount ? "logging in with the test account" : "without logging in"}, ${freshInstall ? "fresh install" : "reuse app state"})`,
      {
        status: "RUNNING",
        startedAt: new Date(),
        total: MAX_STEPS,
      },
    );
    const mod = await db.module.findUniqueOrThrow({ where: { id: moduleId } });
    const dir = runDir(runId);
    await mkdir(dir, { recursive: true });

    // Fail fast: login / go-to screens behind auth need Test data or the run stops on Welcome.
    const pathCheck = parsePath(mod.targetPath);
    const pathNeedsAccount = pathNeedsTestAccount(pathCheck.steps);
    if (opts.useTestAccount && pathNeedsAccount && !hasLoginCredentials(mod.testData)) {
      throw new Error(
        "Screen path needs a test account. Open Setup → Story, add email: and password: lines, Save, then re-run.",
      );
    }
    const earlyCorpus = combineStoryCorpus(mod);
    const earlyJourneys = mod.targetPath.trim() ? [] : inferStoryJourneys(earlyCorpus.story || mod.story, earlyCorpus.acceptanceCriteria || mod.acceptanceCriteria);
    if (opts.useTestAccount && earlyJourneys.some((journey) => journey !== "forgot-password") && !hasLoginCredentials(mod.testData)) {
      throw new Error(
        "These stories need a test account for login or logout. Open Setup → Story, add email: and password: lines, Save, then re-run.",
      );
    }

    let device: MobileDevice;
    let pkg: string;
    let buildName: string;
    if (ios) {
      const appPath = iosAppPath(moduleId);
      if (!mod.iosBundleId || !appPath) throw new Error("Upload an iOS simulator build (.zip of the .app) in Setup before running the iOS agent.");
      pkg = mod.iosBundleId;
      buildName = `${mod.iosName} · ${pkg} v${mod.iosVersion}`;
      const executable = path.basename(appPath, ".app");
      device = await ensureIosDevice({ bundleId: pkg, executable: await iosExecutable(appPath, executable), appPath }, (m) => note(m));
    } else {
      const apk = apkPath(moduleId);
      if (!mod.apkPackage || !existsSync(apk)) throw new Error("Upload an APK in Setup before running the mobile agent.");
      pkg = mod.apkPackage;
      buildName = `${mod.apkName} · ${pkg} v${mod.apkVersion}`;
      device = new AndroidApp(await ensureDevice((m) => note(m)), { pkg, activity: mod.apkActivity, apk });
    }
    const deviceName = await device.describe();
    await note(`Device: ${deviceName}`);

    await device.prepare();
    await note(freshInstall ? `Installing ${buildName} (fresh — clears login / app data)` : `Updating ${buildName} (keeping app data / login if present)`);
    await device.install(!freshInstall);
    if (freshInstall) {
      await device.resetApp(); // wipe data — same as a clean install
    } else {
      await note("Skipped data reset — continuing from existing app state (e.g. already on Home logged in)");
    }
    await device.clearLogs();
    const density = await device.density();

    const found: Found[] = [];
    const pathSoFar: string[] = [
      freshInstall ? "Install the build and open the app (fresh install)" : "Open the app (reuse install / keep login)",
    ];

    // ----- launch & cold start -----
    const startMs = await device.launch();
    await note(`App launched${startMs ? `, cold start ${startMs} ms` : ""}`);
    await sleep(3000);

    // ----- where this module's screen is: story keywords, and QA's optional path -----
    const corpus = combineStoryCorpus(mod);
    const storyText = corpus.story || mod.story;
    const criteriaText = corpus.acceptanceCriteria || mod.acceptanceCriteria;
    const keywords = storyKeywords(storyText, criteriaText);
    if (corpus.titles.length > 1) await note(`Stories in this run: ${corpus.titles.join(", ")}`);
    if (keywords.length) await note(`Story keywords (tapped first): ${keywords.join(", ")}`);
    const { steps: pathSteps, errors: pathErrors } = parsePath(mod.targetPath);
    const storyPlan = pathSteps.length ? null : buildStoryPlan(storyText, criteriaText);
    const storyJourneys = storyPlan?.journeys ?? [];
    const storyActions = pathSteps.length ? [] : actionableStorySteps(extractStoryActions(storyText, criteriaText)).filter((action) => !storyPlan?.expect.dialogText.some((line) => line.toLowerCase() === action.text.toLowerCase())).filter((action) => action.surface !== "web");
    // A story with journeys or steps is tested as written; the run does not wander the rest of the app.
    // Every screen story in the run gets its subject tested (several uploaded stories run one after another).
    const subjectScreens = (storyPlan?.subjectScreens ?? []).slice(0, 5);
    const focusedStoryRun = !pathSteps.length && (storyJourneys.length > 0 || storyActions.length > 0 || subjectScreens.length > 0);
    /** Login / logout stories stay on those flows; other stories may move between the screens they name. */
    const authOnlyStory = storyJourneys.length > 0 && subjectScreens.length === 0;
    if (!pathSteps.length && !storyText.trim() && !criteriaText.trim()) {
      await note("This module has no story saved (Setup → Story is empty), so the run only explores the app. Upload the story on this module, then run again.");
    } else if (corpus.titles.length === 1) {
      await note(`Story in this run: ${corpus.titles[0]}`);
    }
    if (storyPlan?.subjects.length) {
      await note(
        `Story subject: ${storyPlan.subjects.join(", ")}. It is tested end to end; other screens the story names are only opened to check navigation.`,
      );
    }
    if (storyActions.length) await note(`Story steps to follow: ${storyActions.map((action) => action.kind === "tap" && action.expect ? `tap "${action.text}" → "${action.expect}"` : `${action.kind} "${action.text}"`).join("; ")}`);
    if (storyPlan) {
      await note(`No screen path. Stories imply journey checks: ${storyJourneys.join(", ") || "none"}`);
      if (storyPlan.checks.length) await note(`Story checks from the uploaded text: ${storyPlan.checks.join(", ")}`);
      for (const line of storyPlan.qualityNotes) {
        await note(`Story text needs a fix: ${line}`);
        found.push({
          title: line.slice(0, 180),
          severity: "MINOR",
          category: "Story",
          expected: "Story text that can be tested as written",
          actual: line,
          confidence: 80,
          reasoning: "The uploaded story looks incomplete or inconsistent. The run still tested the headings and the points that were clear.",
          path: ["Read the uploaded stories"],
        });
      }
      for (const line of storyPlan.unexercised) await note(`Story condition not exercised: ${line}`);
    }
    for (const e of pathErrors) await note(`Path: ${e}`);
    const pctx = { device, pkg, testData: opts.useTestAccount ? mod.testData : "", runId };
    let baseRoute: string[] = []; // replayed after every fresh start
    let target: { title: string; from: string; hits: number } | null = null;
    let reachedByPath = false;
    /** When QA set a Screen path, follow it strictly — do not wander the app if it fails. */
    let pathBlocked = false;
    const forms = new Map<string, FormScreen>();
    /** Destination / path screens for functional checks (even without form fields). */
    const underTest = new Map<string, ScreenUnderTest>();
    const rememberScreen = (title: string, stepsToHere: typeof pathSteps, route: string[] = ["@path"]) => {
      if (!title || underTest.has(title)) return;
      underTest.set(title, { title, route, pathSteps: stepsToHere });
      void note(`Screen under test: "${title}"`);
    };
    /** Collect form screens along the whole path (intermediate steps too), not only the final go-to. */
    const rememberPathForm = (title: string, stepsToHere: typeof pathSteps, nodes: { editable: boolean; password?: boolean }[]) => {
      if (!nodes.some((n) => n.editable)) return;
      // Skip pure login walls — path login is handled separately.
      const onlyPassword = nodes.filter((n) => n.editable).every((n) => n.password);
      if (onlyPassword) return;
      if (forms.has(title)) return;
      forms.set(title, { title, route: ["@path"], pathSteps: stepsToHere });
      void note(`Form found on path: "${title}" (${stepsToHere.length} step(s))`);
    };
    const authFlowResults: AuthFlowResult[] = [];
    /**
     * One story phase (checks, steps, a journey). If it throws, the run records why and goes on to the
     * next phase instead of failing and losing every result so far. Results are saved after each phase.
     */
    const storyPhase = async <T extends { results: unknown[] },>(name: string, fn: () => Promise<T>): Promise<T | null> => {
      let value: T | null = null;
      try {
        value = await fn();
        return value;
      } catch (err) {
        if (isRunStoppedError(err)) throw err;
        const why = (err as Error).message;
        console.error(`[run-mobile-agent] ${name}`, err);
        await note(`${name} stopped early (QA Lens error, not an app bug): ${why}`);
        authFlowResults.push({
          id: `story-error-${authFlowResults.length + 1}`,
          screen: name,
          title: `${name} could not finish`,
          status: "SKIP",
          expected: `${name} runs to the end`,
          actual: `QA Lens error: ${why}`,
        });
        await device.hideKeyboard().catch(() => {});
        return null;
      } finally {
        // The caller adds this phase's rows after it returns; save them now too, so a later crash keeps them.
        const sofar = [...authFlowResults, ...((value?.results ?? []) as AuthFlowResult[])];
        await note(`${name}: ${sofar.length} result(s) saved so far`, { results: sofar as TestResult[] });
      }
    };
    /** A story that starts logged in ("User is logged in") logs in first when the app is on a login screen. */
    let storyLoginDone = false;
    const startLoggedIn = async () => {
      if (storyLoginDone) return;
      storyLoginDone = true;
      const needsLogin = /\b(?:is|are|be|being|stays?)\s+(?:logged|signed)[- ]in\b|\b(?:after|once)\s+(?:logging|signing)\s+in\b|\b(?:logged|signed)[- ]in\s+users?\b/i.test(`${storyText}\n${criteriaText}`);
      if (!authOnlyStory && needsLogin) {
        const onLogin = (await device.nodes()).some((n) => n.pkg === pkg && n.password);
        if (onLogin) {
          if (!hasLoginCredentials(mod.testData)) {
            await note("The story starts logged in, but Test data has no email: / password: lines, so the steps run from the login screen");
          } else {
            const login = await loginHere(pctx);
            await note(login.ok ? "Logged in with the test account: the story starts logged in" : `Could not log in first: ${login.why}`);
            await sleep(2500);
          }
        }
      }
    };
    /** The story's steps, from its subject screen. */
    const walkStory = async () => {
      await startLoggedIn();
      if (subjectScreens.length) {
        const reached = await runPath(pctx, [{ kind: "reach", text: subjectScreens[0] }]);
        if (!reached.ok) await note(`Could not open the story subject "${subjectScreens[0]}" first: ${reached.why ?? "not found"}`);
      }
      return walkMobileStory({ ...pctx, dir, screenTitle, note: (line) => note(line) }, storyActions, {
        stayLocal: authOnlyStory,
        subjects: storyPlan?.subjects ?? [],
      });
    };
    /**
     * The subject screen gets the full screen and form checks (cards, toggles, search, fields), one level deep.
     * Screens it links to are opened and closed again, not tested in depth.
     */
    const subjectSuite = async () => {
      const screensHere: ScreenUnderTest[] = [];
      const formsHere: FormScreen[] = [];
      if (authOnlyStory) return { screens: screensHere, forms: formsHere };
      await startLoggedIn();
      for (const subject of subjectScreens) {
        const steps = [{ kind: "reach" as const, text: subject }];
        const reached = await runPath(pctx, steps);
        const nodes = (await device.nodes()).filter((n) => n.pkg === pkg);
        if (!reached.ok) {
          await note(`Functional testing: could not open the story subject "${subject}": ${reached.why ?? "not found"}`);
          continue;
        }
        const title = screenTitle(nodes);
        const entry = { title, route: ["@path"], pathSteps: steps };
        screensHere.push(entry);
        if (nodes.some((n) => n.editable && !n.password)) formsHere.push(entry);
        await note(`Functional testing: the story subject "${subject}" (screen "${title}") gets the full screen checks`);
      }
      return { screens: screensHere, forms: formsHere };
    };
    const followPath = async () => {
      if (!pathSteps.length) return false;
      const r = await runPath(pctx, pathSteps, {
        onAfterStep: async ({ index, nodes }) => {
          const title = screenTitle(nodes);
          rememberPathForm(title, pathSteps.slice(0, index + 1), nodes);
          // Last path step is always a screen under test (Home, Profile, …).
          if (index === pathSteps.length - 1) rememberScreen(title, pathSteps.slice(0, index + 1));
        },
        onFlowResults: (rows) => {
          authFlowResults.push(...rows);
        },
        flowCtx: { dir, screenTitle, note: (l) => note(l) },
      });
      if (!r.ok) {
        await note(
          `Path step ${r.step} (${describeStep(pathSteps[r.step - 1])}) failed: ${r.why}. Screen path was set — not exploring the rest of the app.`,
        );
        // Path miss: do NOT promote the failure screen for functional / rest-of-app checks.
        // Clear anything remembered on earlier steps of this failed attempt.
        underTest.clear();
        forms.clear();
        return false;
      }
      return true;
    };
    if (pathSteps.length) {
      if (await followPath()) {
        baseRoute = ["@path"];
        reachedByPath = true;
        pathSoFar.push(...pathSteps.map(describeStep));
        await note(`Followed the path (${pathSteps.length} steps) — staying on this screen (no free explore)`);
        try {
          const nodes = (await device.nodes()).filter((n) => n.pkg === pkg);
          rememberScreen(screenTitle(nodes), pathSteps);
        } catch {
          /* ignore */
        }
      } else {
        pathBlocked = true;
      }
    }

    // ----- exploration -----
    if (focusedStoryRun) {
      await note(
        authOnlyStory
          ? "No screen path. Login or logout stories stay on those flows and do not explore other screens."
          : "No screen path. The run follows the story's steps and does not explore other screens.",
      );
    }
    const screens = new Map<string, { reviewed: boolean }>();
    let lastStepFile: string | undefined;
    let relaunches = 0;
    let lastAction = "Open the app";
    let idleBacks = 0;
    let overlays = 0;
    const triedByTitle = new Map<string, Set<string>>();
    // How each screen was first reached from a fresh launch (taps only), for the functional tests.
    let route: string[] = [...baseRoute];
    let routeTyped = false;
    let pendingLogin = false; // the last tap submitted a login form with the test account
    /** After a relaunch: back to the start of the explored area (the path's end, if there is one). */
    const restartAt = async () => {
      pathSoFar.splice(1);
      route = [];
      routeTyped = false;
      pendingLogin = false;
      if (baseRoute.length && (await followPath())) {
        route = [...baseRoute];
        pathSoFar.push(...pathSteps.map(describeStep));
      }
    };
    // Untried elements left on each screen when it was last seen: if exploring gets stuck (e.g. after
    // logging in there is no way back), the app is restarted fresh to try them.
    const untried = new Map<string, number>();
    let restarts = 0;
    const leadsTo = new Map<string, string>(); // "title|element key" → title of the screen it opened
    let lastPick: string | null = null;

    if (focusedStoryRun) {
      const fg = await device.foreground();
      const { png, all, stable } = await captureStable(device);
      if (!stable) await note("Screen kept changing; captured anyway");
      const file = "step-01.png";
      await writeFile(path.join(dir, file), png);
      lastStepFile = file;
      const nodes = all.filter((x) => x.pkg === pkg);
      const title = screenTitle(nodes);
      const action = authOnlyStory ? "Open the app and stay on the login and logout flows" : "Open the app and follow the story";
      steps.push({
        n: 1,
        file,
        action,
        activity: fg.activity,
        screen: title,
        texts: nodes.filter((x) => x.text.trim()).map((x) => ({ t: x.text.trim(), b: x.bounds, ...(x.editable ? { edit: true } : {}) })),
        width: Math.max(...all.map((x) => x.bounds[2]), 0),
        density,
      });
      pathSoFar.push(action);
      lastAction = action;
      await note(`01  screen "${title}" → ${action}`, { completed: 1 });
    }

    for (let n = 1; !focusedStoryRun && n <= MAX_STEPS; n++) {
      await honourRunControl(runId);
      // Did the last action crash or freeze the app?
      let crash = await device.crashLog();
      const alive = await device.pid();
      const fg = await device.foreground();
      if (crash || (!alive && fg.pkg !== pkg)) {
        // The crash report is written a moment after the app dies; wait for it so it is not
        // attached to the next action instead.
        for (let i = 0; i < 4 && !crash; i++) {
          await sleep(1500);
          crash = await device.crashLog();
        }
        const excerpt = crashExcerpt(crash, pkg);
        found.push({
          title: `App crashes after: ${lastAction}`,
          severity: "BLOCKER",
          category: "Crash",
          expected: "The app keeps running",
          actual: excerpt ? `App crashed: ${firstLine(excerpt)}` : "The app process stopped and the app closed",
          confidence: excerpt ? 95 : 75,
          reasoning: excerpt ? `Fatal exception recorded in the ${device.platform} crash log.` : "The app process stopped without a crash report.",
          stepFile: lastStepFile,
          log: excerpt,
          path: [...pathSoFar],
        });
        await note(`CRASH after "${lastAction}"`);
        await device.clearLogs();
        if (++relaunches > 3) break;
        await device.launch();
        await sleep(SETTLE_MS);
        await restartAt();
        continue;
      }
      if (/not responding/i.test(fg.window) || /Application Not Responding/i.test(fg.window)) {
        found.push({
          title: `App freezes (ANR) after: ${lastAction}`,
          severity: "BLOCKER",
          category: "Performance",
          expected: "The app responds within 5 seconds",
          actual: "Android showed an 'App isn't responding' dialog",
          confidence: 90,
          reasoning: "Android raised an ANR for this app.",
          stepFile: lastStepFile,
          path: [...pathSoFar],
        });
        await device.pressEnter(); // dismiss with "Close app"/"Wait"
      }
      if (fg.pkg && fg.pkg !== pkg) {
        // Left the app (system dialog, browser, launcher). Go back, or relaunch.
        await note(`Outside the app (${fg.pkg}); going back`);
        await device.back();
        await sleep(1000);
        if ((await device.foreground()).pkg !== pkg) {
          if (++relaunches > 5) break;
          await device.launch();
          await sleep(SETTLE_MS);
          await restartAt();
        }
        continue;
      }

      // Capture the screen
      // Screenshot and UI tree must show the same moment: take the tree before and after the
      // screenshot and retry until they match (e.g. the splash screen is still animating).
      const { png, all, stable } = await captureStable(device);
      if (!stable) await note("Screen kept changing; captured anyway");
      const file = `step-${String(n).padStart(2, "0")}.png`;
      await writeFile(path.join(dir, file), png);
      lastStepFile = file;
      const nodes = all.filter((x) => x.pkg === pkg);

      // A keyboard tip, permission or system dialog covering the app: dismiss it, it is not the app's bug.
      const cover = coverage(all, all.filter((x) => x.pkg && x.pkg !== pkg && x.pkg !== "com.android.systemui"));
      if (cover.ratio > 0.25 && overlays < 5) {
        overlays++;
        await note(`Dismissed a popup from ${cover.pkg}`);
        await device.back();
        await sleep(1000);
        n--;
        continue;
      }
      const sig = screenSignature(nodes);
      const isNew = !screens.has(sig);
      if (isNew) screens.set(sig, { reviewed: false });
      const screen = screens.get(sig)!;
      const title = screenTitle(nodes);
      const hasPassword = nodes.some((x) => x.editable && x.password);
      // The test-account login went through: screens from here on are reached by "log in, then tap".
      if (pendingLogin && !hasPassword) {
        route = [...route.filter((r) => r.startsWith("@")), "@login"];
        routeTyped = false;
        await note(`Logged in with the test account; forms from here on are tested after logging in`);
      }
      pendingLogin = false;
      if (reachedByPath && !target) {
        target = { title, from: "the path", hits: Infinity };
        await note(`Target screen: "${title}" (end of the path)`);
        rememberScreen(title, pathSteps.length ? pathSteps : [], route.length ? [...route] : ["@path"]);
      } else if (target?.from !== "the path" && keywords.length) {
        // The screen that mentions the story most is the module's screen.
        const hits = keywordHits(nodes.map((x) => x.text).join(" "), keywords);
        if (hits >= Math.min(2, keywords.length) && hits > (target?.hits ?? 0)) {
          target = { title, from: "the story", hits };
          await note(`Target screen: "${title}" (${hits} story words on screen)`);
          rememberScreen(title, [], route.length ? [...route] : []);
        }
      }
      // A form reached by taps (and, at most, the test-account login) is safe to test again and again.
      if (!routeTyped && !forms.has(title) && nodes.some((x) => x.editable)) forms.set(title, { title, route: [...route] });

      // No rule-based "bugs" here: tap sizes, timings and layout guesses were mostly false positives.
      // Visual judgement is left to the AI review below; rules only report crashes, freezes and JS errors.

      // AI visual review of each new screen (Claude only)
      if (aiMode() === "live" && !screen.reviewed) {
        screen.reviewed = true;
        try {
          const findings = await reviewScreen(png, { app: mod.apkName, screen: title, story: storyText, criteria: criteriaText });
          for (const f of findings) found.push({ ...f, stepFile: file, path: [...pathSoFar] });
          if (findings.length) await note(`AI review of "${title}": ${findings.length} possible issue(s)`);
        } catch (err) {
          const msg = (err as Error).message || "";
          await note(
            /credit balance|too low|billing/i.test(msg)
              ? "AI review skipped: Anthropic API credits are empty. Add credits, or set AI_MODE=mock in .env."
              : `AI review skipped: ${msg}`,
          );
        }
      }

      // Screen path set: capture the destination (or failure spot) once, then stop — no free wander.
      if (reachedByPath || pathBlocked) {
        const action = reachedByPath
          ? "Arrived via screen path (staying here)"
          : "Screen path failed (stopped here — fix path / Test data and re-run)";
        steps.push({
          n,
          file,
          action,
          activity: fg.activity,
          screen: title,
          texts: nodes.filter((x) => x.text.trim()).map((x) => ({ t: x.text.trim(), b: x.bounds, ...(x.editable ? { edit: true } : {}) })),
          width: Math.max(...all.map((x) => x.bounds[2]), 0),
          density,
        });
        pathSoFar.push(action);
        lastAction = action;
        await note(`${String(n).padStart(2, "0")}  ${isNew ? "new screen" : "screen"} "${title}" → ${action}`, { completed: n });
        if (pathBlocked) {
          found.push({
            title: "Screen path could not be followed",
            severity: "CRITICAL",
            category: "Functional",
            expected: "The agent reaches the screen using the steps in Setup → Screen path",
            actual: log.filter((l) => /Path step .* failed/.test(l)).at(-1)?.replace(/^\d{2}:\d{2}:\d{2}\s+/, "") || "A path step failed",
            confidence: 95,
            reasoning: "A Screen path was set for this module, so the agent did not explore other screens after the failure.",
            stepFile: file,
            path: [...pathSoFar],
          });
        }
        break;
      }

      // Choose the next action
      // Tried elements are shared by every state of a screen (same title), so a date strip or a
      // selected tab does not look like a brand-new screen with everything untried.
      const triedHere = triedByTitle.get(title) ?? triedByTitle.set(title, new Set()).get(title)!;
      if (lastPick && lastPick !== `${title}|`) leadsTo.set(lastPick, title);
      const gateway = (x: UiNode) => {
        const to = leadsTo.get(`${title}|${key(x)}`);
        return !!to && to !== title && (untried.get(to) ?? 0) > 0;
      };
      const pick = chooseAction(nodes, triedHere, keywords) ?? (restarts > 0 ? nodes.find((x) => x.clickable && !x.editable && gateway(x)) : undefined);
      lastPick = pick && !pick.editable ? `${title}|${key(pick)}` : null;
      untried.set(title, candidatesLeft(nodes, triedHere) - (pick ? 1 : 0));
      let action: string;
      if (pick) {
        triedHere.add(key(pick));
        const [x, y] = center(pick);
        await device.tap(x, y);
        if (pick.editable) {
          const value = sampleValue(pick, opts.useTestAccount ? mod.testData : "");
          routeTyped = true;
          await device.clearField();
          await device.type(value);
          await device.hideKeyboard();
          const secret = pick.password || PASSWORD_HINT.test(`${pick.text} ${pick.desc} ${pick.id}`) || /\bpin\b|otp|verification/i.test(`${pick.text} ${pick.desc} ${pick.id}`) || /•/.test(pick.text);
          action = `Type "${secret ? "•••••" : value}" into "${secret ? "Password field" : label(pick)}"`;
        } else {
          action = `Tap "${nameOf(pick, nodes)}"`;
          if (routeTyped && opts.useTestAccount && hasPassword) pendingLogin = true;
          // only named elements can be found again on replay; an unnamed icon could match anything
          if (pick.text || pick.desc) route.push(pick.text || pick.desc);
        }
      } else {
        await device.back();
        action = "Press Back (nothing new to try on this screen)";
        route.pop();
      }

      steps.push({
        n,
        file,
        action,
        activity: fg.activity,
        screen: title,
        // Text on screen before the action, for the Figma design compare
        texts: nodes.filter((x) => x.text.trim()).map((x) => ({ t: x.text.trim(), b: x.bounds, ...(x.editable ? { edit: true } : {}) })),
        width: Math.max(...all.map((x) => x.bounds[2]), 0),
        density,
      });
      pathSoFar.push(action);
      lastAction = action;
      await note(`${String(n).padStart(2, "0")}  ${isNew ? "new screen" : "screen"} "${title}" → ${action}`, { completed: n });
      await sleep(SETTLE_MS);

      // Stop early after several Back presses in a row: every reachable screen is explored.
      idleBacks = pick || isNew ? 0 : idleBacks + 1;
      if (idleBacks >= 4) {
        const left = [...untried.entries()].filter(([t, k]) => k > 0 && t !== title);
        if (left.length && restarts < 3) {
          restarts += 1;
          // Path / keep-login runs: never wipe mid-run — only cold-open the same install.
          const wipe = freshInstall && !pathSteps.length;
          await note(
            wipe
              ? `Stuck on "${title}"; restarting the app fresh to try ${left.map(([t]) => `"${t}"`).join(", ")} again`
              : `Stuck on "${title}"; reopening the app (keeping data) to try ${left.map(([t]) => `"${t}"`).join(", ")} again`,
          );
          if (wipe) await device.resetApp();
          await device.launch();
          await sleep(SETTLE_MS);
          await restartAt();
          idleBacks = 0;
          continue;
        }
        await note("Nothing new left to explore");
        break;
      }
    }

    // ----- functional tests: screen suite (destination) + form suite -----
    await honourRunControl(runId);
    // Path / keep-login: no data wipe between scenarios. Free explore + fresh install still wipes.
    // Path failed: never run functional on the rest of the app — fix the path and re-run.
    if (!doFunctional) {
      await note("Functional testing skipped (unticked on Run)");
    } else if (pathBlocked) {
      await note("Functional testing skipped: Screen path failed (fix the path / Test data and re-run — will not test other screens)");
      if (authFlowResults.length) {
        // Partial auth-flow checks before the failing step — still surface them.
        const passed = authFlowResults.filter((r) => r.status === "PASS").length;
        const failed = authFlowResults.filter((r) => r.status === "FAIL").length;
        await note(`Auth flow checks (before path failure): ${passed} passed, ${failed} failed, ${authFlowResults.length - passed - failed} skipped`, {
          results: authFlowResults as TestResult[],
        });
      }
    } else {
      if (target && !underTest.has(target.title)) {
        rememberScreen(
          target.title,
          pathSteps.length ? pathSteps : [],
          baseRoute.length ? [...baseRoute] : route.length ? [...route] : ["@path"],
        );
      }
      const formList = [...forms.values()].sort((a, b) => Number(b.title === target?.title) - Number(a.title === target?.title));
      const screenList = [...underTest.values()].sort((a, b) => Number(b.title === target?.title) - Number(a.title === target?.title));
      const lastStep = pathSteps[pathSteps.length - 1];
      // Auth flows own E2E — skip post probes. Custom that resolves to auth (type "Logout") too.
      // Custom area/action otherwise still runs full UI + functional on the destination.
      const customBuiltIn =
        lastStep?.kind === "flow" && lastStep.name === "confirm" && lastStep.target
          ? resolveBuiltInFromCustomTarget(lastStep.target)
          : null;
      const flowOwnsFunctional =
        !!lastStep &&
        lastStep.kind === "flow" &&
        (AUTH_OWNED_FLOWS.has(lastStep.name) || !!(customBuiltIn && AUTH_OWNED_FLOWS.has(customBuiltIn)));
      const subjectRun = focusedStoryRun && !flowOwnsFunctional ? await subjectSuite() : { screens: [] as ScreenUnderTest[], forms: [] as FormScreen[] };
      const screensForSuite = flowOwnsFunctional ? [] : focusedStoryRun ? subjectRun.screens : screenList;
      const formsForSuite = flowOwnsFunctional ? [] : focusedStoryRun ? subjectRun.forms : formList;
      if (focusedStoryRun) await note(authOnlyStory ? "Functional testing: login and logout story checks only — other screens are not opened" : "Functional testing: the story subject in depth; other screens are only opened to check navigation");
      if (flowOwnsFunctional) {
        const owned = customBuiltIn || (lastStep.kind === "flow" ? lastStep.name : "");
        await note(
          `Functional testing: auth journey "${owned}" only — not re-testing login wall or other screens after the flow`,
        );
      } else if (lastStep?.kind === "flow" && lastStep.name === "confirm") {
        await note(
          `Functional testing: custom flow "${lastStep.target || "destination"}" — UI/functional after the journey`,
        );
      } else if (lastStep?.kind === "flow" && lastStep.name === "area") {
        await note(
          `Functional testing: custom screen/area "${lastStep.target || "destination"}" — full UI/functional on that place`,
        );
      }
      if (!screensForSuite.length && !formsForSuite.length && !authFlowResults.length) {
        await note(
          pathSteps.length
            ? `Functional testing: no destination screen recorded along the path (ended on "${target?.title || "destination"}")`
            : "Functional testing: no screens or forms reached while exploring",
        );
      } else if (!flowOwnsFunctional && !formsForSuite.length && screensForSuite.length) {
        await note(`Functional testing: screen checks on ${screensForSuite.length} screen(s) (no form fields found)`);
      }
      if (authFlowResults.length) {
        await note(`Auth flow: ${authFlowResults.length} check(s) from path flow step(s)`);
      }
      const keepSession = pathSteps.length > 0 || !freshInstall;
      if ((screensForSuite.length || formsForSuite.length) && keepSession) {
        await note("Functional testing: keeping app data / login (no mid-run reinstall)");
      }
      const results =
        screensForSuite.length || formsForSuite.length
          ? await runFunctionalTests(
              { forms: formsForSuite, screens: screensForSuite },
              {
                pathSteps,
                login: () => loginHere(pctx),
                device,
                pkg,
                dir,
                testData: mod.testData,
                useTestAccount: opts.useTestAccount,
                dangerous: DANGEROUS,
                screenTitle,
                note: (l) => note(l),
                resetBetweenTests: !keepSession,
                story: storyText,
                acceptanceCriteria: criteriaText,
              },
            )
          : { results: [] as TestResult[], findings: [] as typeof found };
      for (const f of results.findings) found.push(f);
      let storyObserved = "";
      if (!pathSteps.length && storyPlan?.checks.length) {
        await note("Story checks: login screen UI and validations from the uploaded stories");
        const storyRun = (await storyPhase("Story checks", () =>
          runMobileStoryChecks({ ...pctx, dir, screenTitle, note: (line) => note(line) }, storyPlan),
        )) ?? { results: [] as TestResult[], observed: "" };
        storyObserved = storyRun.observed;
        authFlowResults.push(...storyRun.results);
        for (const row of storyRun.results) {
          if (row.status !== "FAIL") continue;
          found.push({
            title: `${row.screen}: ${row.title} — ${row.actual}`.slice(0, 180),
            severity: "MAJOR",
            category: "Functional",
            expected: row.expected,
            actual: row.actual,
            confidence: 75,
            reasoning: "The uploaded stories describe this check, and no Screen path was set.",
            stepFile: row.file,
            path: ["No screen path", row.title],
          });
        }
      }
      if (!pathSteps.length && storyActions.length) {
        const walked = (await storyPhase("Story steps", () =>
          walkStory(),
        )) ?? { results: [] as TestResult[], observed: "" };
        storyObserved = `${storyObserved}\n${walked.observed}`;
        authFlowResults.push(...walked.results);
        for (const row of walked.results) {
          if (row.status !== "FAIL") continue;
          found.push({
            title: `${row.screen}: ${row.title} — ${row.actual}`.slice(0, 180),
            severity: "MAJOR",
            category: "Functional",
            expected: row.expected,
            actual: row.actual,
            confidence: 75,
            reasoning: "The uploaded story says to check or open this point, and no Screen path was set.",
            stepFile: row.file,
            path: ["No screen path", row.title],
          });
        }
      }
      if (!pathSteps.length && storyJourneys.length) {
        const loginAlreadyPassed = [...results.results, ...authFlowResults].some((row) => /log in with the test account|login with test account/i.test(row.title) && row.status === "PASS");
        for (const journey of storyJourneys) {
          await honourRunControl(runId);
          const runName = journey === "login-logout" && loginAlreadyPassed ? "logout" : journey;
          if (journey === "login" && loginAlreadyPassed) {
            await note("Story journey login: valid login already passed in functional checks");
            continue;
          }
          await note(`Story journey: ${runName} (no screen path — minimum end-to-end from the stories)`);
          const { runAuthFlow } = await import("./auth-flow");
          const flow = (await storyPhase(`Story journey ${runName}`, () => runAuthFlow(pctx, runName, { dir, screenTitle, note: (line) => note(line), expect: storyPlan?.expect }))) ?? {
            ok: false as const,
            why: "QA Lens error during the journey",
            results: [] as AuthFlowResult[],
          };
          authFlowResults.push(...flow.results);
          for (const row of flow.results) {
            if (row.status !== "FAIL") continue;
            found.push({
              title: `${row.screen}: ${row.title} — ${row.actual}`.slice(0, 180),
              severity: "MAJOR",
              category: "Functional",
              expected: row.expected,
              actual: row.actual,
              confidence: 75,
              reasoning: "The uploaded stories describe this journey, and no Screen path was set, so the run checked the minimum end-to-end flow.",
              stepFile: row.file,
              path: [`Story journey ${runName}`],
            });
          }
          if (!flow.ok) await note(`Story journey ${runName} did not finish: ${flow.why}`);
        }
      }
      if (!pathSteps.length && storyPlan) {
        const ran = [...authFlowResults, ...results.results].map((row) => `${row.id} ${row.title} ${row.status}`).join("\n");
        const observed = [
          storyObserved,
          ...steps.flatMap((step) => step.texts?.map((text) => text.t) ?? []),
          ...authFlowResults.map((row) => `${row.title} ${row.expected} ${row.actual}`),
          ...results.results.map((row) => `${row.title} ${row.expected} ${row.actual}`),
        ].join("\n");
        for (const claim of storyPlan.messages) {
          const outcome = storyClaimOutcome(claim, observed, ran);
          if (outcome === "seen") continue;
          if (outcome === "not-run") {
            await note(`Story message not exercised: "${claim}"`);
            continue;
          }
          found.push({
            title: `Story expects "${claim}", and the matching check did not show it`,
            severity: "MAJOR",
            category: "Functional",
            expected: claim,
            actual: "The matching check ran, and the app did not show this wording",
            confidence: 65,
            reasoning: "The story names this message. If the app uses different wording, the story and the app do not match.",
            path: ["Read the uploaded stories", "Run the matching login, validation, or logout check"],
          });
        }
      }
      const merged: TestResult[] = [...authFlowResults, ...results.results];
      const passed = merged.filter((r) => r.status === "PASS").length;
      const failed = merged.filter((r) => r.status === "FAIL").length;
      await note(`Functional tests: ${passed} passed, ${failed} failed, ${merged.length - passed - failed} skipped`, {
        results: merged,
      });
    }

    if (!pathSteps.length && !doFunctional && storyPlan?.checks.length) {
      await note("Story checks: login screen UI and validations from the uploaded stories");
      const storyRun = (await storyPhase("Story checks", () =>
        runMobileStoryChecks({ ...pctx, dir, screenTitle, note: (line) => note(line) }, storyPlan),
      )) ?? { results: [] as TestResult[], observed: "" };
      authFlowResults.push(...storyRun.results);
      for (const row of storyRun.results) {
        if (row.status !== "FAIL") continue;
        found.push({
          title: `${row.screen}: ${row.title} — ${row.actual}`.slice(0, 180),
          severity: "MAJOR",
          category: "Functional",
          expected: row.expected,
          actual: row.actual,
          confidence: 75,
          reasoning: "The uploaded stories describe this check, and no Screen path was set.",
          stepFile: row.file,
          path: ["No screen path", row.title],
        });
      }
    }
    if (!pathSteps.length && !doFunctional && storyActions.length) {
      const walked = (await storyPhase("Story steps", () =>
        walkStory(),
      )) ?? { results: [] as TestResult[], observed: "" };
      authFlowResults.push(...walked.results);
    }
    if (!pathSteps.length && storyJourneys.length && !doFunctional) {
      for (const journey of storyJourneys) {
        await honourRunControl(runId);
        await note(`Story journey: ${journey} (no screen path — minimum end-to-end from the stories)`);
        const { runAuthFlow } = await import("./auth-flow");
        const flow = (await storyPhase(`Story journey ${journey}`, () => runAuthFlow(pctx, journey, { dir, screenTitle, note: (line) => note(line), expect: storyPlan?.expect }))) ?? {
          ok: false as const,
          why: "QA Lens error during the journey",
          results: [] as AuthFlowResult[],
        };
        authFlowResults.push(...flow.results);
        for (const row of flow.results) {
          if (row.status !== "FAIL") continue;
          found.push({
            title: `${row.screen}: ${row.title} — ${row.actual}`.slice(0, 180),
            severity: "MAJOR",
            category: "Functional",
            expected: row.expected,
            actual: row.actual,
            confidence: 75,
            reasoning: "The uploaded stories describe this journey, and no Screen path was set, so the run checked the minimum end-to-end flow.",
            stepFile: row.file,
            path: [`Story journey ${journey}`],
          });
        }
        if (!flow.ok) await note(`Story journey ${journey} did not finish: ${flow.why}`);
      }
      await note(`Story journey checks: ${authFlowResults.filter((row) => row.status === "PASS").length} passed, ${authFlowResults.filter((row) => row.status === "FAIL").length} failed`, {
        results: authFlowResults as TestResult[],
      });
    }

    // ----- errors written to the log while exploring -----
    const errors = jsErrors(await device.errorLog().catch(() => ""));
    for (const e of errors.slice(0, 5)) {
      found.push({
        title: `JavaScript error: ${e.slice(0, 90)}`,
        severity: "MAJOR",
        category: "Functional",
        expected: "No runtime errors while using the app",
        actual: e.slice(0, 400),
        confidence: 60,
        reasoning: "Logged at error level by React Native during exploration. Some are handled errors; check whether the user sees a problem.",
        log: e,
        path: ["Install the build and open the app (fresh install)", "Explore the screens listed in the run"],
      });
    }

    // ----- save issues -----
    // A new run replaces the previous runs' unreviewed issues; confirmed and false-positive ones stay.
    const replaced = await db.issue.deleteMany({ where: { moduleId, status: "OPEN", runId: { not: runId }, run: { agent: ios ? "iOS" : "Mobile" } } });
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
          surface: "App",
          expected: f.expected,
          actual: f.actual,
          steps: f.path.slice(-10),
          evidence: {
            type: "mobile",
            screenshot: f.stepFile ? runFileUrl(runId, f.stepFile) : null,
            log: f.log?.slice(0, 4000) ?? null,
            device: deviceName,
            build: buildName,
          },
          confidence: Math.max(0, Math.min(100, Math.round(f.confidence))),
          reasoning: f.reasoning,
        },
      });
    }
    await note(`Done: ${steps.length} steps, ${screens.size} screens, ${found.length} issues`, {
      status: "DONE",
      finishedAt: new Date(),
      total: steps.length || MAX_STEPS,
      completed: steps.length || MAX_STEPS,
    });
  } catch (err) {
    if (isRunStoppedError(err)) {
      console.log(`[run-mobile-agent] ${runId} stopped by user`);
      log.push(`${new Date().toISOString().slice(11, 19)}  Stopped by you`);
      await db.run.update({
        where: { id: runId },
        data: { status: "CANCELLED", error: "Stopped by you", finishedAt: new Date(), log: log.join("\n"), steps },
      });
      return;
    }
    console.error("[run-mobile-agent]", err);
    try {
      await note(`Failed: ${(err as Error).message}`, { status: "FAILED", error: (err as Error).message, finishedAt: new Date() });
    } catch (e) {
      if (!isRunStoppedError(e)) throw e;
    }
  }
}

// ---------- helpers ----------

async function captureStable(device: MobileDevice) {
  let before = await device.nodes();
  for (let i = 0; i < 5; i++) {
    const png = await device.screenshot();
    const after = await device.nodes();
    if (textsOf(before) === textsOf(after)) return { png, all: after, stable: true };
    before = after;
    await sleep(1000);
  }
  return { png: await device.screenshot(), all: before, stable: false };
}
const textsOf = (nodes: UiNode[]) => nodes.map((n) => `${n.text}|${n.desc}|${n.bounds[1]}`).join("\n");

/** CFBundleExecutable names the process and its crash reports; usually the .app name. */
async function iosExecutable(appPath: string, fallback: string) {
  const { stdout } = await promisify(execFile)("plutil", ["-extract", "CFBundleExecutable", "raw", path.join(appPath, "Info.plist")]).catch(() => ({ stdout: fallback }));
  return stdout.trim() || fallback;
}

// Fields are keyed without their text, so a field changes identity only when it moves.
// Fields are keyed by position (their text changes when typed into); labelled elements by label, so the
// same button is not tapped again after a re-layout; unlabelled ones by position.
const key = (x: UiNode) =>
  x.editable
    ? `edit|${x.id}|${x.bounds.join(",")}`
    : x.text || x.desc
      ? `${x.id}|${x.text}|${x.desc}`
      : `${x.id}|${x.cls}|${x.bounds.join(",")}`;

/** Share of the screen covered by elements from other apps, and which app. */
function coverage(all: UiNode[], foreign: UiNode[]) {
  if (!foreign.length) return { ratio: 0, pkg: "" };
  const [x1, y1, x2, y2] = foreign.reduce(
    (b, n) => [Math.min(b[0], n.bounds[0]), Math.min(b[1], n.bounds[1]), Math.max(b[2], n.bounds[2]), Math.max(b[3], n.bounds[3])],
    [Infinity, Infinity, 0, 0],
  );
  const screen = Math.max(...all.map((n) => n.bounds[2])) * Math.max(...all.map((n) => n.bounds[3])) || 1;
  return { ratio: ((x2 - x1) * (y2 - y1)) / screen, pkg: foreign[0].pkg };
}
const sizeOk = (x: UiNode) => x.bounds[2] > x.bounds[0] && x.bounds[3] > x.bounds[1];

function screenSignature(nodes: UiNode[]) {
  // Structure + labels, ignoring values typed into fields, so the same screen matches itself.
  const parts = nodes.filter((x) => !x.editable).map((x) => `${x.cls.split(".").pop()}:${x.id}:${x.desc}:${x.clickable ? x.text : ""}`);
  // The heading too: onboarding pages and wizard steps share the same "Next" button but differ in title.
  parts.push(`title:${screenTitle(nodes)}`);
  return createHash("sha1").update(parts.join("\n")).digest("hex").slice(0, 12);
}

export function screenTitle(nodes: UiNode[]) {
  // Prefer plain text over buttons: a toolbar's "Back" or "Skip" is not the screen's name.
  const texts = nodes.filter((x) => x.text && x.text.length < 40 && !x.editable).sort((a, b) => a.bounds[1] - b.bounds[1]);
  return texts.find((x) => !x.clickable)?.text ?? texts[0]?.text ?? texts.find(Boolean)?.desc ?? "Untitled screen";
}

function chooseAction(nodes: UiNode[], tried: Set<string>, keywords: string[] = []): UiNode | undefined {
  const candidates = nodes.filter(
    (x) => (x.clickable || x.editable) && sizeOk(x) && !tried.has(key(x)) && !DANGEROUS.test(`${x.text} ${x.desc} ${x.id}`),
  );
  // Fill fields first (so forms can be submitted), then tap labelled buttons top to bottom.
  return (
    candidates.find((x) => x.editable && !x.text) ??
    candidates.find((x) => x.editable) ??
    // Buttons that mention the story come first (e.g. "Wishlist" for a wishlist story), then named ones top to bottom.
    candidates
      .filter((x) => !x.editable)
      .sort(
        (a, b) =>
          keywordHits(`${b.text} ${b.desc}`, keywords) - keywordHits(`${a.text} ${a.desc}`, keywords) ||
          Number(!(b.text || b.desc)) - Number(!(a.text || a.desc)) ||
          a.bounds[1] - b.bounds[1],
      )[0]
  );
}

function candidatesLeft(nodes: UiNode[], tried: Set<string>) {
  return nodes.filter((x) => (x.clickable || x.editable) && sizeOk(x) && !tried.has(key(x)) && !DANGEROUS.test(`${x.text} ${x.desc} ${x.id}`)).length;
}

/** A readable name for a tapped element: its own label, else the text shown inside it (list rows, cards). */
function nameOf(x: UiNode, nodes: UiNode[]) {
  if (x.text || x.desc) return label(x);
  const inside = nodes.find((n) => n !== x && n.text && n.bounds[0] >= x.bounds[0] && n.bounds[1] >= x.bounds[1] && n.bounds[2] <= x.bounds[2] && n.bounds[3] <= x.bounds[3]);
  return inside ? inside.text.slice(0, 60) : label(x).replace(/^XCUIElementType/, "");
}

function sampleValue(field: UiNode, testData: string) {
  const hint = `${field.text} ${field.desc} ${field.id}`.toLowerCase();
  const fromData = (re: RegExp) => testData.match(re)?.[1];
  if (EMAIL_HINT.test(hint)) return fromData(/([\w.+-]+@[\w-]+\.[\w.]+)/) ?? "qa.test@example.com";
  if (/phone|mobile|number|contact/.test(hint)) return fromData(/\b(\d{10})\b/) ?? "9876543210";
  if (/pin ?code|postal|zip/.test(hint)) return "110001";
  if (/otp|code|\bpin\b/.test(hint)) return fromData(/otp\s*[:=]\s*(\d+)/i) ?? "123456";
  if (PASSWORD_HINT.test(hint)) return fromData(/password\s*[:=]\s*(\S+)/i) ?? "WrongPass9x";
  if (/name/.test(hint)) return "QA Tester";
  if (/search/.test(hint)) return "test";
  return "QA test";
}

function crashExcerpt(log: string, pkg: string) {
  if (!log) return "";
  const lines = log.split("\n");
  const start = lines.findIndex((l) => /FATAL EXCEPTION|AndroidRuntime/.test(l));
  const slice = lines.slice(Math.max(0, start), Math.max(0, start) + 25).join("\n");
  return slice.includes(pkg) || slice ? slice : "";
}

const firstLine = (s: string) =>
  (s.split("\n").find((l) => /Exception|Error:/.test(l)) ?? s.split("\n")[0]).replace(/^[EWID]\/\S+\s*\(\s*\d+\):\s*/, "").slice(0, 160);

function jsErrors(log: string) {
  const seen = new Set<string>();
  for (const l of log.split("\n")) {
    // Android logcat: "E/ReactNativeJS( 123): msg"; iOS unified log: "… [com.facebook.react.log:javascript] msg"
    const m = l.match(/^E\/ReactNativeJS\(\s*\d+\):\s*(.+)$/) ?? l.match(/(?:react\.log:javascript\]|\[javascript\])\s*(.+)$/);
    if (m && m[1].trim()) seen.add(m[1].trim());
  }
  return [...seen];
}
