/**
 * Follows ordered story steps when Setup has no Screen path.
 * See checks look on the current screen (scrolling a little). Taps follow the story, then confirm the
 * screen the story says should open. Generic rules only:
 *  - an icon the story names ("Calendar icon") is found by its accessibility name, else among the unnamed
 *    icons in the top bar, in the order the story lists them;
 *  - a return tap ("Back … to return to Home") runs once the story moves on from the screen it closes;
 *  - when a tap does not open the screen the story names, the points about that screen are skipped, not failed;
 *  - "up to N months" checks the first and last month a list or calendar shows;
 *  - colour, icon and border rules are listed with a screenshot for a person to check.
 */
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { center, sleep, type UiNode } from "../src/lib/android";
import { STORY_PLACEHOLDER, storyLabelRoughlyVisible, storySlotPattern, subjectKind, type StoryAction } from "../src/lib/flow";

const subjectKindScreen = (name: string) => subjectKind(name) === "screen";
import { reachLoginWall } from "./auth-flow";
import { findAnyLabelWithScroll, reachScreen, scrollContent, type PathCtx } from "./mobile-path";
import type { TestResult } from "./functional";

type WalkCtx = PathCtx & {
  dir: string;
  screenTitle: (nodes: UiNode[]) => string;
  note: (line: string) => Promise<void>;
};

const JOURNEY_TAP = /^(log ?in|sign ?in|log ?out|sign ?out)$/i;
const UNSAFE_TAP = /delete|remove account|pay|purchase|place order|uninstall/i;
/** A tap that closes the current screen. */
const RETURN_TAP = /^(back|close|cancel|done|dismiss)$/i;
const ICON_NAME = /^(.+?)\s+icon$/i;
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

const appNodes = async (c: WalkCtx) => (await c.device.nodes()).filter((n) => n.pkg === c.pkg);

function screenHas(nodes: UiNode[], text: string) {
  const blob = [...nodes]
    .sort((a, b) => a.bounds[1] - b.bounds[1] || a.bounds[0] - b.bounds[0])
    .map((n) => `${n.text} ${n.desc}`.trim())
    .filter(Boolean)
    .join(" ");
  return storyLabelRoughlyVisible(blob, text);
}

/** Text on screen that shares the most words with what the story names ("Explore all" for "Explore More"). */
function closestIn(nodes: UiNode[], text: string) {
  const words = text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
  let best = "";
  let bestScore = 0;
  for (const label of nodes.map((n) => (n.text || n.desc).trim())) {
    if (!label || label.length > 40) continue;
    const have = label.toLowerCase().split(/[^a-z0-9]+/);
    // Shared words count; the story's first word counts double ("Explore" in "Explore More").
    const score = words.reduce((sum, w, i) => sum + (have.includes(w) ? (i === 0 ? 2 : 1) : 0), 0);
    if (score > bestScore) [best, bestScore] = [label, score];
  }
  return best;
}

async function snap(c: WalkCtx, shot: { n: number }) {
  const file = `fn-walk-${String(++shot.n).padStart(2, "0")}.png`;
  await writeFile(path.join(c.dir, file), await c.device.screenshot());
  return file;
}

const extent = (nodes: UiNode[]) => ({
  maxX: Math.max(1, ...nodes.map((n) => n.bounds[2])),
  maxY: Math.max(1, ...nodes.map((n) => n.bounds[3])),
});

/**
 * An icon the story names: by its accessibility name, else the unnamed icons in one row near the top,
 * matched in the order the story lists its icons (only when the counts agree).
 */
function findIcon(nodes: UiNode[], label: string, storyIcons: string[]): { node: UiNode; byPosition: boolean } | null {
  const name = label.match(ICON_NAME)?.[1];
  if (!name) return null;
  const words = name.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
  const named = nodes.find((n) => n.clickable && words.some((w) => `${n.id} ${n.desc} ${n.text}`.toLowerCase().includes(w)));
  if (named) return { node: named, byPosition: false };
  const { maxX, maxY } = extent(nodes);
  const unnamed = nodes.filter((n) => {
    const w = n.bounds[2] - n.bounds[0];
    const h = n.bounds[3] - n.bounds[1];
    return n.clickable && !n.editable && !n.text.trim() && !n.desc.trim() && n.bounds[3] < maxY * 0.3 && w > 0 && w < maxX * 0.2 && h < maxY * 0.08;
  });
  const rows = new Map<number, UiNode[]>();
  for (const n of unnamed) {
    const key = Math.round((n.bounds[1] + n.bounds[3]) / 2 / (maxY * 0.02));
    const row = rows.get(key) ?? [];
    if (!row.some((m) => m.bounds[0] === n.bounds[0])) row.push(n);
    rows.set(key, row);
  }
  const index = storyIcons.findIndex((icon) => icon.toLowerCase() === label.toLowerCase());
  for (const row of rows.values()) {
    if (row.length !== storyIcons.length || index < 0) continue;
    return { node: row.sort((a, b) => a.bounds[0] - b.bounds[0])[index], byPosition: true };
  }
  return null;
}

/** Month names a screen shows, as year * 12 + month, in screen order (top to bottom). */
function monthsOn(nodes: UiNode[], now: Date) {
  const out: { at: number; label: string; y: number }[] = [];
  for (const n of nodes) {
    const text = `${n.text} ${n.desc}`;
    for (const m of text.matchAll(/\b(january|february|march|april|may|june|july|august|september|october|november|december)\b(?:[\s,]+(\d{4}))?/gi)) {
      const month = MONTHS.indexOf(m[1].toLowerCase());
      const year = m[2] ? Number(m[2]) : now.getFullYear();
      out.push({ at: year * 12 + month, label: `${m[1]}${m[2] ? ` ${m[2]}` : ""}`, y: n.bounds[1] });
    }
  }
  return out.sort((a, b) => a.y - b.y);
}

export async function walkMobileStory(c: WalkCtx, actions: StoryAction[], opts: { stayLocal?: boolean; subjects?: string[] } = {}) {
  const stayLocal = opts.stayLocal === true;
  const subjects = (opts.subjects ?? []).filter(Boolean);
  /**
   * A screen the story is about: a subject, or one the story describes in its own part
   * ("Calendar View – …" after "opens the Calendar"). Any other destination is only checked to open.
   */
  const inScope = (screen: string, from: number) => {
    const want = screen.toLowerCase();
    if (subjects.some((subject) => subject.toLowerCase() === want)) return true;
    return actions.slice(from + 1).some((action) => (action.section ?? "").toLowerCase().split(/\s+[–—-]\s+/)[0].includes(want));
  };
  /** Whether the story says more about a screen than that it opens ("The Logs screen shows …"). */
  const hasPointsOn = (screen: string, from: number) =>
    actions.slice(from + 1).some((action) => (action.on ?? "").toLowerCase() === screen.toLowerCase());
  /** Another screen the walk is on to check the story's points about it; it returns to the subject after. */
  let visiting = "";
  /** The tap that opened each screen, to open it again for a later point about it. */
  const opensWith = new Map<string, StoryAction>();
  /** Back to the story's own screen after checking that another screen opens. */
  const returnToSubject = async (why = "the story only asks that this screen opens") => {
    const nodes = await appNodes(c);
    const subject = subjects.find((name) => subjectKindScreen(name));
    const control = subject ? nodes.find((n) => n.clickable && [n.text, n.desc].some((t) => t.trim().toLowerCase() === subject.toLowerCase())) : undefined;
    if (control) await c.device.tap(...center(control));
    else await c.device.back();
    await sleep(1200);
    await c.note(`Back to ${subject ? `"${subject}"` : "the previous screen"}: ${why}`);
  };
  const where = stayLocal ? "on the login or logout flow" : "on screen";
  const results: TestResult[] = [];
  const observed: string[] = [];
  const shot = { n: 0 };
  const push = async (id: string, title: string, status: TestResult["status"], expected: string, actual: string) => {
    const nodes = await appNodes(c);
    observed.push(nodes.map((n) => `${n.text} ${n.desc}`).join("\n"), actual);
    results.push({
      id,
      screen: c.screenTitle(nodes) || "Story",
      title,
      status,
      expected,
      actual,
      file: await snap(c, shot),
    });
    await c.note(`${status}  ${title}${status === "PASS" ? "" : ` — ${actual}`}`);
  };

  if (!actions.length) return { results, observed: "" };
  await c.note(`Story steps: ${actions.length} step(s) from the uploaded stories`);

  /** Icons each story part names, in order, for unnamed icons matched by position. */
  const iconsBySection = new Map<string, string[]>();
  for (const action of actions) {
    if (!ICON_NAME.test(action.text)) continue;
    const list = iconsBySection.get(action.section ?? "") ?? [];
    if (!list.some((item) => item.toLowerCase() === action.text.toLowerCase())) list.push(action.text);
    iconsBySection.set(action.section ?? "", list);
  }
  /** Screens opened by story taps, most recent last. */
  const opened: string[] = [];
  /** A return tap ("Back … to Home") held until the story moves on from the screen it closes. */
  let pendingReturn: { action: StoryAction; id: string; index: number } | null = null;
  /** A screen the story said a tap opens, which did not open: its points are skipped. */
  let blocked = "";

  /** The nearest label on this screen, looking one scroll further down too. */
  const closest = async (text: string) => {
    const here = await appNodes(c);
    await scrollContent(c, here, "up");
    const below = await appNodes(c);
    await scrollContent(c, below, "down");
    const hit = closestIn([...here, ...below], text);
    return hit ? ` (closest on screen: "${hit}")` : "";
  };

  const find = async (text: string, section: string | undefined) => {
    if (ICON_NAME.test(text)) {
      const icon = findIcon(await appNodes(c), text, iconsBySection.get(section ?? "") ?? []);
      if (icon) return icon;
    }
    const hit = await findAnyLabelWithScroll(c, [text], { scrolls: 3, exactOnly: true });
    return hit ? { node: hit.node, byPosition: false } : null;
  };

  const seen = async (text: string, section: string | undefined) => {
    if (screenHas(await appNodes(c), text)) return { ok: true, byPosition: false };
    if (ICON_NAME.test(text)) {
      const icon = findIcon(await appNodes(c), text, iconsBySection.get(section ?? "") ?? []);
      if (icon) return { ok: true, byPosition: icon.byPosition };
    }
    if (storySlotPattern(text)) {
      // A line with a slot ("Period in X days") cannot be searched for by name: scroll and read.
      let scrolled = 0;
      let ok = false;
      for (; scrolled < 3 && !ok; scrolled++) {
        await scrollContent(c, await appNodes(c), "up");
        ok = screenHas(await appNodes(c), text);
      }
      for (let i = 0; i < scrolled; i++) await scrollContent(c, await appNodes(c), "down");
      return { ok, byPosition: false };
    }
    const hit = await findAnyLabelWithScroll(c, [text], { scrolls: 2, exactOnly: true });
    return { ok: !!hit || screenHas(await appNodes(c), text), byPosition: false };
  };

  const tapStep = async (action: StoryAction, id: string, index: number) => {
    const title = action.expect ? `Story tap "${action.text}" opens "${action.expect}"` : `Story tap "${action.text}"`;
    let found = await find(action.text, action.section);
    if (!found && (await recover())) found = await find(action.text, action.section);
    if (!found) {
      const dialogOnly = /^(cancel|yes|no|confirm|ok|continue)$/i.test(action.text);
      await push(
        id,
        title,
        dialogOnly ? "SKIP" : "FAIL",
        `A control named "${action.text}"`,
        dialogOnly
          ? `"${action.text}" appears on a confirm dialog, which the journey checks`
          : ICON_NAME.test(action.text)
            ? `"${action.text}" was not found (no icon with that accessibility name, and the unnamed icons could not be matched)`
            : `"${action.text}" was not found${await closest(action.text)}`,
      );
      if (action.expect && !dialogOnly) blocked = action.expect;
      return;
    }
    const beforeNodes = await appNodes(c);
    const before = c.screenTitle(beforeNodes);
    const beforeText = beforeNodes.map((n) => `${n.text}|${n.desc}`).join("\n");
    await c.device.tap(...center(found.node));
    await sleep(1800);
    const fg = await c.device.foreground();
    const nodes = await appNodes(c);
    const after = c.screenTitle(nodes);
    const changed = fg.pkg !== c.pkg || after !== before || nodes.map((n) => `${n.text}|${n.desc}`).join("\n") !== beforeText;
    const expectOk = action.expect
      ? screenHas(nodes, action.expect) || after.toLowerCase().includes(action.expect.toLowerCase()) || fg.pkg !== c.pkg
      : changed || screenHas(nodes, action.text);
    const how = found.byPosition ? " (the icon has no accessibility label; matched by its position in the top bar)" : "";
    await push(
      id,
      title,
      expectOk ? "PASS" : "FAIL",
      action.expect ? `After "${action.text}", "${action.expect}" is shown` : `"${action.text}" responds`,
      (expectOk
        ? action.expect
          ? `Opened "${action.expect}"`
          : `Screen changed to "${after}"`
        : changed
          ? `Opened "${after}", not "${action.expect ?? action.text}"`
          : "Nothing happened: the screen stayed the same") + how,
    );
    if (fg.pkg !== c.pkg) {
      await c.device.launch();
      await sleep(1500);
    } else if (expectOk && action.expect && changed) {
      opensWith.set(action.expect.toLowerCase(), action);
      if (inScope(action.expect, index)) opened.push(after);
      else if (hasPointsOn(action.expect, index)) {
        // The story lists points about this screen: check them here, then go back.
        visiting = action.expect;
        await c.note(`On "${action.expect}" for the story's points about it`);
      } else await returnToSubject();
    } else if (!action.expect && after !== before) {
      await c.device.back();
      await sleep(800);
    }
    if (action.expect && !expectOk) blocked = action.expect;
    if (stayLocal) await reachLoginWall(c, c.note);
  };

  /** Leave the screen the story was on: run its held return tap, else go back once. */
  async function recover(): Promise<boolean> {
    if (pendingReturn) {
      const held = pendingReturn;
      pendingReturn = null;
      await tapStep(held.action, held.id, held.index);
      opened.pop();
      return true;
    }
    if (opened.length) {
      await c.device.back();
      await sleep(1000);
      opened.pop();
      return true;
    }
    return false;
  }

  for (const [index, action] of actions.entries()) {
    const id = `story-step-${index + 1}`;
    const on = action.on ?? "";
    // Done with the other screen's points: back to the subject before the next step.
    if (visiting && on.toLowerCase() !== visiting.toLowerCase()) {
      await returnToSubject(`done with the story's points about "${visiting}"`);
      visiting = "";
    }
    // A point about another screen listed later in the story: open that screen again first.
    if (on && !visiting && opensWith.has(on.toLowerCase()) && !(blocked && on.toLowerCase() === blocked.toLowerCase())) {
      const opener = opensWith.get(on.toLowerCase())!;
      const control = await find(opener.text, opener.section);
      if (control) {
        await c.device.tap(...center(control.node));
        await sleep(1800);
        visiting = on;
        await c.note(`Opened "${on}" again for the story's point about it`);
      }
    }
    if (blocked && ((action.section ?? "").toLowerCase().includes(blocked.toLowerCase()) || on.toLowerCase() === blocked.toLowerCase())) {
      await push(id, `Story ${action.kind} "${action.text}"`.slice(0, 140), "SKIP", `Checked on "${blocked}"`, `"${blocked}" did not open, so this was not checked`);
      continue;
    }
    // "Website URL" / "Web URL" in a story is a placeholder for a link, not text the app shows.
    if (STORY_PLACEHOLDER.test(action.text)) {
      await push(id, `Story ${action.kind} "${action.text}"`, "SKIP", `"${action.text}" is a placeholder in the story`, "Placeholder, not app text — covered by the create-account check");
      continue;
    }

    if (action.kind === "visual") {
      await push(id, `Story look: ${action.text}`.slice(0, 140), "SKIP", action.text, "Not readable from the screen text (look, colour, icon or layout): check the screenshot");
      continue;
    }

    if (action.kind === "range") {
      if (action.text !== "month" || !action.max) {
        await push(id, `Story limit: up to ${action.max} ${action.text}s`, "SKIP", `Up to ${action.max} ${action.text}s`, "QA Lens checks month limits only");
        continue;
      }
      const now = new Date();
      const current = now.getFullYear() * 12 + now.getMonth();
      const all = new Map<number, string>();
      let first: { at: number; label: string } | undefined;
      let swipes = 0;
      let idle = 0;
      for (let i = 0; i <= action.max + 4 && idle < 2; i++) {
        const nodes = await appNodes(c);
        const months = monthsOn(nodes, now);
        if (!first && months.length) first = months[0];
        const size = all.size;
        for (const m of months) all.set(m.at, m.label);
        idle = all.size === size && i > 0 ? idle + 1 : 0;
        await scrollContent(c, nodes, "up");
        swipes++;
      }
      for (let i = 0; i < swipes; i++) await scrollContent(c, await appNodes(c), "down");
      const sorted = [...all.entries()].sort((a, b) => a[0] - b[0]);
      const name = (at: number) => `${MONTHS[at % 12][0].toUpperCase()}${MONTHS[at % 12].slice(1)} ${Math.floor(at / 12)}`;
      const title = `Months shown: current month first, up to ${action.max} ahead`;
      const expected = `Starts at ${name(current)}, no earlier month, nothing after ${name(current + action.max)}`;
      if (!sorted.length) await push(id, title, "FAIL", expected, "No month names on this screen");
      else if (sorted[0][0] < current) await push(id, title, "FAIL", expected, `Shows ${sorted[0][1]}, before the current month`);
      else if (first && first.at !== current) await push(id, title, "FAIL", expected, `Opens on ${first.label}, not ${name(current)}`);
      else if (sorted[sorted.length - 1][0] > current + action.max) await push(id, title, "FAIL", expected, `Scrolls to ${sorted[sorted.length - 1][1]}, past the ${action.max}-month limit`);
      else await push(id, title, "PASS", expected, `Shows ${sorted.map(([, label]) => label).join(", ")}`);
      continue;
    }

    if (action.kind === "see") {
      let hit = await seen(action.text, action.section);
      if (!hit.ok && (await recover())) hit = await seen(action.text, action.section);
      await push(
        id,
        `Story point visible ("${action.text}")`,
        hit.ok ? "PASS" : "FAIL",
        `"${action.text}" is ${where}`,
        hit.ok
          ? hit.byPosition
            ? "Found by position in the top bar (the icon has no accessibility label)"
            : "Found"
          : `Could not find "${action.text}" ${where}${await closest(action.text)}`,
      );
      continue;
    }

    if (action.kind === "reach") {
      if (stayLocal) {
        const local = screenHas(await appNodes(c), action.text) || !!(await findAnyLabelWithScroll(c, [action.text], { scrolls: 2, exactOnly: true }));
        await push(
          id,
          `Story goes to "${action.text}"`,
          local ? "PASS" : "FAIL",
          `Reach "${action.text}" from the login or logout flow`,
          local ? `Found "${action.text}"` : `"${action.text}" was not on the login or logout flow`,
        );
        continue;
      }
      const reached = await reachScreen(c, action.text);
      await push(id, `Story goes to "${action.text}"`, reached.ok ? "PASS" : "FAIL", `Reach "${action.text}"`, reached.ok ? `Reached "${action.text}"` : reached.why);
      continue;
    }

    if (JOURNEY_TAP.test(action.text)) {
      await push(id, `Story tap "${action.text}"`, "SKIP", "Login and logout journeys cover this control", "Left to the login or logout journey");
      continue;
    }
    if (UNSAFE_TAP.test(action.text)) {
      await push(id, `Story tap "${action.text}"`, "SKIP", "Safe story tap", "This control can change or remove data, so it was not tapped");
      continue;
    }
    if (RETURN_TAP.test(action.text) && action.expect && opened.length) {
      // The story lists the way back first: check the rest of this screen, then use it.
      if (pendingReturn) await recover();
      pendingReturn = { action, id, index };
      continue;
    }
    await tapStep(action, id, index);
  }
  if (pendingReturn) await recover();
  if (visiting) await returnToSubject(`done with the story's points about "${visiting}"`);

  return { results, observed: observed.join("\n") };
}
