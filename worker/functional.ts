/**
 * Functional tests for form screens found while exploring (login, forgot password, sign up…).
 *
 * Each test starts from a fresh app (data cleared), taps its way back to the form along the route
 * the explorer recorded, performs one scenario and checks what the app did: stayed and showed a
 * message, navigated, or did nothing. Only forms reached without typing a password are tested, so
 * nothing here changes data behind a login.
 */
import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Severity } from "@prisma/client";
import { center, label, sleep, type MobileDevice, type UiNode } from "../src/lib/android";
import { describeStep, EMAIL_HINT, PASSWORD_HINT, type PathStep } from "../src/lib/flow";
import { runPath } from "./mobile-path";

export type FormScreen = {
  title: string;
  route: string[];
  /** When set, `@path` replays only these steps (e.g. stop at an intermediate form on a longer path). */
  pathSteps?: PathStep[];
};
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
  /** QA's path to the module's screen, replayed for routes that start with "@path". */
  pathSteps: PathStep[];
  /** Logs in with the test account on the current screen; used for routes with "@login". */
  login: () => Promise<{ ok: boolean; why?: string }>;
  device: MobileDevice;
  pkg: string;
  dir: string;
  testData: string;
  useTestAccount: boolean;
  dangerous: RegExp;
  screenTitle: (nodes: UiNode[]) => string;
  note: (line: string) => Promise<void>;
  /**
   * When false, reopen the form without wiping app data (keep login). Used for Screen path runs and
   * when Fresh install is unticked — one continuous run instead of reinstall mid-flow.
   */
  resetBetweenTests?: boolean;
};

// Primary form actions: exact labels, or verb + rest ("Save …", "Update …").
const SUBMIT =
  /^(log ?in|sign ?in|send( code| link| otp)?|get otp|submit|continue|next|register|sign ?up|create account|reset( password)?|verify|(save|update|done)\b.*)$/i;
const WRONG_PASSWORD = "WrongPass9x"; // never a real password: adb input drops symbols anyway
const BAD_EMAIL = "qa.test";
// A message like "Saved" after bad input means the input was accepted, not rejected.
const SUCCESS = /\b(saved|success(fully)?|updated|sent|submitted|thank you|done|added|applied)\b/i;

export async function runFunctionalTests(forms: FormScreen[], ctx: Ctx) {
  const results: TestResult[] = [];
  const findings: FunctionalFinding[] = [];
  let shot = 0;

  const fromData = (re: RegExp) => ctx.testData.match(re)?.[1];
  const account = ctx.useTestAccount
    ? { email: fromData(/([\w.+-]+@[\w-]+\.[\w.]+)/), password: fromData(/password\s*[:=]\s*(\S+)/i) }
    : { email: undefined, password: undefined };

  /** Fresh app and the route to the form; one retry, since a replayed login can fail on a slow screen. */
  async function open(form: FormScreen): Promise<UiNode[] | null> {
    return (await openOnce(form)) ?? (await openOnce(form));
  }

  /** Opens the form for one test, or records the test as skipped (never drops it silently). */
  async function reopen(form: FormScreen, id: string, title: string) {
    const nodes = await open(form);
    if (!nodes) {
      results.push({ id, screen: form.title, title, status: "SKIP", expected: "", actual: "Could not reach the screen again (the route or login did not replay)" });
      await ctx.note(`Functional: "${title}" skipped; could not reach "${form.title}" again`);
    }
    return nodes;
  }

  async function openOnce(form: FormScreen): Promise<UiNode[] | null> {
    const wipe = ctx.resetBetweenTests !== false;

    // Already on this form (path one-pass) — test in place, no relaunch / reinstall.
    {
      const here = await stable();
      if (ctx.screenTitle(here) === form.title && here.some((n) => n.editable)) return here;
    }

    if (wipe) {
      await ctx.device.resetApp();
      await ctx.device.launch();
      await sleep(3000);
    } else {
      // Keep the live session: no data wipe, no cold start. Only relaunch if we left the app.
      const fg = await ctx.device.foreground();
      if (fg.pkg !== ctx.pkg) {
        await ctx.device.launch();
        await sleep(2000);
      }
    }

    for (const step of form.route) {
      if (step === "@login") {
        if (!(await ctx.login()).ok) return null;
        await sleep(1500);
        continue;
      }
      if (step === "@path") {
        const steps = form.pathSteps?.length ? form.pathSteps : ctx.pathSteps;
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
    // Title match, or same form fields still present after a soft path replay.
    if (ctx.screenTitle(nodes) === form.title) return nodes;
    if (!wipe && nodes.some((n) => n.editable) && form.route.includes("@path")) return nodes;
    return null;
  }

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

  async function typeInto(field: UiNode, value: string) {
    const [x, y] = center(field);
    await ctx.device.tap(x, y);
    await ctx.device.clearField();
    await ctx.device.type(value);
    await ctx.device.hideKeyboard();
    await sleep(600);
  }

  /** After a submit: wait for the app to react; report navigation and newly shown texts. */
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
    // A heading like "Reset password" above an email field does not make it a password field.
    const pwLabel = (n: UiNode) => /^(new |confirm |current )?password\b|^pin\b/.test(labelAbove(n));
    const password = edits.find((n) => n.password || (n !== email && (PASSWORD_HINT.test(hint(n)) || pwLabel(n))));
    const lowest = Math.max(0, ...edits.map((n) => n.bounds[3]));
    // The button is below the fields and tappable; a heading with the same words is not it.
    // Several can match ("Register" and a small "Already have an account? Login" link): the form's own button
    // is the biggest one, even while it is disabled until the form is valid.
    const named = (n: UiNode) => !n.editable && SUBMIT.test((n.text || n.desc).trim());
    const area = (n: UiNode) => (n.bounds[2] - n.bounds[0]) * (n.bounds[3] - n.bounds[1]);
    const biggest = (list: UiNode[]) => list.sort((x, y) => area(y) - area(x))[0];
    const submit =
      biggest(nodes.filter((n) => named(n) && (n.clickable || !n.enabled) && n.bounds[1] >= lowest)) ??
      biggest(nodes.filter((n) => named(n) && n.bounds[1] >= lowest)) ??
      nodes.find((n) => named(n) && n.clickable);
    return { edits, email, password, submit };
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

  for (const form of forms) {
    const routeSteps = [
      ctx.resetBetweenTests === false ? "Continue in the open app (keep login / data)" : "Install the build and open the app",
      ...form.route.flatMap((s) => (s === "@login" ? ["Log in with the test account"] : s === "@path" ? (form.pathSteps?.length ? form.pathSteps : ctx.pathSteps).map(describeStep) : [`Tap "${s}"`])),
    ];
    const first = await open(form);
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
    const risky = ctx.dangerous.test(submitLabel); // e.g. Register: only the empty-form check
    await ctx.note(`Functional: testing "${form.title}" (${f.edits.length} field(s), button "${submitLabel}")`);

    // 1. Password is masked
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

      // 2. Show/hide password toggle (an unlabelled tappable element inside or next to the field)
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

    // 3. Empty form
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

    // 4. Invalid email format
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

    // 5. Wrong password (login forms)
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

    // 6. Valid login with the test account (only when the run allows it)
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
