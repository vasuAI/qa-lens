/**
 * Functional tests after explore / Screen path:
 * 1) Screen suite — destination/target checks (reach, content, bounded probes, story/AC).
 * 2) Form suite — validation / login / password when editable forms were found.
 *
 * Soft reopen when resetBetweenTests is false (path runs / Fresh install off).
 */
import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Severity } from "@prisma/client";
import { center, label, sleep, type MobileDevice, type UiNode } from "../src/lib/android";
import {
  describeStep,
  EMAIL_HINT,
  functionalProbeIntents,
  PASSWORD_HINT,
  type PathStep,
} from "../src/lib/flow";
import { runPath } from "./mobile-path";

export type FormScreen = {
  title: string;
  route: string[];
  /** When set, `@path` replays only these steps (e.g. stop at an intermediate form on a longer path). */
  pathSteps?: PathStep[];
};

/** Path / explore destination — tested even when it has no form fields. */
export type ScreenUnderTest = FormScreen;

export type TestResult = {
  id: string;
  screen: string;
  title: string;
  status: "PASS" | "FAIL" | "SKIP";
  expected: string;
  actual: string;
  file?: string;
};
export type FunctionalFinding = {
  title: string;
  severity: Severity;
  category: string;
  expected: string;
  actual: string;
  confidence: number;
  reasoning: string;
  stepFile?: string;
  path: string[];
};

type Ctx = {
  pathSteps: PathStep[];
  login: () => Promise<{ ok: boolean; why?: string }>;
  device: MobileDevice;
  pkg: string;
  dir: string;
  testData: string;
  useTestAccount: boolean;
  dangerous: RegExp;
  screenTitle: (nodes: UiNode[]) => string;
  note: (line: string) => Promise<void>;
  resetBetweenTests?: boolean;
  story?: string;
  acceptanceCriteria?: string;
};

const SUBMIT =
  /^(log ?in|sign ?in|send( code| link| otp)?|get otp|submit|continue|next|register|sign ?up|create account|reset( password)?|verify|(save|update|done)\b.*)$/i;
const WRONG_PASSWORD = "WrongPass9x";
const BAD_EMAIL = "qa.test";
const SUCCESS = /\b(saved|success(fully)?|updated|sent|submitted|thank you|done|added|applied)\b/i;
const CONTENT_PROBE_BUDGET = 3;
const FIELD_PROBE_BUDGET = 3;

const fingerprint = (nodes: UiNode[]) =>
  nodes
    .filter((n) => !n.editable && (n.text || n.desc))
    .map((n) => `${(n.text || n.desc).trim()}|${n.bounds[1]}`)
    .sort()
    .slice(0, 40)
    .join("\n");

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

export async function runFunctionalTests(
  input: { forms: FormScreen[]; screens: ScreenUnderTest[] } | FormScreen[],
  ctx: Ctx,
) {
  const forms = Array.isArray(input) ? input : input.forms;
  const screens = Array.isArray(input) ? [] : input.screens;
  const results: TestResult[] = [];
  const findings: FunctionalFinding[] = [];
  let shot = 0;

  const fromData = (re: RegExp) => ctx.testData.match(re)?.[1];
  const account = ctx.useTestAccount
    ? { email: fromData(/([\w.+-]+@[\w-]+\.[\w.]+)/), password: fromData(/password\s*[:=]\s*(\S+)/i) }
    : { email: undefined, password: undefined };

  const wipe = ctx.resetBetweenTests !== false;

  async function stable(): Promise<UiNode[]> {
    let prev = "";
    for (let i = 0; i < 6; i++) {
      const nodes = (await ctx.device.nodes()).filter((n) => n.pkg === ctx.pkg);
      const sig = nodes.map((n) => `${n.text}|${n.bounds[1]}`).join("\n");
      if (sig === prev) return nodes;
      prev = sig;
      await sleep(800);
    }
    return (await ctx.device.nodes()).filter((n) => n.pkg === ctx.pkg);
  }

  async function snap(): Promise<string> {
    const file = `fn-${String(++shot).padStart(2, "0")}.png`;
    await writeFile(path.join(ctx.dir, file), await ctx.device.screenshot());
    return file;
  }

  async function openOnce(screen: ScreenUnderTest, requireEditable: boolean): Promise<UiNode[] | null> {
    {
      const here = await stable();
      if (ctx.screenTitle(here) === screen.title && (!requireEditable || here.some((n) => n.editable))) return here;
    }

    if (wipe) {
      await ctx.device.resetApp();
      await ctx.device.launch();
      await sleep(3000);
    } else {
      const fg = await ctx.device.foreground();
      if (fg.pkg !== ctx.pkg) {
        await ctx.device.launch();
        await sleep(2000);
      }
    }

    for (const step of screen.route) {
      if (step === "@login") {
        if (!(await ctx.login()).ok) return null;
        await sleep(1500);
        continue;
      }
      if (step === "@path") {
        const steps = screen.pathSteps?.length ? screen.pathSteps : ctx.pathSteps;
        if (!(await runPath({ device: ctx.device, pkg: ctx.pkg, testData: ctx.testData }, steps)).ok) return null;
        continue;
      }
      const nodes = await stable();
      const target = nodes.find((n) => n.text === step || n.desc === step) ?? nodes.find((n) => label(n) === step);
      if (!target) return null;
      const [x, y] = center(target);
      await ctx.device.tap(x, y);
      await sleep(2000);
    }
    const nodes = await stable();
    if (ctx.screenTitle(nodes) === screen.title) return nodes;
    // Soft path reopen: accept only when we are still clearly on a related destination
    // (title match already handled). Do not accept an arbitrary drifted screen.
    return null;
  }

  async function open(screen: ScreenUnderTest, requireEditable = false): Promise<UiNode[] | null> {
    return (await openOnce(screen, requireEditable)) ?? (await openOnce(screen, requireEditable));
  }

  async function reopen(screen: ScreenUnderTest, id: string, title: string, requireEditable = true) {
    const nodes = await open(screen, requireEditable);
    if (!nodes) {
      results.push({
        id,
        screen: screen.title,
        title,
        status: "SKIP",
        expected: "",
        actual: "Could not reach the screen again (the route or login did not replay)",
      });
      await ctx.note(`Functional: "${title}" skipped; could not reach "${screen.title}" again`);
    }
    return nodes;
  }

  async function typeInto(field: UiNode, value: string) {
    const [x, y] = center(field);
    await ctx.device.tap(x, y);
    await ctx.device.clearField();
    await ctx.device.type(value);
    await ctx.device.hideKeyboard();
    await sleep(600);
  }

  async function reaction(form: FormScreen, before: UiNode[]) {
    const known = new Set(before.map((n) => n.text.trim()));
    for (let i = 0; i < 5; i++) {
      await sleep(1500);
      const now = await stable();
      const title = ctx.screenTitle(now);
      const messages = now.filter((n) => !n.editable && n.text.trim() && !known.has(n.text.trim())).map((n) => n.text.trim());
      if (title !== form.title || messages.length) return { navigated: title !== form.title, title, messages, nodes: now };
    }
    return { navigated: false, title: form.title, messages: [] as string[], nodes: await stable() };
  }

  function fields(nodes: UiNode[]) {
    const edits = nodes.filter((n) => n.editable);
    const hint = (n: UiNode) => `${n.text} ${n.desc} ${n.id}`.toLowerCase();
    const labelAbove = (n: UiNode) =>
      nodes
        .filter((o) => !o.editable && o.text && o.bounds[3] <= n.bounds[1] + 4 && n.bounds[1] - o.bounds[3] < 120)
        .sort((a, b) => b.bounds[3] - a.bounds[3])[0]?.text.toLowerCase() ?? "";
    const email = edits.find((n) => !n.password && (EMAIL_HINT.test(hint(n)) || EMAIL_HINT.test(labelAbove(n))));
    const pwLabel = (n: UiNode) => /^(new |confirm |current )?password\b|^pin\b/.test(labelAbove(n));
    const password = edits.find((n) => n.password || (n !== email && (PASSWORD_HINT.test(hint(n)) || pwLabel(n))));
    const lowest = Math.max(0, ...edits.map((n) => n.bounds[3]));
    const named = (n: UiNode) => !n.editable && SUBMIT.test((n.text || n.desc).trim());
    const area = (n: UiNode) => (n.bounds[2] - n.bounds[0]) * (n.bounds[3] - n.bounds[1]);
    const biggest = (list: UiNode[]) => list.sort((x, y) => area(y) - area(x))[0];
    const submit =
      biggest(nodes.filter((n) => named(n) && (n.clickable || !n.enabled) && n.bounds[1] >= lowest)) ??
      biggest(nodes.filter((n) => named(n) && n.bounds[1] >= lowest)) ??
      nodes.find((n) => named(n) && n.clickable);
    return { edits, email, password, submit, labelAbove };
  }

  const record = (r: TestResult, fail?: Omit<FunctionalFinding, "path" | "stepFile" | "expected" | "actual" | "title">, steps: string[] = []) => {
    results.push(r);
    if (r.status === "FAIL" && fail) {
      findings.push({
        ...fail,
        title: `${r.screen} screen: ${r.title} — ${r.actual}`.slice(0, 180),
        expected: r.expected,
        actual: r.actual,
        stepFile: r.file,
        path: steps,
      });
    }
  };

  const routeStepsFor = (screen: ScreenUnderTest) => [
    wipe ? "Install the build and open the app" : "Continue in the open app (keep login / data)",
    ...screen.route.flatMap((s) =>
      s === "@login"
        ? ["Log in with the test account"]
        : s === "@path"
          ? (screen.pathSteps?.length ? screen.pathSteps : ctx.pathSteps).map(describeStep)
          : [`Tap "${s}"`],
    ),
  ];

  const pathMode = ctx.pathSteps.length > 0;

  /** Path mode: only the opened destination. Free explore may fall back to current screen. */
  async function onScreen(screen: ScreenUnderTest, requireEditable = false) {
    const opened = await open(screen, requireEditable);
    if (opened) return opened;
    if (pathMode) return null;
    return stable();
  }

  function contentCandidates(nodes: UiNode[]) {
    const maxY = Math.max(1, ...nodes.map((n) => n.bounds[3]));
    const maxX = Math.max(1, ...nodes.map((n) => n.bounds[2]));
    return nodes
      .filter((n) => {
        if (!n.clickable || n.editable) return false;
        const lab = (n.text || n.desc || "").trim();
        if (ctx.dangerous.test(`${n.text} ${n.desc} ${n.id}`)) return false;
        if (SUBMIT.test(lab)) return false;
        // Calendar day chips / tab labels are not content cards.
        if (/^\d{1,2}$/.test(lab)) return false;
        if (/^(home|more|profile|settings|search|menu)$/i.test(lab)) return false;
        const h = n.bounds[3] - n.bounds[1];
        const w = n.bounds[2] - n.bounds[0];
        if (w < 40 || h < 28) return false;
        // Skip bottom tab bar (strict dock — not lower content sections).
        if (n.bounds[1] > maxY * 0.84 && h < maxY * 0.16) return false;
        // Prefer mid-screen content tiles / rows (not tiny icons in the corner).
        if (n.bounds[1] < maxY * 0.08 && w < maxX * 0.35) return false;
        return true;
      })
      .sort((a, b) => {
        const area = (n: UiNode) => (n.bounds[2] - n.bounds[0]) * (n.bounds[3] - n.bounds[1]);
        return area(b) - area(a) || a.bounds[1] - b.bounds[1];
      });
  }

  function findLabel(nodes: UiNode[], want: string) {
    const w = norm(want);
    if (!w) return undefined;
    return (
      nodes.find((n) => norm(n.text) === w || norm(n.desc) === w) ??
      nodes.find((n) => norm(n.text).includes(w) || norm(n.desc).includes(w) || norm(label(n)).includes(w))
    );
  }

  // ----- Screen suite (always when screens provided) -----
  for (const screen of screens) {
    const routeSteps = routeStepsFor(screen);
    await ctx.note(`Functional: screen checks on "${screen.title}"`);
    const first = await open(screen, false);
    if (!first) {
      record(
        {
          id: "screen-reach",
          screen: screen.title,
          title: "Reach screen for checks",
          status: "FAIL",
          expected: "Open the destination screen again",
          actual: "Could not reach the screen (the route or login did not replay)",
        },
        { severity: "CRITICAL", category: "Functional", confidence: 90, reasoning: "Replayed the Screen path / explore route to the destination." },
        routeSteps,
      );
      continue;
    }

    {
      const file = await snap();
      const fg = await ctx.device.foreground();
      const alive = fg.pkg === ctx.pkg;
      record(
        {
          id: "screen-alive",
          screen: screen.title,
          title: "App stays open on the destination",
          status: alive ? "PASS" : "FAIL",
          expected: "The app process stays in the foreground",
          actual: alive ? `Foreground ${fg.pkg}` : `Left the app (${fg.pkg || "unknown"})`,
          file,
        },
        { severity: "BLOCKER", category: "Crash", confidence: 90, reasoning: "Checked the foreground package after opening the destination." },
        routeSteps,
      );
      if (!alive) continue;
    }

    {
      const content = first.filter((n) => (n.text || n.desc || n.editable || n.clickable) && n.bounds[2] > n.bounds[0]);
      const file = await snap();
      const ok = content.length >= 3;
      record(
        {
          id: "screen-content",
          screen: screen.title,
          title: "Destination shows primary content",
          status: ok ? "PASS" : "FAIL",
          expected: "Visible labels or controls on the screen (not an empty shell)",
          actual: ok ? `${content.length} accessible elements` : `Only ${content.length} accessible element(s)`,
          file,
        },
        { severity: "MAJOR", category: "Functional", confidence: 75, reasoning: "Counted accessible nodes on the destination screen." },
        routeSteps,
      );
    }

    // Bounded one-level content probes (cards / tiles / rows).
    {
      let probed = 0;
      const triedLabs = new Set<string>();
      for (let i = 1; i <= CONTENT_PROBE_BUDGET; i++) {
        const nodes = await onScreen(screen, false);
        if (!nodes) break;
        const baseFp = fingerprint(nodes);
        const baseTitle = ctx.screenTitle(nodes);
        const pick = contentCandidates(nodes).find((n) => {
          const lab = norm(n.text || n.desc || label(n));
          return lab && !triedLabs.has(lab);
        });
        if (!pick) {
          if (!probed) {
            results.push({
              id: "screen-probe",
              screen: screen.title,
              title: "Open a content item from the destination",
              status: "SKIP",
              expected: "A safe content control to tap",
              actual: "No suitable content tiles/rows found on this screen",
            });
          }
          break;
        }
        probed += 1;
        const lab = (pick.text || pick.desc || label(pick)).trim().slice(0, 40) || `item ${i}`;
        triedLabs.add(norm(lab));
        const beforeFp = fingerprint(nodes);
        const beforeTitle = ctx.screenTitle(nodes);
        const [x, y] = center(pick);
        await ctx.device.tap(x, y);
        await sleep(2000);
        const after = await stable();
        const fg = await ctx.device.foreground();
        const stillApp = fg.pkg === ctx.pkg;
        const changed = fingerprint(after) !== beforeFp || ctx.screenTitle(after) !== beforeTitle;
        const file = await snap();
        if (!stillApp) {
          record(
            {
              id: `screen-probe-${i}`,
              screen: screen.title,
              title: `Content item opens safely ("${lab}")`,
              status: "FAIL",
              expected: "Stay in the app after tapping content",
              actual: `Left the app (${fg.pkg || "unknown"})`,
              file,
            },
            { severity: "BLOCKER", category: "Crash", confidence: 85, reasoning: "Tapped a content control on the destination." },
            [...routeSteps, `Tap "${lab}"`],
          );
          await ctx.device.launch();
          await sleep(2000);
          await open(screen, false);
          continue;
        }
        record(
          {
            id: `screen-probe-${i}`,
            screen: screen.title,
            title: `Content item responds ("${lab}")`,
            status: changed ? "PASS" : "FAIL",
            expected: "Tap changes the screen or reveals new content",
            actual: changed ? `Opened "${ctx.screenTitle(after)}"` : "No visible change after the tap",
            file,
          },
          { severity: "MAJOR", category: "Functional", confidence: 70, reasoning: "Compared UI fingerprint before and after a bounded content tap." },
          [...routeSteps, `Tap "${lab}"`],
        );
        await ctx.device.back();
        await sleep(1500);
        const back = await stable();
        const backOk = fingerprint(back) === baseFp || ctx.screenTitle(back) === baseTitle || ctx.screenTitle(back) === screen.title;
        const file2 = await snap();
        record(
          {
            id: `screen-probe-back-${i}`,
            screen: screen.title,
            title: `Back returns from "${lab}"`,
            status: backOk ? "PASS" : "FAIL",
            expected: "Back returns to the destination (or a stable parent)",
            actual: backOk ? `Back on "${ctx.screenTitle(back)}"` : `Ended on "${ctx.screenTitle(back)}"`,
            file: file2,
          },
          { severity: "MINOR", category: "Functional", confidence: 65, reasoning: "Pressed Back after a content probe." },
          [...routeSteps, `Tap "${lab}"`, "Go back"],
        );
        if (!backOk) await open(screen, false);
      }
    }

    // Media / video chrome — present and playable without killing the app (skip when none).
    {
      const nodes = await onScreen(screen, false);
      if (!nodes) {
        results.push({
          id: "screen-video",
          screen: screen.title,
          title: "Video / media available",
          status: "SKIP",
          expected: "Destination screen for media checks",
          actual: "Could not reopen the destination",
        });
      } else {
      const mediaHint = (n: UiNode) => `${n.cls} ${n.id} ${n.text} ${n.desc}`;
      const media = nodes.filter(
        (n) =>
          /video|player|avplayer|exoplayer|youtube|vimeo|webview.*media|media.?player/i.test(mediaHint(n)) ||
          (/^(play|resume|watch)$/i.test((n.text || n.desc).trim()) && n.clickable),
      );
      const play = nodes.find(
        (n) =>
          n.clickable &&
          !n.editable &&
          !ctx.dangerous.test(mediaHint(n)) &&
          (/^(play|resume|watch|▶|▷)$/i.test((n.text || n.desc).trim()) ||
            /\b(play|resume|watch)\b/i.test(`${n.text} ${n.desc} ${n.id}`) ||
            /play|AVPlayer|ExoPlayer/i.test(n.cls + n.id)),
      );
      if (!media.length && !play) {
        results.push({
          id: "screen-video",
          screen: screen.title,
          title: "Video / media available",
          status: "SKIP",
          expected: "A video player or play control on the destination",
          actual: "No video/player chrome found",
        });
      } else {
        const file = await snap();
        record(
          {
            id: "screen-video-present",
            screen: screen.title,
            title: "Video / media chrome is present",
            status: "PASS",
            expected: "Player or play control exposed to accessibility",
            actual: play ? `Play control "${(play.text || play.desc || label(play)).slice(0, 40)}"` : `${media.length} media element(s)`,
            file,
          },
          undefined,
          routeSteps,
        );
        if (play) {
          const beforeFp = fingerprint(nodes);
          const [x, y] = center(play);
          await ctx.device.tap(x, y);
          await sleep(2500);
          const after = await stable();
          const fg = await ctx.device.foreground();
          const file2 = await snap();
          const ok = fg.pkg === ctx.pkg;
          record(
            {
              id: "screen-video-play",
              screen: screen.title,
              title: "Play control responds",
              status: ok ? "PASS" : "FAIL",
              expected: "Play keeps the app open (playback may be silent in simulators)",
              actual: ok
                ? fingerprint(after) !== beforeFp
                  ? "App stayed open; UI changed after Play"
                  : "App stayed open after Play"
                : `Left the app (${fg.pkg || "unknown"})`,
              file: file2,
            },
            { severity: "MAJOR", category: "Functional", confidence: 65, reasoning: "Tapped a play/watch control when media chrome was present." },
            [...routeSteps, 'Tap "Play" / watch control'],
          );
        } else {
          results.push({
            id: "screen-video-play",
            screen: screen.title,
            title: "Play control responds",
            status: "SKIP",
            expected: "A tappable play/watch control",
            actual: "Media region found but no clear play control",
          });
        }
      }
      }
    }

    // Switches / segments — respond without killing the app.
    {
      const nodes = await onScreen(screen, false);
      if (!nodes) {
        results.push({
          id: "screen-toggle",
          screen: screen.title,
          title: "Toggle / switch responds",
          status: "SKIP",
          expected: "Destination screen for toggle checks",
          actual: "Could not reopen the destination",
        });
      } else {
      const toggles = nodes.filter(
        (n) =>
          n.clickable &&
          !n.editable &&
          /switch|toggle|segment|XCUIElementTypeSwitch|Switch|CheckBox/i.test(`${n.cls} ${n.id} ${n.text} ${n.desc}`) &&
          !ctx.dangerous.test(`${n.text} ${n.desc} ${n.id}`),
      );
      if (!toggles.length) {
        results.push({
          id: "screen-toggle",
          screen: screen.title,
          title: "Toggle / switch responds",
          status: "SKIP",
          expected: "A switch or segment on the screen",
          actual: "No switch/segment found",
        });
      } else {
        const t = toggles[0];
        const lab = (t.text || t.desc || "toggle").trim().slice(0, 40);
        const [x, y] = center(t);
        await ctx.device.tap(x, y);
        await sleep(1000);
        const fg = await ctx.device.foreground();
        const file = await snap();
        const ok = fg.pkg === ctx.pkg;
        record(
          {
            id: "screen-toggle",
            screen: screen.title,
            title: `Toggle responds ("${lab}")`,
            status: ok ? "PASS" : "FAIL",
            expected: "Toggle can be tapped without leaving the app",
            actual: ok ? "App stayed open" : `Left the app (${fg.pkg || "unknown"})`,
            file,
          },
          { severity: "MAJOR", category: "Functional", confidence: 70, reasoning: "Tapped the first switch/segment on the destination." },
          [...routeSteps, `Tap toggle "${lab}"`],
        );
      }
      }
    }

    // Blocking error / crash dialog on the destination (generic — any app).
    {
      const nodes = await onScreen(screen, false);
      if (!nodes) {
        results.push({
          id: "screen-no-error",
          screen: screen.title,
          title: "No blocking error dialog on destination",
          status: "SKIP",
          expected: "Destination screen for error checks",
          actual: "Could not reopen the destination",
        });
      } else {
      const blob = nodes.map((n) => `${n.text} ${n.desc}`).join("\n");
      const blocked =
        /\b(unfortunately|has stopped|keeps stopping|isn't responding|force close|close app)\b/i.test(blob) ||
        /\b(something went wrong|unexpected error|try again later|network (error|unavailable)|no internet connection)\b/i.test(blob);
      const file = await snap();
      record(
        {
          id: "screen-no-error",
          screen: screen.title,
          title: "No blocking error dialog on destination",
          status: blocked ? "FAIL" : "PASS",
          expected: "Destination loads without a crash / hard-error dialog",
          actual: blocked ? "Error / crash copy visible on screen" : "No crash or hard-error dialog detected",
          file,
        },
        { severity: "CRITICAL", category: "Functional", confidence: 80, reasoning: "Scanned accessible text for crash/error dialogs." },
        routeSteps,
      );
      }
    }

    // Search field — type a short query and dismiss (SKIP when the screen has no search).
    {
      const nodes = await onScreen(screen, false);
      if (!nodes) {
        results.push({
          id: "screen-search",
          screen: screen.title,
          title: "Search accepts input",
          status: "SKIP",
          expected: "Destination screen for search checks",
          actual: "Could not reopen the destination",
        });
      } else {
      const search =
        nodes.find((n) => n.editable && /search|query|find/i.test(`${n.text} ${n.desc} ${n.id}`)) ??
        nodes.find((n) => n.clickable && !n.editable && /^(search|find)$/i.test((n.text || n.desc).trim()));
      if (!search) {
        results.push({
          id: "screen-search",
          screen: screen.title,
          title: "Search accepts input",
          status: "SKIP",
          expected: "A search field or Search control on the destination",
          actual: "No search chrome found",
        });
      } else {
        let field = search.editable ? search : undefined;
        if (!field) {
          await ctx.device.tap(...center(search));
          await sleep(1200);
          field = (await stable()).find((n) => n.editable && /search|query|find/i.test(`${n.text} ${n.desc} ${n.id}`));
        }
        if (!field) {
          results.push({
            id: "screen-search",
            screen: screen.title,
            title: "Search accepts input",
            status: "SKIP",
            expected: "Editable search field after opening Search",
            actual: "Search control present but no editable field appeared",
          });
        } else {
          await ctx.device.tap(...center(field));
          await sleep(400);
          await ctx.device.clearField();
          await ctx.device.type("qa");
          await sleep(800);
          const fg = await ctx.device.foreground();
          const file = await snap();
          const ok = fg.pkg === ctx.pkg;
          record(
            {
              id: "screen-search",
              screen: screen.title,
              title: "Search accepts input",
              status: ok ? "PASS" : "FAIL",
              expected: "Typing into Search keeps the app open",
              actual: ok ? "Typed a short query into Search" : `Left the app (${fg.pkg || "unknown"})`,
              file,
            },
            { severity: "MAJOR", category: "Functional", confidence: 70, reasoning: "Typed into a search field when present on the destination." },
            [...routeSteps, "Type into Search"],
          );
          await ctx.device.hideKeyboard().catch(() => {});
          await ctx.device.clearField().catch(() => {});
          await open(screen, false);
        }
      }
      }
    }

    // Overflow / more menu — toolbar only (never bottom-tab "More").
    {
      const nodes = await onScreen(screen, false);
      if (!nodes) {
        results.push({
          id: "screen-overflow",
          screen: screen.title,
          title: "Overflow / more menu opens",
          status: "SKIP",
          expected: "Destination screen for overflow checks",
          actual: "Could not reopen the destination",
        });
      } else {
      const maxY = Math.max(1, ...nodes.map((n) => n.bounds[3]));
      const more = nodes.find(
        (n) =>
          n.clickable &&
          !n.editable &&
          // Bottom tab "More" leaves the destination — never treat as overflow.
          n.bounds[1] <= maxY * 0.84 &&
          !ctx.dangerous.test(`${n.text} ${n.desc} ${n.id}`) &&
          (/^(options|⋮|⋯|…)$/i.test((n.text || n.desc).trim()) ||
            /\b(more options|overflow|action.?menu)\b/i.test(`${n.text} ${n.desc} ${n.id}`) ||
            (/^more$/i.test((n.text || n.desc).trim()) && n.bounds[1] < maxY * 0.25)),
      );
      if (!more) {
        results.push({
          id: "screen-overflow",
          screen: screen.title,
          title: "Overflow / more menu opens",
          status: "SKIP",
          expected: "A toolbar overflow control on the destination (not a tab bar)",
          actual: "No overflow/more control found",
        });
      } else {
        const before = fingerprint(nodes);
        await ctx.device.tap(...center(more));
        await sleep(1200);
        const after = await stable();
        const fg = await ctx.device.foreground();
        const file = await snap();
        const ok = fg.pkg === ctx.pkg && fingerprint(after) !== before;
        record(
          {
            id: "screen-overflow",
            screen: screen.title,
            title: "Overflow / more menu opens",
            status: fg.pkg !== ctx.pkg ? "FAIL" : ok ? "PASS" : "FAIL",
            expected: "More/overflow reveals options without leaving the app",
            actual:
              fg.pkg !== ctx.pkg
                ? `Left the app (${fg.pkg || "unknown"})`
                : ok
                  ? "Menu / sheet appeared"
                  : "No visible change after More",
            file,
          },
          { severity: "MINOR", category: "Functional", confidence: 65, reasoning: "Tapped toolbar overflow when present on the destination." },
          [...routeSteps, "Tap More / overflow"],
        );
        await ctx.device.back();
        await sleep(1000);
        if (ctx.screenTitle(await stable()) !== screen.title) await open(screen, false);
      }
      }
    }

    // Refresh / reload control — safe tap (SKIP when absent).
    {
      const nodes = await onScreen(screen, false);
      if (!nodes) {
        results.push({
          id: "screen-refresh",
          screen: screen.title,
          title: "Refresh / reload responds",
          status: "SKIP",
          expected: "Destination screen for refresh checks",
          actual: "Could not reopen the destination",
        });
      } else {
      const refresh = nodes.find(
        (n) =>
          n.clickable &&
          !n.editable &&
          !ctx.dangerous.test(`${n.text} ${n.desc} ${n.id}`) &&
          (/^(refresh|reload|retry|try again)$/i.test((n.text || n.desc).trim()) ||
            /\b(refresh|reload|pull.?to.?refresh)\b/i.test(`${n.text} ${n.desc} ${n.id}`)),
      );
      if (!refresh) {
        results.push({
          id: "screen-refresh",
          screen: screen.title,
          title: "Refresh / reload responds",
          status: "SKIP",
          expected: "A refresh/reload control on the destination",
          actual: "No refresh/reload control found",
        });
      } else {
        await ctx.device.tap(...center(refresh));
        await sleep(2000);
        const fg = await ctx.device.foreground();
        const file = await snap();
        const ok = fg.pkg === ctx.pkg;
        record(
          {
            id: "screen-refresh",
            screen: screen.title,
            title: "Refresh / reload responds",
            status: ok ? "PASS" : "FAIL",
            expected: "Refresh keeps the app open on the destination",
            actual: ok ? "App stayed open after refresh" : `Left the app (${fg.pkg || "unknown"})`,
            file,
          },
          { severity: "MINOR", category: "Functional", confidence: 65, reasoning: "Tapped refresh/reload when present." },
          [...routeSteps, "Tap Refresh"],
        );
      }
      }
    }

    // Primary action (Save / Continue / Next / Done) — visible and tappable chrome only; do not submit.
    {
      const nodes = await onScreen(screen, false);
      if (!nodes) {
        results.push({
          id: "screen-cta",
          screen: screen.title,
          title: "Primary action control present",
          status: "SKIP",
          expected: "Destination screen for CTA checks",
          actual: "Could not reopen the destination",
        });
      } else {
      const cta = nodes.find(
        (n) =>
          n.clickable &&
          !n.editable &&
          !ctx.dangerous.test(`${n.text} ${n.desc} ${n.id}`) &&
          /^(continue|next|done|save|update|apply|confirm|get started|start|see all|view all)$/i.test((n.text || n.desc).trim()),
      );
      if (!cta) {
        results.push({
          id: "screen-cta",
          screen: screen.title,
          title: "Primary action control present",
          status: "SKIP",
          expected: "A Continue / Next / Save / See all style control",
          actual: "No primary action label matched",
        });
      } else {
        const lab = (cta.text || cta.desc || "action").trim().slice(0, 40);
        const file = await snap();
        record(
          {
            id: "screen-cta",
            screen: screen.title,
            title: `Primary action visible ("${lab}")`,
            status: "PASS",
            expected: "A clear primary action on or near the destination",
            actual: `Found "${lab}"`,
            file,
          },
          undefined,
          routeSteps,
        );
      }
      }
    }

    // Story / AC preferred probes (extras — never replace generics). Stay on destination only.
    const intents = functionalProbeIntents(ctx.story ?? "", ctx.acceptanceCriteria ?? "");
    if (intents.length) {
      await ctx.note(`Functional: ${intents.length} story/AC probe(s) preferred on "${screen.title}"`);
      const nodes = await onScreen(screen, false);
      if (!nodes) {
        results.push({
          id: "story-probes",
          screen: screen.title,
          title: "Story / AC probes",
          status: "SKIP",
          expected: "Destination screen for story checks",
          actual: "Could not reopen the destination",
        });
      } else {
      let n = 0;
      for (const intent of intents.slice(0, 16)) {
        n += 1;
        const hit = findLabel(nodes, intent.text);
        if (intent.kind === "see" || intent.kind === "keyword") {
          const file = await snap();
          record(
            {
              id: `story-see-${n}`,
              screen: screen.title,
              title: `Story point visible ("${intent.text}")`,
              status: hit ? "PASS" : intent.kind === "see" ? "FAIL" : "SKIP",
              expected: `Label or control mentioning "${intent.text}" on or near the destination`,
              actual: hit ? "Found on screen" : intent.kind === "see" ? "Not found on this screen" : "Not found on this screen (skipped)",
              file,
            },
            !hit && intent.kind === "see"
              ? { severity: "MAJOR", category: "UI", confidence: 70, reasoning: "The story says this point is on the screen, and it was not visible." }
              : undefined,
            routeSteps,
          );
          continue;
        }
        // tap intent
        if (!hit || !hit.clickable) {
          results.push({
            id: `story-tap-${n}`,
            screen: screen.title,
            title: `Story tap ("${intent.text}")`,
            status: "SKIP",
            expected: `A tappable control for "${intent.text}"`,
            actual: hit ? "Found but not tappable" : "Not found on this screen",
          });
          continue;
        }
        if (ctx.dangerous.test(`${hit.text} ${hit.desc} ${hit.id}`)) {
          results.push({
            id: `story-tap-${n}`,
            screen: screen.title,
            title: `Story tap ("${intent.text}")`,
            status: "SKIP",
            expected: "Safe control to tap",
            actual: "Matched a dangerous action — not tapped",
          });
          continue;
        }
        const beforeFp = fingerprint(nodes);
        const [x, y] = center(hit);
        await ctx.device.tap(x, y);
        await sleep(2000);
        const after = await stable();
        const fg = await ctx.device.foreground();
        const file = await snap();
        const ok = fg.pkg === ctx.pkg && (fingerprint(after) !== beforeFp || ctx.screenTitle(after) !== ctx.screenTitle(nodes));
        record(
          {
            id: `story-tap-${n}`,
            screen: screen.title,
            title: `Story tap responds ("${intent.text}")`,
            status: fg.pkg !== ctx.pkg ? "FAIL" : ok ? "PASS" : "FAIL",
            expected: "Tap follows the story point without leaving the app",
            actual:
              fg.pkg !== ctx.pkg
                ? `Left the app (${fg.pkg || "unknown"})`
                : ok
                  ? `Opened "${ctx.screenTitle(after)}"`
                  : "No visible change after the tap",
            file,
          },
          { severity: "MAJOR", category: "Functional", confidence: 70, reasoning: "Story/AC preferred probe on the destination." },
          [...routeSteps, `Tap "${intent.text}" (from story/AC)`],
        );
        await ctx.device.back();
        await sleep(1200);
        if (ctx.screenTitle(await stable()) !== screen.title) await open(screen, false);
      }
      }
    }
  }

  // ----- Form suite -----
  for (const form of forms) {
    const routeSteps = routeStepsFor(form);
    const first = await open(form, true);
    if (!first) {
      results.push({
        id: "reach",
        screen: form.title,
        title: "Reach form screen",
        status: "SKIP",
        expected: "Open the form again for checks",
        actual: "Could not reach the screen again (the route or login did not replay)",
      });
      await ctx.note(`Functional: could not reach "${form.title}" again; skipped`);
      continue;
    }
    const f = fields(first);
    if (!f.edits.length) {
      results.push({
        id: "fields",
        screen: form.title,
        title: "Form fields available",
        status: "SKIP",
        expected: "Editable fields on the screen",
        actual: "Screen opened but no editable fields were exposed to accessibility",
      });
      await ctx.note(`Functional: "${form.title}" skipped; no editable fields in the UI tree`);
      continue;
    }
    if (!f.submit) {
      results.push({
        id: "submit",
        screen: form.title,
        title: "Submit / save control",
        status: "SKIP",
        expected: "A Save / Submit / Update button on the form",
        actual: `Found ${f.edits.length} field(s) but no submit/save button label matched`,
      });
      await ctx.note(`Functional: "${form.title}" skipped; ${f.edits.length} field(s) but no Save/Submit button`);
      continue;
    }
    const submitLabel = (f.submit.text || f.submit.desc || label(f.submit)).trim();
    const risky = ctx.dangerous.test(submitLabel);
    await ctx.note(`Functional: testing form "${form.title}" (${f.edits.length} field(s), button "${submitLabel}")`);

    // Non-password fields accept input (name, DOB-like, etc.).
    {
      const nodes = await reopen(form, "field-input", "Editable fields accept input");
      if (nodes) {
        const g = fields(nodes);
        const targets = g.edits.filter((e) => !e.password && e !== g.email).slice(0, FIELD_PROBE_BUDGET);
        // Prefer email field probe too when present (type a plausible local value without submitting).
        const withEmail = g.email && !targets.includes(g.email) ? [g.email, ...targets].slice(0, FIELD_PROBE_BUDGET) : targets.length ? targets : g.edits.filter((e) => !e.password).slice(0, FIELD_PROBE_BUDGET);
        if (!withEmail.length) {
          results.push({
            id: "field-input",
            screen: form.title,
            title: "Editable fields accept input",
            status: "SKIP",
            expected: "A non-password field to type into",
            actual: "Only password fields on this form",
          });
        } else {
          let i = 0;
          for (const field of withEmail) {
            i += 1;
            const again = i === 1 ? nodes : (await reopen(form, `field-input-${i}`, "Editable fields accept input"));
            if (!again) continue;
            const live = fields(again).edits.find((e) => Math.abs(e.bounds[1] - field.bounds[1]) < 8 && Math.abs(e.bounds[0] - field.bounds[0]) < 8) ?? fields(again).edits.filter((e) => !e.password)[i - 1];
            if (!live) continue;
            const looksEmail = EMAIL_HINT.test(`${live.text} ${live.desc} ${live.id} ${g.labelAbove(live)}`);
            const sample = looksEmail ? "qa.field@example.com" : `QA${Date.now() % 10000}`;
            const before = live.text;
            await typeInto(live, sample);
            const after = fields(await stable()).edits.find((e) => Math.abs(e.bounds[1] - live.bounds[1]) < 12) ?? fields(await stable()).edits[i - 1];
            const accepted = !!after && (after.text.includes(sample.slice(0, 4)) || after.text !== before);
            const file = await snap();
            const caption = (g.labelAbove(live) || label(live) || `field ${i}`).slice(0, 40);
            record(
              {
                id: `field-input-${i}`,
                screen: form.title,
                title: `Field accepts input ("${caption}")`,
                status: accepted ? "PASS" : "FAIL",
                expected: "Typing updates the field value",
                actual: accepted ? `Value updated` : `Field stayed "${(after?.text || before || "").slice(0, 40)}"`,
                file,
              },
              { severity: "MAJOR", category: "Functional", confidence: 70, reasoning: "Typed a sample value into a non-password field and re-read the UI tree." },
              [...routeSteps, `Type into "${caption}"`],
            );
          }
        }
      }
    }

    if (f.password) {
      await typeInto(f.password, "Abc12345");
      const now = await stable();
      const p = fields(now).password;
      const masked = !!p && (p.password || /^[•*●·]+$/.test(p.text.trim()));
      const file = await snap();
      record(
        {
          id: "masked",
          screen: form.title,
          title: "Password is hidden while typing",
          status: masked ? "PASS" : "FAIL",
          expected: "Typed password shows as dots",
          actual: masked ? "Shown as dots" : `Password visible as "${p?.text ?? "?"}"`,
          file,
        },
        { severity: "CRITICAL", category: "Security", confidence: 85, reasoning: "Read from the field's secure-entry flag and text in the UI tree." },
        [...routeSteps, 'Type "Abc12345" into the password field'],
      );

      if (p) {
        const icon = now.find(
          (n) =>
            n !== p &&
            n.clickable &&
            !n.editable &&
            n.bounds[0] >= (p.bounds[0] + p.bounds[2]) / 2 &&
            n.bounds[1] < p.bounds[3] + 40 &&
            n.bounds[3] > p.bounds[1] - 40 &&
            n.bounds[2] - n.bounds[0] < (p.bounds[2] - p.bounds[0]) / 3,
        );
        if (icon) {
          const [x, y] = center(icon);
          await ctx.device.tap(x, y);
          await sleep(800);
          const shown = fields(await stable()).password;
          const visible = !!shown && !shown.password && /Abc12345/.test(shown.text);
          await ctx.device.tap(x, y);
          await sleep(800);
          const hidden = fields(await stable()).password;
          const backToDots = !!hidden && (hidden.password || /^[•*●·]+$/.test(hidden.text.trim()));
          const file2 = await snap();
          const ok = visible && backToDots;
          record(
            {
              id: "toggle",
              screen: form.title,
              title: "Eye icon shows and hides the password",
              status: ok ? "PASS" : "FAIL",
              expected: "First tap shows the password, second tap hides it again",
              actual: ok ? "Works" : !visible ? "Password stays hidden after tapping the eye icon" : "Password stays visible after the second tap",
              file: file2,
            },
            { severity: "MINOR", category: "Functional", confidence: 80, reasoning: "Field text and secure flag read after each tap." },
            [...routeSteps, 'Type "Abc12345" into the password field', "Tap the eye icon twice"],
          );
        } else {
          results.push({ id: "toggle", screen: form.title, title: "Eye icon shows and hides the password", status: "SKIP", expected: "", actual: "No eye icon found next to the field" });
        }
      }
    }

    {
      const nodes = await reopen(form, "empty", "Empty form shows a validation message");
      if (nodes) {
        const g = fields(nodes);
        const disabled = !!g.submit && (!g.submit.enabled || !g.submit.clickable);
        let status: TestResult["status"] = "PASS";
        let actual = `"${submitLabel}" is disabled until the form is filled`;
        let severity: Severity = "MINOR";
        if (!disabled && g.submit) {
          const [x, y] = center(g.submit);
          await ctx.device.tap(x, y);
          const r = await reaction(form, nodes);
          if (r.navigated) {
            status = "FAIL";
            severity = "MAJOR";
            actual = `Empty form was accepted and opened "${r.title}"`;
          } else if (r.messages.length) {
            actual = `Shows: "${r.messages.slice(0, 2).join('", "')}"`;
          } else {
            status = "FAIL";
            actual = `Nothing happens when tapping "${submitLabel}" with empty fields (no message, button looks enabled)`;
          }
        }
        const file = await snap();
        record(
          { id: "empty", screen: form.title, title: "Empty form shows a validation message", status, expected: "Button disabled, or a message tells the user what to fill", actual, file },
          { severity, category: "Validation", confidence: 75, reasoning: "Compared the screen before and after tapping the button with empty fields." },
          [...routeSteps, `Leave all fields empty and tap "${submitLabel}"`],
        );
      }
    }

    if (f.email && !risky) {
      const nodes = await reopen(form, "bad-email", "Invalid email format is rejected");
      if (nodes) {
        const g = fields(nodes);
        await typeInto(g.email!, BAD_EMAIL);
        if (g.password) await typeInto(fields(await stable()).password!, WRONG_PASSWORD);
        const ready = await stable();
        const s = fields(ready).submit;
        let status: TestResult["status"] = "PASS";
        let actual = "";
        let severity: Severity = "MINOR";
        if (s && (!s.enabled || !s.clickable)) {
          actual = `"${submitLabel}" stays disabled`;
        } else if (s) {
          const [x, y] = center(s);
          await ctx.device.tap(x, y);
          const r = await reaction(form, ready);
          if (r.navigated) {
            status = "FAIL";
            severity = "MAJOR";
            actual = `"${BAD_EMAIL}" was accepted and opened "${r.title}"`;
          } else if (r.messages.length && r.messages.every((m) => SUCCESS.test(m))) {
            status = "FAIL";
            severity = "MAJOR";
            actual = `"${BAD_EMAIL}" was accepted: "${r.messages[0]}"`;
          } else if (r.messages.length) {
            actual = `Shows: "${r.messages.slice(0, 2).join('", "')}"`;
          } else {
            status = "FAIL";
            actual = `No message for the invalid email "${BAD_EMAIL}"`;
          }
        }
        const file = await snap();
        record(
          { id: "bad-email", screen: form.title, title: "Invalid email format is rejected", status, expected: "A message like \"Enter a valid email\"; the form is not sent", actual, file },
          { severity, category: "Validation", confidence: 75, reasoning: "Typed an email without @ and domain, then tapped the button." },
          [...routeSteps, `Type "${BAD_EMAIL}" into Email`, ...(g.password ? ["Type a password"] : []), `Tap "${submitLabel}"`],
        );
      }
    }

    if (f.email && f.password && !risky) {
      const nodes = await reopen(form, "wrong-password", "Wrong password shows an error");
      if (nodes) {
        const email = account.email ?? "qa.test@example.com";
        await typeInto(fields(nodes).email!, email);
        await typeInto(fields(await stable()).password!, WRONG_PASSWORD);
        const ready = await stable();
        const s = fields(ready).submit;
        let status: TestResult["status"] = "PASS";
        let actual = "";
        let severity: Severity = "MAJOR";
        if (s && s.enabled) {
          const [x, y] = center(s);
          await ctx.device.tap(x, y);
          const r = await reaction(form, ready);
          if (r.navigated) {
            status = "FAIL";
            severity = "BLOCKER";
            actual = `Logged in with a wrong password (opened "${r.title}")`;
          } else if (r.messages.length) {
            actual = `Shows: "${r.messages.slice(0, 2).join('", "')}"`;
          } else {
            status = "FAIL";
            actual = "No error message after a wrong password";
          }
        } else {
          status = "FAIL";
          actual = `"${submitLabel}" stays disabled with email and password filled`;
        }
        const file = await snap();
        record(
          { id: "wrong-password", screen: form.title, title: "Wrong password shows an error", status, expected: "Stays on the screen with a clear error message", actual, file },
          { severity, category: "Functional", confidence: 80, reasoning: "Logged in with the test email and a wrong password." },
          [...routeSteps, `Type "${email}" into Email`, "Type a wrong password", `Tap "${submitLabel}"`],
        );
      }
    }

    if (f.email && f.password && !risky && account.email && account.password) {
      const nodes = await reopen(form, "valid-login", "Login works with the test account");
      if (nodes) {
        await typeInto(fields(nodes).email!, account.email);
        await typeInto(fields(await stable()).password!, account.password);
        const ready = await stable();
        const s = fields(ready).submit;
        let status: TestResult["status"] = "FAIL";
        let actual = "";
        if (s && s.enabled) {
          const [x, y] = center(s);
          await ctx.device.tap(x, y);
          const r = await reaction(form, ready);
          if (r.navigated && !fields(r.nodes).password) {
            status = "PASS";
            actual = `Opened "${r.title}"`;
          } else {
            actual = r.messages.length ? `Stayed on ${form.title}: "${r.messages[0]}"` : "Stayed on the login screen with no message";
          }
        } else {
          actual = `"${submitLabel}" stays disabled with valid credentials`;
        }
        const file = await snap();
        record(
          { id: "valid-login", screen: form.title, title: "Login works with the test account", status, expected: "The app opens its home screen", actual, file },
          { severity: "BLOCKER", category: "Functional", confidence: 70, reasoning: "Used the email and password from the module's Test data. Check the account itself is valid and active." },
          [...routeSteps, "Type the test account email and password", `Tap "${submitLabel}"`],
        );
      }
    }
  }

  return { results, findings };
}
