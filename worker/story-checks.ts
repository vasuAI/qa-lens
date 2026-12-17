/**
 * Story checks used only when Setup has no Screen path.
 * Headings give the minimum journey. Extra acceptance lines add the matching UI and validation checks.
 */
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { center, sleep, type UiNode } from "../src/lib/android";
import { EMAIL_HINT, PASSWORD_HINT, STORY_PLACEHOLDER, screenLabelsToCheck, storyLabelRoughlyVisible, type StoryPlan } from "../src/lib/flow";
import { reachLoginWall } from "./auth-flow";
import type { PathCtx } from "./mobile-path";
import type { TestResult } from "./functional";

type StoryCtx = PathCtx & {
  dir: string;
  screenTitle: (nodes: UiNode[]) => string;
  note: (line: string) => Promise<void>;
};

const appNodes = async (c: StoryCtx) => (await c.device.nodes()).filter((n) => n.pkg === c.pkg);

async function stable(c: StoryCtx) {
  let prev = "";
  for (let i = 0; i < 5; i++) {
    const nodes = await appNodes(c);
    const sig = nodes.map((n) => `${n.text}|${n.bounds[1]}`).join("\n");
    if (sig === prev) return nodes;
    prev = sig;
    await sleep(600);
  }
  return appNodes(c);
}

function visibleText(nodes: UiNode[]) {
  return nodes.map((n) => `${n.text} ${n.desc}`.trim()).filter(Boolean).join("\n");
}

function screenBlob(nodes: UiNode[]) {
  return [...nodes]
    .sort((a, b) => a.bounds[1] - b.bounds[1] || a.bounds[0] - b.bounds[0])
    .map((n) => `${n.text} ${n.desc}`.trim())
    .filter(Boolean)
    .join(" ");
}

function shownError(nodes: UiNode[]) {
  return nodes
    .map((n) => (n.text || n.desc).trim())
    .find((text) => /\b(incorrect|invalid|required|must|not found|wrong|error)\b/i.test(text)) ?? "";
}

/** The short label just above a field ("Password", "Email"): a shown password has no other name on iOS. */
function labelAbove(nodes: UiNode[], field: UiNode) {
  return (
    nodes
      .filter((o) => !o.editable && (o.text || o.desc).trim() && o.bounds[3] <= field.bounds[1] + 4 && field.bounds[1] - o.bounds[3] < 160)
      .sort((a, b) => b.bounds[3] - a.bounds[3])[0]?.text ?? ""
  );
}

function loginFields(nodes: UiNode[]) {
  const edits = nodes.filter((n) => n.editable);
  const password =
    edits.find((n) => n.password) ??
    edits.find((n) => PASSWORD_HINT.test(`${n.text} ${n.desc} ${n.id}`)) ??
    edits.find((n) => PASSWORD_HINT.test(labelAbove(nodes, n)));
  const user =
    edits.find((n) => n !== password && EMAIL_HINT.test(`${n.text} ${n.desc} ${n.id}`)) ??
    edits.find((n) => n !== password && /phone/i.test(`${n.text} ${n.desc} ${n.id}`)) ??
    edits.filter((n) => n !== password).sort((a, b) => a.bounds[1] - b.bounds[1])[0];
  // iOS React Native buttons are plain "Other" elements: match the label, desc or id, and prefer the lowest one
  // (the button under the form, not a heading such as "Log in" above it).
  const submit = nodes
    .filter((n) => !n.editable && [n.text, n.desc, n.id].some((v) => /^(log ?in|sign ?in)$/i.test((v || "").trim())))
    .sort((a, b) => b.bounds[1] - a.bounds[1])[0];
  return { user, password, submit };
}

/**
 * The eye / show-password control: a named node, else the small control on the field's row just to its right
 * (on iOS the secure field's box stops before the icon, so a tap inside the field never reaches it).
 */
function eyeControl(nodes: UiNode[], field: UiNode): [number, number] {
  const named = nodes.find((n) => n !== field && !n.editable && /eye|show|hide|visib|toggle/i.test(`${n.text} ${n.desc} ${n.id}`));
  if (named) return [...center(named)] as [number, number];
  const midY = (field.bounds[1] + field.bounds[3]) / 2;
  const fieldH = field.bounds[3] - field.bounds[1];
  const beside = nodes
    .filter((n) => {
      if (n === field || n.editable) return false;
      const w = n.bounds[2] - n.bounds[0];
      const h = n.bounds[3] - n.bounds[1];
      const cy = (n.bounds[1] + n.bounds[3]) / 2;
      return Math.abs(cy - midY) <= Math.max(30, fieldH) && n.bounds[0] >= field.bounds[2] - 30 && w > 0 && w < 240 && h < 240;
    })
    .sort((a, b) => a.bounds[0] - b.bounds[0])[0];
  if (beside) return [...center(beside)] as [number, number];
  return [Math.round(field.bounds[0] + (field.bounds[2] - field.bounds[0]) * 0.92), Math.round(midY)];
}

/** Fields after closing the keyboard when needed: an open keyboard can scroll the Login button out of view. */
async function liveFields(c: StoryCtx) {
  let nodes = await stable(c);
  let fields = loginFields(nodes);
  if (!fields.submit || !fields.user || !fields.password) {
    await c.device.hideKeyboard().catch(() => {});
    await sleep(500);
    nodes = await stable(c);
    fields = loginFields(nodes);
  }
  return { nodes, fields };
}

/** Text of the screen without field values, to tell whether a tap changed anything. */
function screenSig(nodes: UiNode[]) {
  return nodes
    .filter((n) => !n.editable)
    .map((n) => `${n.text} ${n.desc}`.trim())
    .filter(Boolean)
    .join("|");
}

async function typeInto(c: StoryCtx, field: UiNode, value: string) {
  await c.device.tap(...center(field));
  await sleep(300);
  await c.device.clearField();
  await c.device.type(value);
  await sleep(300);
  await c.device.hideKeyboard();
  await sleep(400);
}

async function snap(c: StoryCtx, shot: { n: number }) {
  const file = `fn-story-${String(++shot.n).padStart(2, "0")}.png`;
  await writeFile(path.join(c.dir, file), await c.device.screenshot());
  return file;
}

function messageFor(plan: StoryPlan, pattern: RegExp) {
  return plan.messages.find((message) => pattern.test(message));
}

/** Login-screen checks from the uploaded stories. Leaves the app on the login wall when it can. */
export async function runMobileStoryChecks(c: StoryCtx, plan: StoryPlan) {
  const results: TestResult[] = [];
  const observed: string[] = [];
  const shot = { n: 0 };
  const push = async (id: string, title: string, status: TestResult["status"], expected: string, actual: string) => {
    const nodes = await stable(c);
    observed.push(visibleText(nodes), actual);
    results.push({
      id,
      screen: c.screenTitle(nodes) || "Login",
      title,
      status,
      expected,
      actual,
      file: await snap(c, shot),
    });
    await c.note(`${status}  ${title}${status === "PASS" ? "" : ` — ${actual}`}`);
  };

  if (!plan.checks.some((check) => check !== "logout-dialog")) {
    return { results, observed: observed.join("\n") };
  }

  const wall = await reachLoginWall(c, c.note);
  if (!wall.ok) {
    await push("story-login-wall", "Reach login screen for story checks", "FAIL", "Login screen from the uploaded stories", wall.why);
    return { results, observed: observed.join("\n") };
  }

  let nodes = await stable(c);
  observed.push(visibleText(nodes));

  if (plan.checks.includes("login-ui")) {
    const labels = screenLabelsToCheck(plan, "app");
    if (!labels.length) {
      await push("story-login-ui", "Login screen shows the story labels", "SKIP", "Labels named in the story", "Story named no short login labels");
    } else {
      const missing = labels.filter((label) => !storyLabelRoughlyVisible(screenBlob(nodes), label));
      await push(
        "story-login-ui",
        "Login screen shows the story labels",
        missing.length ? "FAIL" : "PASS",
        labels.join(", "),
        missing.length ? `Not on screen: ${missing.join(", ")}` : "Story labels are on the login screen",
      );
    }
  }

  const fields = loginFields(nodes);
  if (fields.password) {
    await typeInto(c, fields.password, "Abc12345");
    nodes = await stable(c);
    const maskedField = loginFields(nodes).password;
    const masked = !!maskedField && (maskedField.password || /^[•*●·]+$/.test(maskedField.text.trim()));
    await push("story-password-mask", "Password is hidden while typing", masked ? "PASS" : "FAIL", "Typed password shows as dots", masked ? "Shown as dots" : "Password was visible");
    const eyeTap = maskedField ? eyeControl(nodes, maskedField) : null;
    if (eyeTap && maskedField && plan.checks.includes("password-toggle")) {
      await c.device.tap(...eyeTap);
      await sleep(700);
      const sameSpot = (ns: UiNode[]) =>
        ns.find((n) => n.editable && Math.abs(n.bounds[1] - maskedField.bounds[1]) < 40 && Math.abs(n.bounds[0] - maskedField.bounds[0]) < 40) ??
        loginFields(ns).password;
      const shown = sameSpot(await stable(c));
      const cleared = !!shown && !shown.text.trim();
      const visible = !!shown && /Abc12345/.test(shown.text);
      await c.device.tap(...eyeTap);
      await sleep(700);
      let hidden = sameSpot(await stable(c));
      const back = !!hidden && (hidden.password || /^[•*●·]+$/.test(hidden.text.trim()));
      // Never leave the password shown: later steps (and the login journey) look for a secure field.
      if (hidden && !hidden.password && /Abc12345/.test(hidden.text)) {
        await c.device.tap(...eyeTap);
        await sleep(700);
        hidden = sameSpot(await stable(c));
      }
      await push(
        "story-password-eye",
        "Eye icon shows and hides the password",
        visible && back ? "PASS" : "FAIL",
        "First tap shows the typed password, second tap hides it again",
        visible && back
          ? "Works"
          : cleared
            ? "Tapping the eye icon cleared the typed password instead of showing it"
            : !visible
              ? "First tap did not show the typed password"
              : "Second tap did not hide the password again",
      );
    } else if (plan.checks.includes("password-toggle")) {
      await push("story-password-eye", "Eye icon shows and hides the password", "SKIP", "Eye icon beside the password", "No password field for the eye icon");
    }
  }
  // Checks that never submit run first: a submit leaves an error (e.g. Invalid credentials) on screen.
  if (plan.checks.includes("blur-required")) {
    await reachLoginWall(c, c.note);
    nodes = await stable(c);
    const user = loginFields(nodes).user;
    if (user) {
      await c.device.tap(...center(user));
      await sleep(300);
      await c.device.clearField();
      await c.device.hideKeyboard();
      const other = nodes.find((n) => !n.editable && (n.text || n.desc).trim() && n.bounds[1] < user.bounds[1]);
      if (other) await c.device.tap(...center(other));
      else await c.device.tap(Math.round((user.bounds[0] + user.bounds[2]) / 2), Math.max(20, user.bounds[1] - 80));
      await sleep(900);
      nodes = await stable(c);
      const expected = messageFor(plan, /^(?!.*password).*required/i) ?? messageFor(plan, /required/i) ?? "A required-field message";
      const shown = visibleText(nodes);
      const ok = shown.toLowerCase().includes(expected.toLowerCase()) || /\brequired\b/i.test(shown);
      await push(
        "story-blur-required",
        "Empty field shows a required message after leaving it",
        ok ? "PASS" : "FAIL",
        expected,
        ok ? "Required message shown" : shownError(nodes) || "No required message after leaving the empty field",
      );
    }
    nodes = await stable(c);
    const password = loginFields(nodes).password;
    if (password) {
      await c.device.tap(...center(password));
      await sleep(300);
      await c.device.clearField();
      await c.device.hideKeyboard();
      const other = nodes.find((n) => !n.editable && (n.text || n.desc).trim() && n.bounds[1] < password.bounds[1]);
      if (other) await c.device.tap(...center(other));
      else await c.device.tap(Math.round((password.bounds[0] + password.bounds[2]) / 2), Math.max(20, password.bounds[1] - 80));
      await sleep(900);
      nodes = await stable(c);
      const expected = messageFor(plan, /password is required/i) ?? messageFor(plan, /required/i) ?? "Password is required";
      const shown = visibleText(nodes);
      const ok = shown.toLowerCase().includes(expected.toLowerCase()) || /\bpassword is required\b/i.test(shown) || /\brequired\b/i.test(shown);
      await push(
        "story-password-required",
        "Empty password shows a required message after leaving it",
        ok ? "PASS" : "FAIL",
        expected,
        ok ? "Required message shown" : shownError(nodes) || "No required message after leaving the empty password",
      );
    }
  }

  if (fields.user && fields.password) {
    await reachLoginWall(c, c.note);
    ({ nodes } = await liveFields(c));
    const live = loginFields(nodes);
    const email = c.testData.match(/([\w.+-]+@[\w-]+\.[\w.]+)/)?.[1] || "qa.story@example.com";
    if (live.user && live.password && live.submit) {
      await typeInto(c, live.user, email);
      nodes = await stable(c);
      const password = loginFields(nodes).password;
      if (password) await typeInto(c, password, "WrongPass9x");
      ({ nodes } = await liveFields(c));
      const submit = loginFields(nodes).submit;
      if (!submit) {
        await push("story-wrong-password", "Wrong password shows an error", "SKIP", "Invalid Credentials", "No Login button found after filling the form");
      } else {
      await c.device.tap(...center(submit));
      await sleep(1400);
      nodes = await stable(c);
      const expected = messageFor(plan, /invalid credentials|incorrect|wrong (email|password|credentials)|not match/i) ?? "An invalid-credentials message";
      const shown = visibleText(nodes);
      const stayed = !!loginFields(nodes).password;
      const ok = stayed && (shown.toLowerCase().includes(expected.toLowerCase()) || /\b(invalid|incorrect|wrong)\b/i.test(shown));
      await push("story-wrong-password", "Wrong password shows an error", ok ? "PASS" : "FAIL", expected, ok ? shownError(nodes) || "Invalid credentials message shown" : stayed ? shownError(nodes) || "Stayed on login but the story message was not shown" : "Left the login screen after a wrong password");
      }
    } else {
      await push("story-wrong-password", "Wrong password shows an error", "SKIP", "Invalid Credentials", "Email, password or Login button was not found on the login screen");
    }
  }
  if (plan.checks.includes("login-button")) {
    await reachLoginWall(c, c.note);
    ({ nodes } = await liveFields(c));
    const liveButton = loginFields(nodes);
    if (!liveButton.submit) {
      await push("story-login-button", "Login stays off until both fields are filled", "SKIP", "Login button", "No Login button on the screen");
    } else {
    for (const field of [liveButton.user, liveButton.password]) {
      if (!field) continue;
      await c.device.tap(...center(field));
      await sleep(250);
      await c.device.clearField();
    }
    await c.device.hideKeyboard();
    nodes = await stable(c);
    const empty = loginFields(nodes);
    let emptyOff = !!empty.submit && !empty.submit.enabled;
    let emptyHow = emptyOff ? "disabled" : "enabled";
    if (empty.submit && empty.submit.enabled) {
      // React Native on iOS reports every button as enabled. Tap it: a disabled button does nothing.
      const before = screenSig(nodes);
      await c.device.tap(...center(empty.submit));
      await sleep(1200);
      nodes = await stable(c);
      emptyOff = !!loginFields(nodes).password && screenSig(nodes) === before;
      emptyHow = emptyOff ? "tap did nothing (acts disabled)" : `tap responded${shownError(nodes) ? ` ("${shownError(nodes)}")` : ""}`;
      await reachLoginWall(c, c.note);
      nodes = await stable(c);
    }
    const refreshed = loginFields(nodes);
    if (refreshed.user && refreshed.password) {
      liveButton.user = refreshed.user;
      liveButton.password = refreshed.password;
    }
    if (liveButton.user && liveButton.password) {
      await typeInto(c, liveButton.user, "qa.story@example.com");
      nodes = await stable(c);
      const again = loginFields(nodes);
      if (again.password) await typeInto(c, again.password, "Password1");
      nodes = await stable(c);
    }
    const filled = (await liveFields(c)).fields.submit;
    const filledOn = !!filled && filled.enabled;
    await push(
      "story-login-button",
      "Login stays off until both fields are filled",
      emptyOff && filledOn ? "PASS" : "FAIL",
      "Login disabled when empty, enabled after email/phone and password",
      `Empty: ${emptyHow}; filled: ${filledOn ? "enabled" : "disabled or missing"}`,
    );
    }
  }

  if (plan.checks.includes("password-length")) {
    const wallAgain = await reachLoginWall(c, c.note);
    nodes = await stable(c);
    const live = loginFields(nodes);
    if (!wallAgain.ok || !live.user || !live.password) {
      await push("story-password-length", "Short password is rejected", "SKIP", "Password length message", "Login fields were not available");
    } else {
      const min = plan.passwordMin ?? 8;
      const short = "A1".padEnd(Math.max(1, min - 1), "b").slice(0, Math.max(1, min - 1));
      await typeInto(c, live.user, "qa.story@example.com");
      nodes = await stable(c);
      const password = loginFields(nodes).password;
      if (password) await typeInto(c, password, short);
      ({ nodes } = await liveFields(c));
      const submit = loginFields(nodes).submit;
      if (submit) {
        await c.device.tap(...center(submit));
        await sleep(1200);
      }
      nodes = await stable(c);
      const expected = messageFor(plan, /character|between/i) ?? `Password shorter than ${min} characters is rejected`;
      const shown = visibleText(nodes);
      const ok = shown.toLowerCase().includes(expected.toLowerCase()) || /\b(character|between|at least)\b/i.test(shown);
      await push(
        "story-password-length",
        "Short password is rejected",
        ok ? "PASS" : "FAIL",
        expected,
        ok ? shownError(nodes) || "Password length message shown" : shownError(nodes) || `No length message after a ${short.length}-character password`,
      );
    }
    if (plan.passwordMax) {
      const wallLong = await reachLoginWall(c, c.note);
      nodes = await stable(c);
      const liveLong = loginFields(nodes);
      if (!wallLong.ok || !liveLong.user || !liveLong.password) {
        await push("story-password-max", "Password longer than the story maximum is rejected", "SKIP", "Password length message", "Login fields were not available");
      } else {
        const long = `Aa1${"x".repeat(plan.passwordMax)}`;
        await typeInto(c, liveLong.user, "qa.story@example.com");
        nodes = await stable(c);
        const password = loginFields(nodes).password;
        if (password) await typeInto(c, password, long);
        ({ nodes } = await liveFields(c));
        const submit = loginFields(nodes).submit;
        if (submit) {
          await c.device.tap(...center(submit));
          await sleep(1200);
        }
        nodes = await stable(c);
        const expected = messageFor(plan, /character|between/i) ?? `Password longer than ${plan.passwordMax} characters is rejected`;
        const shown = visibleText(nodes);
        const ok = shown.toLowerCase().includes(expected.toLowerCase()) || /\b(character|between|at most)\b/i.test(shown);
        await push(
          "story-password-max",
          "Password longer than the story maximum is rejected",
          ok ? "PASS" : "FAIL",
          expected,
          ok ? shownError(nodes) || "Password length message shown" : shownError(nodes) || `No length message after a ${long.length}-character password`,
        );
      }
    }
  }

  if (plan.messages.some((message) => /valid email/i.test(message))) {
    await reachLoginWall(c, c.note);
    nodes = await stable(c);
    const live = loginFields(nodes);
    if (!live.user || !live.password) {
      await push("story-invalid-email", "Invalid email format is rejected", "SKIP", "Valid email message", "Login fields were not available");
    } else {
      await typeInto(c, live.user, "qa.test");
      nodes = await stable(c);
      const password = loginFields(nodes).password;
      if (password) await typeInto(c, password, "Password1");
      ({ nodes } = await liveFields(c));
      const submit = loginFields(nodes).submit;
      if (submit) {
        await c.device.tap(...center(submit));
        await sleep(1200);
      }
      nodes = await stable(c);
      const expected = messageFor(plan, /valid email/i) ?? "A valid-email message";
      const shown = visibleText(nodes);
      const ok = shown.toLowerCase().includes(expected.toLowerCase()) || /\bvalid email\b/i.test(shown);
      await push(
        "story-invalid-email",
        "Invalid email format is rejected",
        ok ? "PASS" : "FAIL",
        expected,
        ok ? shownError(nodes) || "Email format message shown" : shownError(nodes) || "No valid-email message for qa.test",
      );
    }
  }

  if (plan.checks.includes("invalid-phone")) {
    await reachLoginWall(c, c.note);
    nodes = await stable(c);
    const live = loginFields(nodes);
    const phoneField = live.user && /phone/i.test(`${live.user.text} ${live.user.desc} ${live.user.id} ${visibleText(nodes)}`) ? live.user : null;
    if (!phoneField) {
      await push("story-invalid-phone", "Invalid phone number is rejected", "SKIP", "Phone validation", "Login field on screen is not a phone field");
    } else {
      await typeInto(c, phoneField, "12345");
      if (live.password) await typeInto(c, live.password, "Password1");
      ({ nodes } = await liveFields(c));
      const submit = loginFields(nodes).submit;
      if (submit && submit.enabled) {
        await c.device.tap(...center(submit));
        await sleep(1200);
      }
      nodes = await stable(c);
      const expected = messageFor(plan, /phone/i) ?? "A phone-format message";
      const shown = visibleText(nodes);
      const ok = shown.toLowerCase().includes(expected.toLowerCase()) || /\b(valid phone|phone number)\b/i.test(shown);
      await push(
        "story-invalid-phone",
        "Invalid phone number is rejected",
        ok ? "PASS" : "FAIL",
        expected,
        ok ? "Phone validation shown" : "No phone-format message for 12345",
      );
    }
  }

  if (plan.checks.includes("create-account")) {
    await reachLoginWall(c, c.note);
    nodes = await stable(c);
    const control =
      nodes.find((n) => (/create .*account|register|sign ?up|didn.?t have an account/i.test(`${n.text} ${n.desc}`) || STORY_PLACEHOLDER.test((n.text || n.desc).trim())) && (n.clickable || /^(here|register|sign ?up)$/i.test((n.text || n.desc).trim()))) ??
      (nodes.some((n) => /create .*account|didn.?t have an account/i.test(`${n.text} ${n.desc}`))
        ? nodes.find((n) => /^(here|register|sign ?up|click here|tap here)$/i.test((n.text || n.desc).trim()))
        : undefined);
    if (!control) {
      await push("story-create-account", "Create account or Register opens", "FAIL", "A create-account or Register control", "No matching control on the login screen");
    } else {
      const before = c.screenTitle(nodes);
      await c.device.tap(...center(control));
      await sleep(1800);
      const fg = await c.device.foreground();
      nodes = await stable(c);
      const moved = fg.pkg !== c.pkg || c.screenTitle(nodes) !== before;
      await push(
        "story-create-account",
        "Create account or Register opens",
        moved ? "PASS" : "FAIL",
        "Tapping the story's create-account control leaves the login form",
        moved ? (fg.pkg !== c.pkg ? `Opened ${fg.pkg}` : `Opened "${c.screenTitle(nodes)}"`) : "Login screen did not change",
      );
      if (fg.pkg !== c.pkg) {
        await c.device.launch();
        await sleep(1500);
      } else {
        await c.device.back();
        await sleep(1000);
      }
    }
  }

  observed.push(visibleText(await stable(c)));
  return { results, observed: observed.join("\n") };
}
