/** Runs path steps and test-account logins on a phone (Android or iOS). */
import { center, sleep, type MobileDevice, type UiNode } from "../src/lib/android";
import { PASSWORD_HINT, type PathStep } from "../src/lib/flow";

const LOGIN_BUTTON = /^(log ?in|sign ?in|continue|submit|next|verify|proceed)$/i;

export type PathCtx = { device: MobileDevice; pkg: string; testData: string };

const appNodes = async (c: PathCtx) => (await c.device.nodes()).filter((n) => n.pkg === c.pkg);
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

async function stable(c: PathCtx) {
  let prev = "";
  for (let i = 0; i < 6; i++) {
    const nodes = await appNodes(c);
    const sig = nodes.map((n) => `${n.text}|${n.bounds[1]}`).join("\n");
    if (sig === prev) return nodes;
    prev = sig;
    await sleep(700);
  }
  return appNodes(c);
}

async function typeInto(c: PathCtx, n: UiNode, value: string) {
  const [x, y] = center(n);
  await c.device.tap(x, y);
  await c.device.clearField();
  await c.device.type(value);
  await c.device.hideKeyboard();
  await sleep(500);
}

/**
 * The element a step names: exact text first, then contains, for buttons, links, tabs and list rows.
 * exactOnly for optional steps, so a word inside a sentence ("…continue or switch…") is never tapped.
 */
function findByText(nodes: UiNode[], text: string, exactOnly = false) {
  const want = norm(text);
  const named = (n: UiNode) => [n.text, n.desc, n.id.split("/").pop() ?? ""].map(norm);
  return (
    nodes.find((n) => named(n).includes(want) && (n.clickable || !n.editable)) ??
    (exactOnly ? undefined : nodes.find((n) => named(n).some((v) => v && v.includes(want)) && !n.editable))
  );
}

function labelAbove(nodes: UiNode[], n: UiNode) {
  return (
    nodes
      .filter((o) => !o.editable && o.text && o.bounds[3] <= n.bounds[1] + 4 && n.bounds[1] - o.bounds[3] < 120)
      .sort((a, b) => b.bounds[3] - a.bounds[3])[0]?.text ?? ""
  );
}

export const testAccount = (testData: string) => ({
  email: testData.match(/([\w.+-]+@[\w-]+\.[\w.]+)/)?.[1],
  password: testData.match(/password\s*[:=]\s*(\S+)/i)?.[1],
  otp: testData.match(/otp\s*[:=]\s*(\d+)/i)?.[1],
});

/** Logs in on the current screen with the Test data account (and OTP, if the app asks for one). */
export async function loginHere(c: PathCtx): Promise<{ ok: boolean; why?: string }> {
  const acc = testAccount(c.testData);
  if (!acc.email || !acc.password) return { ok: false, why: "Test data has no email: / password: lines" };
  let nodes = await stable(c);
  const pw = nodes.find((n) => n.editable && n.password) ?? nodes.find((n) => n.editable && PASSWORD_HINT.test(`${n.text} ${n.desc} ${n.id} ${labelAbove(nodes, n)}`));
  if (!pw) return { ok: false, why: "No password field on this screen" };
  const user = nodes.filter((n) => n.editable && n !== pw && n.bounds[1] < pw.bounds[1]).sort((a, b) => b.bounds[1] - a.bounds[1])[0];
  if (!user) return { ok: false, why: "No email field above the password field" };
  await typeInto(c, user, acc.email);
  nodes = await stable(c);
  await typeInto(c, nodes.find((n) => n.editable && (n.password || n.bounds[1] === pw.bounds[1]))!, acc.password);
  nodes = await stable(c);
  const lowest = Math.max(...nodes.filter((n) => n.editable).map((n) => n.bounds[3]));
  const btn =
    nodes.find((n) => !n.editable && LOGIN_BUTTON.test((n.text || n.desc).trim()) && n.bounds[1] >= lowest) ??
    nodes.find((n) => !n.editable && n.clickable && LOGIN_BUTTON.test((n.text || n.desc).trim()));
  if (!btn) return { ok: false, why: "No Log in button found" };
  const [x, y] = center(btn);
  await c.device.tap(x, y);
  for (let i = 0; i < 10; i++) {
    await sleep(1500);
    nodes = await stable(c);
    const otp = nodes.find((n) => n.editable && /otp|code|pin|verif/i.test(`${n.text} ${n.desc} ${n.id} ${labelAbove(nodes, n)}`));
    if (otp && acc.otp) {
      await typeInto(c, otp, acc.otp);
      const go = findByText(await stable(c), "verify") ?? findByText(await stable(c), "continue") ?? findByText(await stable(c), "submit");
      if (go) await c.device.tap(...center(go));
      acc.otp = undefined; // once
      continue;
    }
    if (!nodes.some((n) => n.editable && n.password)) return { ok: true };
  }
  return { ok: false, why: "Still on the login screen after tapping Log in" };
}

/** Runs QA's path steps from the current screen. Returns the failing step, if any. */
export async function runPath(c: PathCtx, steps: PathStep[]): Promise<{ ok: true } | { ok: false; step: number; why: string }> {
  for (const [i, s] of steps.entries()) {
    const fail = (why: string) => ({ ok: false as const, step: i + 1, why });
    if (s.kind === "login") {
      const r = await loginHere(c);
      if (!r.ok) return fail(r.why ?? "Login failed");
    } else if (s.kind === "open") {
      await c.device.openUrl(s.target);
      await sleep(2500);
    } else if (s.kind === "tap") {
      let target: UiNode | undefined;
      // An optional step waits less: on builds without that screen it is simply skipped.
      for (let k = 0; k < (s.optional ? 2 : 4) && !target; k++) {
        target = findByText(await stable(c), s.text, s.optional);
        if (!target) await sleep(1000);
      }
      if (!target && s.optional) continue;
      if (!target) return fail(`"${s.text}" is not on the screen`);
      await c.device.tap(...center(target));
      await sleep(2000);
    } else if (s.kind === "type") {
      const nodes = await stable(c);
      const want = norm(s.field);
      const field = nodes.find((n) => n.editable && [n.text, n.desc, n.id, labelAbove(nodes, n)].some((v) => norm(v).includes(want)));
      if (!field) return fail(`No field "${s.field}" on the screen`);
      await typeInto(c, field, s.value);
    } else if (s.kind === "back") {
      await c.device.back();
      await sleep(1500);
    } else {
      await sleep(s.seconds * 1000);
    }
  }
  return { ok: true };
}
