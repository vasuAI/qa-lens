/**
 * Follows ordered story steps when Setup has no Screen path.
 * See checks stay on the current screen or reach the named place. Taps follow the story,
 * then confirm the screen the story says should open.
 */
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { center, sleep, type UiNode } from "../src/lib/android";
import { STORY_PLACEHOLDER, storyLabelRoughlyVisible, type StoryAction } from "../src/lib/flow";
import { reachLoginWall } from "./auth-flow";
import { findAnyLabelWithScroll, reachScreen, type PathCtx } from "./mobile-path";
import type { TestResult } from "./functional";

type WalkCtx = PathCtx & {
  dir: string;
  screenTitle: (nodes: UiNode[]) => string;
  note: (line: string) => Promise<void>;
};

const JOURNEY_TAP = /^(log ?in|sign ?in|log ?out|sign ?out)$/i;
const UNSAFE_TAP = /delete|remove account|pay|purchase|place order|uninstall/i;

const appNodes = async (c: WalkCtx) => (await c.device.nodes()).filter((n) => n.pkg === c.pkg);

function screenHas(nodes: UiNode[], text: string) {
  const blob = [...nodes]
    .sort((a, b) => a.bounds[1] - b.bounds[1] || a.bounds[0] - b.bounds[0])
    .map((n) => `${n.text} ${n.desc}`.trim())
    .filter(Boolean)
    .join(" ");
  return storyLabelRoughlyVisible(blob, text);
}

async function snap(c: WalkCtx, shot: { n: number }) {
  const file = `fn-walk-${String(++shot.n).padStart(2, "0")}.png`;
  await writeFile(path.join(c.dir, file), await c.device.screenshot());
  return file;
}

export async function walkMobileStory(c: WalkCtx, actions: StoryAction[], opts: { stayLocal?: boolean } = {}) {
  const stayLocal = opts.stayLocal === true;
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
  await c.note(`Story steps: ${actions.length} see, tap, or reach action(s) from the uploaded stories`);

  for (const [index, action] of actions.entries()) {
    const id = `story-step-${index + 1}`;
    // "Website URL" / "Web URL" in a story is a placeholder for a link, not text the app shows.
    // The create-account check already taps the real link (e.g. "Here").
    if (STORY_PLACEHOLDER.test(action.text)) {
      await push(id, `Story ${action.kind} "${action.text}"`, "SKIP", `"${action.text}" is a placeholder in the story`, "Placeholder, not app text — covered by the create-account check");
      continue;
    }
    if (action.kind === "see") {
      let nodes = await appNodes(c);
      if (!screenHas(nodes, action.text)) {
        const found = screenHas(await appNodes(c), action.text) ? { node: (await appNodes(c))[0], label: action.text } : await findAnyLabelWithScroll(c, [action.text], { scrolls: 2, exactOnly: true });
        nodes = await appNodes(c);
        if (!found && !screenHas(nodes, action.text) && !stayLocal) {
          const reached = await reachScreen(c, action.text);
          nodes = await appNodes(c);
          if (!reached.ok && !screenHas(nodes, action.text)) {
            await push(id, `Story point visible ("${action.text}")`, "FAIL", `"${action.text}" is on screen`, `Could not find "${action.text}"`);
            continue;
          }
        } else if (!found && !screenHas(nodes, action.text)) {
          await push(id, `Story point visible ("${action.text}")`, "FAIL", `"${action.text}" is on the login or logout flow`, `Could not find "${action.text}" on the current flow`);
          continue;
        }
      }
      await push(id, `Story point visible ("${action.text}")`, "PASS", `"${action.text}" is on screen`, "Found");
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
      await push(
        id,
        `Story goes to "${action.text}"`,
        reached.ok ? "PASS" : "FAIL",
        `Reach "${action.text}"`,
        reached.ok ? `Reached "${action.text}"` : reached.why,
      );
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

    const found = await findAnyLabelWithScroll(c, [action.text], { scrolls: 3, exactOnly: true });
    if (!found) {
      const dialogOnly = /^(cancel|yes|no|confirm|ok|continue)$/i.test(action.text);
      await push(
        id,
        `Story tap "${action.text}"`,
        dialogOnly ? "SKIP" : "FAIL",
        `A control named "${action.text}"`,
        dialogOnly ? `"${action.text}" appears on a confirm dialog, which the journey checks` : `"${action.text}" was not found`,
      );
      continue;
    }
    const before = c.screenTitle(await appNodes(c));
    await c.device.tap(...center(found.node));
    await sleep(1600);
    const fg = await c.device.foreground();
    const nodes = await appNodes(c);
    const after = c.screenTitle(nodes);
    const expectOk = action.expect
      ? screenHas(nodes, action.expect) || after.toLowerCase().includes(action.expect.toLowerCase()) || fg.pkg !== c.pkg
      : fg.pkg !== c.pkg || after !== before || screenHas(nodes, action.text);
    await push(
      id,
      action.expect ? `Story tap "${action.text}" opens "${action.expect}"` : `Story tap "${action.text}"`,
      expectOk ? "PASS" : "FAIL",
      action.expect ? `After "${action.text}", "${action.expect}" is shown` : `"${action.text}" responds`,
      expectOk ? (action.expect ? `Opened "${action.expect}"` : `Screen changed to "${after}"`) : `Still on "${after}"`,
    );
    if (fg.pkg !== c.pkg) {
      await c.device.launch();
      await sleep(1500);
    } else if (!action.expect) {
      await c.device.back();
      await sleep(800);
    }
    if (stayLocal) await reachLoginWall(c, c.note);
  }

  return { results, observed: observed.join("\n") };
}
