/** Runs path steps and test-account logins on a phone (Android or iOS). */
import { center, sleep, type MobileDevice, type UiNode } from "../src/lib/android";
import { PASSWORD_HINT, type PathStep } from "../src/lib/flow";

/** Prefer real login CTAs — never "Continue"/"Next" (those are onboarding). */
const LOGIN_SUBMIT =
  /^(log ?in|sign ?in|iniciar sesi[oó]n|acceder|entrar|connecter|anmelden|acessar)$/i;
const LOGIN_FALLBACK = /^(submit|proceed|verify)$/i;

/** Tutorial / onboarding / permission chrome — advance these without requiring them in the path. */
const FORWARD =
  /^(next|get started|get started!|skip|close|done|ok|got it|not now|no thanks|próxima|proxima|comenzar|siguiente|continuar|continue|passer|weiter|avan[cç]ar|começar|comecar)$/i;

export type PathCtx = { device: MobileDevice; pkg: string; testData: string; runId?: string };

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
  await sleep(400);
  await c.device.clearField();
  await c.device.type(value);
  await sleep(300);
  await c.device.hideKeyboard();
  await sleep(400);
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

function hasPasswordField(nodes: UiNode[]) {
  return nodes.some((n) => n.editable && (n.password || PASSWORD_HINT.test(`${n.text} ${n.desc} ${n.id} ${labelAbove(nodes, n)}`)));
}

function looksLikeLoginWall(nodes: UiNode[]) {
  if (hasPasswordField(nodes)) return true;
  return nodes.some((n) => /^(log ?in|sign ?in)$/i.test((n.text || n.desc).trim()) && n.clickable);
}

/** Next / Get Started / Skip… — not "Continue" on a login form (that would submit credentials wrongly). */
function forwardControl(nodes: UiNode[]) {
  const loginForm = hasPasswordField(nodes);
  return nodes.find((n) => {
    if (n.editable) return false;
    const t = (n.text || n.desc).trim();
    if (!t || !FORWARD.test(t)) return false;
    if (/^(continue|continuar)$/i.test(t) && loginForm) return false;
    return true;
  });
}

function loginButton(nodes: UiNode[]) {
  const lowest = Math.max(0, ...nodes.filter((n) => n.editable).map((n) => n.bounds[3]));
  const candidates = nodes.filter((n) => !n.editable && (n.text || n.desc).trim());
  const primary =
    candidates.find((n) => LOGIN_SUBMIT.test((n.text || n.desc).trim()) && n.bounds[1] >= lowest - 20) ??
    candidates.find((n) => LOGIN_SUBMIT.test((n.text || n.desc).trim()));
  if (primary) return primary;
  return (
    candidates.find((n) => LOGIN_FALLBACK.test((n.text || n.desc).trim()) && n.bounds[1] >= lowest - 20) ??
    candidates.find((n) => LOGIN_FALLBACK.test((n.text || n.desc).trim()))
  );
}

function visibleError(nodes: UiNode[]) {
  return nodes
    .map((n) => (n.text || n.desc).trim())
    .find((t) => t && /incorrect|invalid|wrong|failed|unable|could not|couldn't|try again|error|incorrecto|inv[aá]lid/i.test(t));
}

/**
 * Clears tutorial / onboarding / splash chrome until `ready` is true or nothing left to tap.
 * Lets QA write `go to "Home"` without listing every Next / Get Started screen.
 */
async function advanceInterstitials(c: PathCtx, ready: (nodes: UiNode[]) => boolean, maxTaps = 10) {
  for (let i = 0; i < maxTaps; i++) {
    const nodes = await stable(c);
    if (ready(nodes)) return true;
    const fwd = forwardControl(nodes);
    const lang = !fwd ? languageChoice(nodes) : undefined;
    const next = fwd ?? lang;
    if (!next) return ready(nodes);
    await c.device.tap(...center(next));
    await sleep(1800);
  }
  return ready(await stable(c));
}

export const testAccount = (testData: string) => ({
  email: testData.match(/([\w.+-]+@[\w-]+\.[\w.]+)/)?.[1],
  // Allow passwords with # @ etc.; optional quotes.
  password: testData.match(/password\s*[:=]\s*(?:"([^"]+)"|'([^']+)'|(\S+))/i)?.slice(1).find(Boolean),
  otp: testData.match(/otp\s*[:=]\s*(\d+)/i)?.[1],
});

/** Logs in on the current screen with the Test data account (and OTP, if the app asks for one). */
export async function loginHere(c: PathCtx): Promise<{ ok: boolean; why?: string }> {
  const acc = testAccount(c.testData);
  if (!acc.email || !acc.password) return { ok: false, why: "Test data has no email: / password: lines" };

  const ready = await advanceInterstitials(c, hasPasswordField, 12);
  if (!ready) return { ok: false, why: "No password field on this screen (tried skipping tutorials / Next / Get Started)" };

  let nodes = await stable(c);
  const pw =
    nodes.find((n) => n.editable && n.password) ??
    nodes.find((n) => n.editable && PASSWORD_HINT.test(`${n.text} ${n.desc} ${n.id} ${labelAbove(nodes, n)}`));
  if (!pw) return { ok: false, why: "No password field on this screen" };
  const user = nodes
    .filter((n) => n.editable && n !== pw && n.bounds[1] < pw.bounds[1])
    .sort((a, b) => b.bounds[1] - a.bounds[1])[0];
  if (!user) return { ok: false, why: "No email field above the password field" };

  await typeInto(c, user, acc.email);
  // Confirm the email actually landed (keys used to mangle e.g. ayush…@…com → "aycom").
  nodes = await stable(c);
  const emailNow = nodes.find((n) => n.editable && n.bounds[1] === user.bounds[1] && n.bounds[0] === user.bounds[0]) ?? user;
  const typed = (emailNow.text || "").replace(/\s/g, "");
  if (!typed.includes("@") || !typed.toLowerCase().includes(acc.email.split("@")[0].toLowerCase().slice(0, 4))) {
    await typeInto(c, user, acc.email);
    nodes = await stable(c);
    const again = (nodes.find((n) => n.editable && n.bounds[1] === user.bounds[1])?.text || "").replace(/\s/g, "");
    if (!again.includes("@")) {
      return { ok: false, why: `Email field did not accept the address (saw "${again || "(empty)"}"). Try re-running; if it keeps failing, check the field in the simulator.` };
    }
  }

  nodes = await stable(c);
  // The layout can shift a few pixels after the keyboard closes, and a shown password (eye icon) is a plain
  // text field, so find the password field again by type, then label, then position below the email field.
  const emailRow = nodes.find((n) => n.editable && !n.password && Math.abs(n.bounds[1] - user.bounds[1]) < 24);
  const pw2 =
    nodes.find((n) => n.editable && n.password) ??
    nodes.find((n) => n.editable && n !== emailRow && PASSWORD_HINT.test(`${n.text} ${n.desc} ${n.id} ${labelAbove(nodes, n)}`)) ??
    nodes
      .filter((n) => n.editable && n !== emailRow && n.bounds[1] > (emailRow ?? user).bounds[1])
      .sort((a, b) => Math.abs(a.bounds[1] - pw.bounds[1]) - Math.abs(b.bounds[1] - pw.bounds[1]))[0];
  if (!pw2) return { ok: false, why: "Password field disappeared after typing the email" };
  await typeInto(c, pw2, acc.password);
  nodes = await stable(c);
  const btn = loginButton(nodes);
  if (!btn) return { ok: false, why: "No Log in button found" };
  await c.device.tap(...center(btn));

  for (let i = 0; i < 12; i++) {
    await sleep(1500);
    nodes = await stable(c);
    const otp = nodes.find((n) => n.editable && /otp|code|pin|verif/i.test(`${n.text} ${n.desc} ${n.id} ${labelAbove(nodes, n)}`));
    if (otp && acc.otp) {
      await typeInto(c, otp, acc.otp);
      const go = findByText(await stable(c), "verify") ?? findByText(await stable(c), "continue") ?? findByText(await stable(c), "submit");
      if (go) await c.device.tap(...center(go));
      acc.otp = undefined;
      continue;
    }
    if (!nodes.some((n) => n.editable && n.password)) {
      await advanceInterstitials(c, (n) => !forwardControl(n), 6);
      return { ok: true };
    }
  }
  const err = visibleError(await stable(c));
  return {
    ok: false,
    why: err
      ? `Login did not succeed — app says "${err}". Check email/password in Test data.`
      : "Still on the login screen after tapping Log in. Check email/password in Test data.",
  };
}

function labelOf(n: UiNode) {
  return (n.text || n.desc).trim();
}

/** Bottom tab dock only — not mid/lower content sections (e.g. a "Learning Lounge" band above tabs). */
function inTabBar(n: UiNode, maxY: number) {
  const h = n.bounds[3] - n.bounds[1];
  return n.bounds[1] > maxY * 0.84 && h < maxY * 0.16;
}

const softNorm = (s: string) =>
  norm(s)
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

function labelMatches(label: string, destination: string) {
  const t = softNorm(label);
  const want = softNorm(destination);
  if (!t || !want) return false;
  return t === want || t.includes(want) || (want.length >= 4 && t.length >= 4 && want.includes(t));
}

/** Match path text against text, content-desc, or resource id. */
function nodeMatchesName(n: UiNode, destination: string) {
  const idTail = n.id.includes("/") ? n.id.split("/").pop() || "" : n.id;
  return [n.text, n.desc, idTail].some((s) => labelMatches(s, destination));
}

/**
 * True when we are *on* the destination screen — not when its name only appears as a bottom-tab
 * label, and not when it is still only a tappable menu/list row we need to open.
 * Section headings that are already visible count as reached for `go to` (stay outside).
 * Use `go into` to drill into cards under a section.
 */
function reachedDestination(nodes: UiNode[], text: string) {
  const want = norm(text);
  if (!want) return false;
  const maxY = Math.max(1, ...nodes.map((n) => n.bounds[3]));
  const maxX = Math.max(1, ...nodes.map((n) => n.bounds[2]));
  // Clickable menu / match row with this label = gateway, not arrival.
  const stillToOpen = nodes.some((n) => {
    if (!n.clickable || n.editable || inTabBar(n, maxY)) return false;
    if (!nodeMatchesName(n, text)) return false;
    const kind = classifyNav(n, maxX, maxY, text);
    return kind === "menu" || kind === "match";
  });
  if (stillToOpen) return false;
  if (
    nodes.some((n) => {
      if (n.editable || inTabBar(n, maxY)) return false;
      if (n.clickable) {
        const kind = classifyNav(n, maxX, maxY, text);
        if (kind === "menu" || kind === "match" || kind === "tab") return false;
      }
      return nodeMatchesName(n, text);
    })
  ) {
    return true;
  }
  // "go to Edit X" when the app edits X in place on the X screen (no separate Edit row).
  return actionOnHubArrival(nodes, text);
}

/** Area of a node in px². */
const areaOf = (n: UiNode) => Math.max(0, (n.bounds[2] - n.bounds[0]) * (n.bounds[3] - n.bounds[1]));

/** Next short section-style heading below `header` — bounds the cards that belong to this section. */
function nextSectionTop(nodes: UiNode[], header: UiNode, maxY: number) {
  const tops = nodes
    .filter((n) => {
      if (n === header || n.editable || inTabBar(n, maxY)) return false;
      const lab = labelOf(n);
      if (!lab || lab.length < 3 || lab.length > 48) return false;
      const h = n.bounds[3] - n.bounds[1];
      if (h > 72 || h < 14) return false;
      if (n.bounds[1] <= header.bounds[3] + 8) return false;
      // Prefer non-clickable / static titles as section separators.
      if (n.clickable && areaOf(n) > 40_000) return false;
      return true;
    })
    .map((n) => n.bounds[1])
    .sort((a, b) => a - b);
  return tops[0] ?? maxY * 0.78;
}

/**
 * Content under a section heading. Layout-only — no product names.
 * Includes logo-only / image carousel cards (weak or empty labels) by size + position.
 */
function cardsUnderSection(nodes: UiNode[], header: UiNode, tried: Set<string>): UiNode[] {
  const maxY = Math.max(1, ...nodes.map((n) => n.bounds[3]));
  const maxX = Math.max(1, ...nodes.map((n) => n.bounds[2]));
  const bottom = nextSectionTop(nodes, header, maxY);
  const skipChrome =
    /^(see all|view all|show all|more|less|today|yesterday|tomorrow|\d{1,2}|am|pm|home|logs|insights)$/i;
  return nodes
    .filter((n) => {
      if (n === header || n.editable || tried.has(navKey(n))) return false;
      if (DANGEROUS_NAV.test(`${n.text} ${n.desc} ${n.id}`)) return false;
      if (FORM_ACTION_RE.test(labelOf(n))) return false;
      if (inTabBar(n, maxY)) return false;
      if (n.bounds[1] < header.bounds[3] - 8) return false;
      if (n.bounds[1] >= bottom - 4) return false;
      if (nodeMatchesName(n, labelOf(header))) return false;
      const lab = labelOf(n);
      if (lab && skipChrome.test(lab.trim())) return false;
      if (lab && /^\d{1,2}$/.test(lab.trim())) return false;
      const h = n.bounds[3] - n.bounds[1];
      const w = n.bounds[2] - n.bounds[0];
      if (w < 56 || h < 40) return false;
      if (h > maxY * 0.5) return false;
      // Named / clickable controls.
      if (n.clickable && (lab.length >= 2 || w >= maxX * 0.28)) return true;
      // iOS RN: labelled StaticText / Other row.
      if (/StaticText|TextView|Cell|Button|Other/i.test(n.cls) && lab.length >= 4 && w >= Math.min(100, maxX * 0.3)) {
        return true;
      }
      // Logo-only carousel cards: large Image/Other tile under the section (tap by coordinates).
      if (/Image|Other|Cell|Button/i.test(n.cls) && w >= maxX * 0.28 && h >= 56) return true;
      return false;
    })
    .sort((a, b) => {
      const c = Number(b.clickable) - Number(a.clickable);
      if (c) return c;
      return areaOf(b) - areaOf(a) || a.bounds[1] - b.bounds[1];
    });
}

/**
 * A destination label that is a section heading on a larger hub screen, with enterable
 * content underneath. Layout-only — no product section names.
 */
function sectionToEnter(nodes: UiNode[], text: string, tried: Set<string>): { header: UiNode; entry: UiNode } | undefined {
  const maxY = Math.max(1, ...nodes.map((n) => n.bounds[3]));
  const headers = nodes.filter((n) => {
    if (n.editable || inTabBar(n, maxY)) return false;
    if (!nodeMatchesName(n, text)) return false;
    const h = n.bounds[3] - n.bounds[1];
    // Titles / section labels are short strips, not tall cards.
    if (h > 140) return false;
    return true;
  });
  // Prefer the lowest matching header on a hub (section band) over a top nav title.
  headers.sort((a, b) => b.bounds[1] - a.bounds[1]);
  for (const header of headers) {
    const entries = cardsUnderSection(nodes, header, tried);
    if (entries[0]) return { header, entry: entries[0] };
  }
  return undefined;
}

/**
 * Generic "action + hub" arrival: destination like "Edit Settings" / "Manage Account" while already
 * on that hub screen with the right surface, and no full-label gateway left to tap.
 * Uses layout + wording from the path — not app-specific screen names.
 */
function actionOnHubArrival(nodes: UiNode[], text: string) {
  const m = norm(text).match(/^(edit|view|open|show|manage|change|update)\s+(.+)$/);
  if (!m) return false;
  const want = norm(text);
  const verb = m[1];
  const hub = m[2].trim();
  if (hub.length < 3) return false;
  const gateway = nodes.some((n) => {
    if (!n.clickable || n.editable) return false;
    const t = norm(labelOf(n));
    return t === want || t.includes(want) || (t.startsWith(verb) && wordOverlap(labelOf(n), text) >= 1);
  });
  if (gateway) return false;
  const onHub = nodes.some((n) => !n.editable && labelMatches(labelOf(n), hub));
  if (!onHub) return false;
  if (/^(edit|change|update|manage)$/.test(verb)) {
    return nodes.some((n) => n.editable && !n.password);
  }
  return true;
}

function isDestinationTab(n: UiNode, destination: string, maxY: number) {
  return inTabBar(n, maxY) && labelMatches(labelOf(n), destination);
}

const DANGEROUS_NAV =
  /log ?out|sign ?out|delete|remove|deactivate|pay|purchase|buy now|place order|uninstall|sign ?up|register/i;
/** Common form primary actions — never treat as navigation while hunting a screen. */
const FORM_ACTION_RE = /^(save|update|submit|apply|done)\b/i;
/** Destructive / session actions are buttons, not screens — use path `tap`, not `go to`. */
const ACTION_DESTINATION = /^(log ?out|sign ?out|delete( account)?|remove( account)?|uninstall|deactivate)$/i;
/** Auth wall screens — not free-explored; reach via short logout when already signed in. */
const AUTH_WALL_DESTINATION = /^(log ?in|sign ?in)$/i;
const LOGOUT_FIND_LABELS = ["Logout", "Log out", "Sign out", "Sign Out"];
const HUB_TAB_RE = /^(more|menu|settings?|account|profile|me)$/i;
const CANCEL_SHEET_RE = /^(cancel|no|dismiss|stay|keep me|not now|go back)$/i;
const LOGOUT_CONFIRM_RE = /^(yes[,.]?\s*)?(log ?out|sign ?out)$/i;
const UNIT_CHIP = /^(ft|cm|kg|lb|lbs|in|mm|m|oz)$/i;
const FIELD_CAPTION = /^(height|weight|age|name|email|phone|dob|date of birth|gender)$/i;

function navKey(n: UiNode) {
  return n.text || n.desc ? `${n.id}|${n.text}|${n.desc}` : `${n.id}|${n.cls}|${n.bounds.join(",")}`;
}

function wordOverlap(label: string, destination: string) {
  const want = new Set(norm(destination).split(/\s+/).filter((w) => w.length > 2));
  const have = norm(label)
    .split(/\s+/)
    .filter((w) => w.length > 2);
  return have.filter((w) => [...want].some((d) => d === w || d.includes(w) || w.includes(d))).length;
}

function screenFingerprint(nodes: UiNode[]) {
  return nodes
    .filter((n) => !n.editable && labelOf(n))
    .map((n) => norm(labelOf(n)))
    .sort()
    .slice(0, 40)
    .join("|");
}

type NavKind = "match" | "tab" | "menu" | "content";

function destWords(destination: string) {
  return norm(destination)
    .split(/\s+/)
    .filter((w) => w.length > 2);
}

/** Classify a control from layout + label only — no app-specific menu names. */
function classifyNav(n: UiNode, maxX: number, maxY: number, destination: string): NavKind {
  const label = labelOf(n);
  const overlap = wordOverlap(label, destination);
  const want = norm(destination);
  const t = norm(label);
  const exact = t === want || t.includes(want) || (want.includes(t) && t.length >= 4);
  // Multi-word destinations need a strong match — one shared word is not enough.
  const words = destWords(destination);
  if (exact || overlap >= 2 || (overlap >= 1 && words.length <= 1 && label.length <= 28)) return "match";

  const h = n.bounds[3] - n.bounds[1];
  const w = n.bounds[2] - n.bounds[0];
  const inTabBar = n.bounds[1] > maxY * 0.72 && h < maxY * 0.18 && label.length > 0 && label.length <= 22;
  if (inTabBar) return "tab";

  // Menu / settings-style row: short label, wide hit target, not a tall card in the middle.
  const short = label.length > 0 && label.length <= 32;
  const wide = w > maxX * 0.45;
  const notTallCard = h < 96;
  const upperOrList = n.bounds[1] < maxY * 0.72;
  if (short && wide && notTallCard && upperOrList && (n.clickable || !!label)) return "menu";

  return "content";
}

function sameRow(a: UiNode, b: UiNode) {
  const ay = (a.bounds[1] + a.bounds[3]) / 2;
  const by = (b.bounds[1] + b.bounds[3]) / 2;
  return Math.abs(ay - by) < 28;
}

/**
 * Structural form chrome (not a fixed app vocabulary): primary actions, field captions,
 * and short segmented toggles beside fields — never use these as screen-navigation targets.
 */
function isFormChrome(n: UiNode, nodes: UiNode[]) {
  const label = labelOf(n);
  if (!label) return false;
  if (FORM_ACTION_RE.test(label)) return true;
  if (FIELD_CAPTION.test(label.trim())) return true;
  if (UNIT_CHIP.test(label.trim())) return true;
  if (n.editable) return true;
  const maxY = Math.max(1, ...nodes.map((x) => x.bounds[3]));
  if (inTabBar(n, maxY)) return false;

  const captionAbove = nodes.some(
    (e) =>
      e.editable &&
      e.bounds[1] >= n.bounds[3] - 4 &&
      e.bounds[1] - n.bounds[3] < 100 &&
      Math.abs((e.bounds[0] + e.bounds[2]) / 2 - (n.bounds[0] + n.bounds[2]) / 2) < 120,
  );
  if (captionAbove) return true;

  // Short chips in a row near fields (unit toggles, binary choices, etc.).
  if (n.clickable && (label.length <= 3 || UNIT_CHIP.test(label.trim()))) {
    const nearField = nodes.some((e) => {
      if (!e.editable) return false;
      const gap = Math.min(Math.abs(e.bounds[1] - n.bounds[3]), Math.abs(n.bounds[1] - e.bounds[3]));
      return gap < 140;
    });
    const shortPeers = nodes.some(
      (o) =>
        o !== n &&
        o.clickable &&
        labelOf(o).length > 0 &&
        (labelOf(o).length <= 3 || UNIT_CHIP.test(labelOf(o).trim())) &&
        sameRow(n, o),
    );
    if (nearField || shortPeers) return true;
  }
  return false;
}

type Scored = { n: UiNode; kind: NavKind; score: number; label: string };

/** Multi-word go-to targets are usually nested (overflow / More) — bias blind tabs rightmost. */
function nestedDestination(destination: string) {
  return destWords(destination).length >= 2;
}

/** Analyse once: shortest path toward destination — matches → related menus → tabs (no extra screens). */
function analyseToward(nodes: UiNode[], tried: Set<string>, destination: string): Scored[] {
  const maxY = Math.max(1, ...nodes.map((n) => n.bounds[3]));
  const maxX = Math.max(1, ...nodes.map((n) => n.bounds[2]));
  const out: Scored[] = [];

  const destIsAction = ACTION_DESTINATION.test(destination.trim());
  for (const n of nodes) {
    if (n.editable) continue;
    if (n.bounds[2] <= n.bounds[0] || n.bounds[3] <= n.bounds[1]) continue;
    if (tried.has(navKey(n))) continue;
    // Allow the explicit destination even when it is normally "dangerous" (e.g. go to "Log out").
    const dangerous = DANGEROUS_NAV.test(`${n.text} ${n.desc} ${n.id}`);
    if (dangerous && !(destIsAction && nodeMatchesName(n, destination))) continue;
    if (isFormChrome(n, nodes)) continue;
    const label = labelOf(n);
    if (FORWARD.test(label)) continue;
    if (!n.clickable && !label) continue;

    const kind = classifyNav(n, maxX, maxY, destination);
    if (kind === "content") continue;

    const overlap = wordOverlap(label, destination);
    // Never blind-tap menu/feed rows while hunting — that causes Logs/Insights thrashing.
    // Menus are only candidates when they share words with the destination (or exact match kind).
    if (kind === "menu" && overlap === 0) continue;

    const exact = norm(label) === norm(destination) ? 100 : norm(label).includes(norm(destination)) ? 80 : 0;
    const kindScore = kind === "match" ? 50 : kind === "menu" ? 28 : 16;
    const shortBonus = label.length > 0 && label.length <= 18 ? 2 : 0;
    // Blind tabs: prefer rightmost first (overflow / More is almost always on the right).
    const rightFirst = kind === "tab" && overlap === 0 ? (n.bounds[0] / maxX) * (nestedDestination(destination) ? 14 : 8) : 0;
    out.push({
      n,
      kind,
      label,
      score: exact + overlap * 25 + kindScore + shortBonus + rightFirst,
    });
  }

  const strong = out.filter((r) => r.kind === "match" || wordOverlap(r.label, destination) > 0);
  if (strong.length) {
    return strong.sort((a, b) => b.score - a.score || a.n.bounds[1] - b.n.bounds[1] || a.n.bounds[0] - b.n.bounds[0]);
  }

  // No on-screen clue → only switch tabs, rightmost first. Do not visit every tab left-to-right.
  return out
    .filter((r) => r.kind === "tab")
    .sort((a, b) => b.score - a.score || b.n.bounds[0] - a.n.bounds[0]);
}

/** Prefer an exact destination control; never tap a lone partial word on random content. */
function destinationControl(nodes: UiNode[], destination: string, tried: Set<string>): UiNode | undefined {
  const want = norm(destination);
  const maxY = Math.max(1, ...nodes.map((n) => n.bounds[3]));
  const maxX = Math.max(1, ...nodes.map((n) => n.bounds[2]));
  const candidates = nodes.filter(
    (n) => !n.editable && !tried.has(navKey(n)) && !isFormChrome(n, nodes) && (n.clickable || !!labelOf(n)),
  );

  const exact =
    candidates.find((n) => norm(labelOf(n)) === want) ??
    candidates.find((n) => norm(labelOf(n)).includes(want) && labelOf(n).length <= want.length + 12);
  if (exact) return exact;

  // Partial hub word from an "action + hub" destination — only on tabs / menu rows, not feed cards.
  // Skip leading action verbs alone (they match too many buttons); prefer the hub word.
  const action = /^(edit|view|open|show|manage|change|update)$/;
  const words = want.split(/\s+/).filter((w) => w.length > 2 && !action.test(w));
  const prefer = words.length ? words : want.split(/\s+/).filter((w) => w.length > 2);
  for (const w of prefer) {
    const hit = candidates.find((n) => {
      const kind = classifyNav(n, maxX, maxY, destination);
      if (kind === "content") return false;
      const t = norm(labelOf(n));
      return t === w || t.split(/\s+/).includes(w);
    });
    if (hit) return hit;
  }
  return undefined;
}

/**
 * Dedicated language *chooser* screens only — not a Settings/More row like "Language Preference".
 * A single settings row mentioning language must not auto-tap Edit Profile / random chips.
 */
function languageChoice(nodes: UiNode[]) {
  const titles = nodes
    .map((n) => (n.text || n.desc).trim())
    .filter((t) => t && /^(choose|select|pick)?\s*(your\s+)?(language|idioma|langue|sprache)\b/i.test(t));
  const languages = nodes.filter((n) =>
    /^(english|spanish|french|german|hindi|arabic|portuguese|chinese|japanese|korean|italian)$/i.test(
      (n.text || n.desc).trim(),
    ),
  );
  // Need a chooser title, or several language options (real picker) — not one "Language …" menu row.
  if (!titles.length && languages.length < 2) return undefined;
  return (
    nodes.find((n) => /^(english)$/i.test((n.text || n.desc).trim())) ??
    languages.find((n) => n.clickable) ??
    undefined
  );
}

/**
 * `go to "Login"` / Sign in — land on the auth wall for UI + functional checks.
 * If already signed in: short hub logout (More → Logout → confirm). Never wander Home/Insights.
 */
async function reachLoginWall(c: PathCtx): Promise<{ ok: true } | { ok: false; why: string }> {
  await advanceInterstitials(c, looksLikeLoginWall, 6);
  if (looksLikeLoginWall(await stable(c))) return { ok: true };

  const findLogout = async (scrolls: number) =>
    findAnyLabelWithScroll(c, LOGOUT_FIND_LABELS, { scrolls, excludeTabBar: true });

  let hit = await findLogout(0);
  if (!hit) {
    const nodes = await stable(c);
    const maxY = Math.max(1, ...nodes.map((n) => n.bounds[3]));
    const hubs = nodes
      .filter((n) => {
        if (!n.clickable || n.editable) return false;
        const lab = (n.text || n.desc).trim();
        if (!HUB_TAB_RE.test(lab)) return false;
        const h = n.bounds[3] - n.bounds[1];
        return n.bounds[1] > maxY * 0.84 && h < maxY * 0.16;
      })
      .sort((a, b) => {
        const rank = (lab: string) => (/^(more|menu)$/i.test(lab) ? 0 : /^settings?$/i.test(lab) ? 1 : 2);
        return rank((a.text || a.desc).trim()) - rank((b.text || b.desc).trim()) || b.bounds[0] - a.bounds[0];
      });
    const tried = new Set<string>();
    for (const hub of hubs.slice(0, 3)) {
      const k = `${(hub.text || hub.desc).trim()}|${hub.bounds.join(",")}`;
      if (tried.has(k)) continue;
      tried.add(k);
      await c.device.tap(...center(hub));
      await sleep(1400);
      hit = (await findLogout(0)) ?? (await findLogout(3));
      if (hit) break;
    }
  }
  if (!hit) hit = await findLogout(3);
  if (!hit) {
    return {
      ok: false,
      why: `"Login" wall not reached (when signed in: More → Logout). Will not explore Insights/Home — use go to "More" or flow logout first if needed.`,
    };
  }

  await c.device.tap(...center(hit.node));
  await sleep(1600);
  let nodes = await stable(c);
  const confirm =
    nodes.find((n) => n.clickable && LOGOUT_CONFIRM_RE.test((n.text || n.desc).trim())) ??
    (await findOnScreenWithScroll(c, "Yes, Logout", { scrolls: 2 })) ??
    nodes.find((n) => n.clickable && /^(yes|confirm|ok)$/i.test((n.text || n.desc).trim()) && !CANCEL_SHEET_RE.test((n.text || n.desc).trim()));
  if (confirm) {
    await c.device.tap(...center(confirm));
    await sleep(2200);
  }

  nodes = await stable(c);
  if (looksLikeLoginWall(nodes)) return { ok: true };
  return {
    ok: false,
    why: `"Login" was not reached after a short logout path. Check More → Logout, or use flow login.`,
  };
}

/**
 * Navigate to a named screen — generic for any label (tabs like Insights/Logs, or nested screens).
 * Tab-bar labels alone do not count as arrived (they stay visible on every screen).
 * `go to "Login"` uses a short auth-wall path (no free explore).
 */
export async function reachScreen(c: PathCtx, text: string): Promise<{ ok: true } | { ok: false; why: string }> {
  if (AUTH_WALL_DESTINATION.test(text.trim())) return reachLoginWall(c);

  let loggedIn = false;
  const tried = new Set<string>();
  const opened: string[] = [];
  let depth = 0;
  let idle = 0;
  const actionDest = ACTION_DESTINATION.test(text.trim());

  const arrived = (nodes: UiNode[]) => reachedDestination(nodes, text) && !forwardControl(nodes);

  for (let i = 0; i < (actionDest ? 8 : 28); i++) {
    const nodes = await stable(c);
    const maxY = Math.max(1, ...nodes.map((n) => n.bounds[3]));

    if (arrived(nodes)) return { ok: true };

    // 1) Login when needed to reach other screens — never when the destination itself is Login.
    if (!loggedIn && hasPasswordField(nodes) && testAccount(c.testData).email) {
      const r = await loginHere(c);
      if (!r.ok) return { ok: false, why: r.why ?? "Login failed while going to the screen" };
      loggedIn = true;
      continue;
    }

    // 2) Tutorials / language chooser (never on action destinations like Logout — stay local).
    if (!actionDest) {
      const fwd = forwardControl(nodes);
      const lang = !fwd ? languageChoice(nodes) : undefined;
      if (fwd || lang) {
        await c.device.tap(...center((fwd ?? lang)!));
        await sleep(1800);
        continue;
      }
    }

    // 3) Destination control visible (tab, menu row, or in-content) → tap it.
    // Action destinations (Logout): find on this screen (scroll), else try other tabs only — never Profile form chrome.
    if (actionDest) {
      const onScreen = await findOnScreenWithScroll(c, text, { scrolls: 5, excludeTabBar: true });
      if (onScreen) {
        tried.add(navKey(onScreen));
        opened.push(labelOf(onScreen) || text);
        const beforeFp = screenFingerprint(await stable(c));
        await c.device.tap(...center(onScreen));
        await sleep(2000);
        const after = await stable(c);
        if (screenFingerprint(after) !== beforeFp || arrived(after)) return { ok: true };
        continue;
      }
      // Not on this screen (even after scroll) — try another bottom tab only (e.g. More). No menu/Profile rows.
      const here = await stable(c);
      const tab = tabBarCandidates(here, tried)[0];
      if (tab) {
        tried.add(navKey(tab));
        opened.push(labelOf(tab) || "tab");
        await c.device.tap(...center(tab));
        await sleep(2000);
        idle = 0;
        continue; // re-loop: scroll + find Logout on the new tab
      }
      return {
        ok: false,
        why: `"${text}" was not found (scrolled current screen and tried tabs: ${opened.filter(Boolean).slice(-8).join(" → ") || "none"}).`,
      };
    }

    const direct = destinationControl(nodes, text, tried);
    if (direct) {
      tried.add(navKey(direct));
      opened.push(labelOf(direct) || text);
      const beforeFp = screenFingerprint(nodes);
      await c.device.tap(...center(direct));
      await sleep(2000);
      const after = await stable(c);
      // Tab switch, title on the new screen, or exact-label tap that changed the screen (new form
      // may not repeat the destination string as a heading — fields after an exact tap count).
      const want = norm(text);
      const exactTap = norm(labelOf(direct)) === want || (want.length >= 4 && softNorm(labelOf(direct)).includes(want));
      if (
        arrived(after) ||
        isDestinationTab(direct, text, maxY) ||
        (exactTap && (screenFingerprint(after) !== beforeFp || after.some((n) => n.editable && !n.password)))
      ) {
        return { ok: true };
      }
      depth += 1;
      idle = 0;
      continue;
    }

    // 4) Shortest next hop (related menus / other tabs) — no left-to-right thrashing.
    const ranked = analyseToward(nodes, tried, text);
    const best = ranked[0];
    if (!best) {
      if (depth > 0) {
        await c.device.back();
        await sleep(1200);
        depth = Math.max(0, depth - 1);
        idle = 0;
        continue;
      }
      if (++idle >= 3) break;
      await sleep(600);
      continue;
    }

    tried.add(navKey(best.n));
    opened.push(best.label || best.kind);
    const before = screenFingerprint(nodes);
    await c.device.tap(...center(best.n));
    await sleep(2000);
    idle = 0;

    const afterNodes = await stable(c);
    const want = norm(text);
    const labelN = norm(best.label);
    // Only treat as arrival on a *strong* label match — not weak single-word "match" kind.
    const strongLabel = labelN === want || labelN.includes(want) || (want.includes(labelN) && labelN.length >= Math.min(8, want.length));
    if (
      arrived(afterNodes) ||
      isDestinationTab(best.n, text, maxY) ||
      (strongLabel && (screenFingerprint(afterNodes) !== before || afterNodes.some((n) => n.editable && !n.password)))
    ) {
      return { ok: true };
    }

    if (best.kind === "tab" || isDestinationTab(best.n, text, maxY)) {
      depth = 0;
      continue;
    }

    const after = screenFingerprint(afterNodes);
    if (after !== before) {
      depth += 1;
      const hope =
        !!destinationControl(afterNodes, text, tried) ||
        analyseToward(afterNodes, tried, text).some((r) => r.kind === "match" || wordOverlap(r.label, text) > 0);
      if (!hope) {
        await c.device.back();
        await sleep(1200);
        depth = Math.max(0, depth - 1);
      }
    }
  }

  const via = opened.filter(Boolean).slice(-10).join(" → ") || "nothing useful";
  return {
    ok: false,
    why: `"${text}" was not reached (tried: ${via}). Chain go to with your hub label, or use a deep link.`,
  };
}

function findSectionHeader(nodes: UiNode[], text: string): UiNode | undefined {
  const maxY = Math.max(1, ...nodes.map((n) => n.bounds[3]));
  const headers = nodes.filter((n) => {
    if (n.editable || inTabBar(n, maxY)) return false;
    if (!nodeMatchesName(n, text)) return false;
    const h = n.bounds[3] - n.bounds[1];
    return h <= 140;
  });
  // Prefer lower on-page section bands over a top title.
  headers.sort((a, b) => b.bounds[1] - a.bounds[1]);
  return headers[0];
}

/** Soft scroll the content area (screenshot pixels) to reveal off-screen labels/sections. */
export async function scrollContent(c: PathCtx, nodes: UiNode[], dir: "up" | "down" = "up") {
  const maxX = Math.max(1, ...nodes.map((n) => n.bounds[2]));
  const maxY = Math.max(1, ...nodes.map((n) => n.bounds[3]));
  const x = Math.round(maxX / 2);
  const yHi = Math.round(maxY * 0.68);
  const yLo = Math.round(maxY * 0.38);
  // "up" = finger moves up → content below comes into view (Logout at bottom of More).
  if (dir === "up") await c.device.swipe(x, yHi, x, yLo, 350);
  else await c.device.swipe(x, yLo, x, yHi, 350);
  await sleep(900);
}

const scrollContentUp = (c: PathCtx, nodes: UiNode[]) => scrollContent(c, nodes, "up");

type ScrollFindOpts = { exactOnly?: boolean; scrolls?: number; excludeTabBar?: boolean };

/**
 * Find any of several labels on the current screen in one scroll pass (not N scrolls × N labels).
 * Down-scroll only if we actually scrolled up — scrolls:0 must not bounce Home.
 */
export async function findAnyLabelWithScroll(
  c: PathCtx,
  labels: string[],
  opts?: ScrollFindOpts,
): Promise<{ node: UiNode; label: string } | undefined> {
  const scrolls = opts?.scrolls ?? 4;
  const exactOnly = opts?.exactOnly ?? false;
  const pick = (nodes: UiNode[]) => {
    const maxY = Math.max(1, ...nodes.map((n) => n.bounds[3]));
    for (const label of labels) {
      const hit = findByText(nodes, label, exactOnly);
      if (!hit) continue;
      if (opts?.excludeTabBar && inTabBar(hit, maxY)) continue;
      return { node: hit, label };
    }
    return undefined;
  };

  let nodes = await stable(c);
  let hit = pick(nodes);
  if (hit) return hit;

  let scrolledUp = false;
  for (let i = 0; i < scrolls && !hit; i++) {
    scrolledUp = true;
    await scrollContent(c, nodes, "up");
    nodes = await stable(c);
    hit = pick(nodes);
  }
  if (hit) return hit;

  if (scrolledUp) {
    for (let i = 0; i < 2 && !hit; i++) {
      await scrollContent(c, nodes, "down");
      nodes = await stable(c);
      hit = pick(nodes);
    }
  }
  return hit;
}

/**
 * Find a labelled control on the current screen, soft-scrolling if it sits below/above the fold.
 * Does not leave the screen / explore other tabs — only local scroll.
 */
export async function findOnScreenWithScroll(
  c: PathCtx,
  text: string,
  opts?: ScrollFindOpts,
): Promise<UiNode | undefined> {
  const hit = await findAnyLabelWithScroll(c, [text], opts);
  return hit?.node;
}

/** Bottom-tab candidates for hunting an account action (Logout) — rightmost first, no menu rows. */
function tabBarCandidates(nodes: UiNode[], tried: Set<string>): UiNode[] {
  const maxY = Math.max(1, ...nodes.map((n) => n.bounds[3]));
  return nodes
    .filter((n) => {
      if (!n.clickable || n.editable || tried.has(navKey(n))) return false;
      if (!inTabBar(n, maxY)) return false;
      const lab = labelOf(n);
      if (!lab || FORWARD.test(lab) || DANGEROUS_NAV.test(lab)) return false;
      if (isFormChrome(n, nodes)) return false;
      return true;
    })
    .sort((a, b) => b.bounds[0] - a.bounds[0]);
}

/**
 * Explicit inside: open a content card under a section/area label (layout-based).
 * Does not run on `go to` — only when the path says go into / enter.
 * Generic: no card title required — taps the largest safe tile under the section.
 */
async function enterSection(c: PathCtx, text: string): Promise<{ ok: true } | { ok: false; why: string }> {
  const tried = new Set<string>();

  let nodes = await stable(c);
  let header = findSectionHeader(nodes, text);

  // Section may sit below the fold — soft-scroll a few times before leaving this screen.
  for (let s = 0; !header && s < 3; s++) {
    await scrollContentUp(c, nodes);
    nodes = await stable(c);
    header = findSectionHeader(nodes, text);
  }

  if (!header) {
    // Only then navigate (e.g. path is solely `go into` from another tab).
    const at = await reachScreen(c, text);
    if (!at.ok) return at;
    nodes = await stable(c);
    header = findSectionHeader(nodes, text);
    for (let s = 0; !header && s < 2; s++) {
      await scrollContentUp(c, nodes);
      nodes = await stable(c);
      header = findSectionHeader(nodes, text);
    }
  }

  if (!header) {
    return {
      ok: false,
      why: `"${text}" section was not found to go into. Use go to "${text}" first, or tap "…" with a card label.`,
    };
  }

  for (let i = 0; i < 5; i++) {
    nodes = await stable(c);
    header = findSectionHeader(nodes, text) ?? header;
    const section = sectionToEnter(nodes, text, tried);
    let entry = section?.entry;

    // Geometric fallback: tap the center of the band under the header (logo-only carousels).
    if (!entry) {
      const maxX = Math.max(1, ...nodes.map((n) => n.bounds[2]));
      const maxY = Math.max(1, ...nodes.map((n) => n.bounds[3]));
      const bottom = nextSectionTop(nodes, header, maxY);
      const tapY = Math.min(Math.round((header.bounds[3] + bottom) / 2), Math.round(maxY * 0.8));
      const tapX = Math.round(maxX * 0.35);
      const before = screenFingerprint(nodes);
      await c.device.tap(tapX, tapY);
      await sleep(2000);
      const after = await stable(c);
      if (screenFingerprint(after) !== before) return { ok: true };
      return {
        ok: false,
        why: `No openable content under "${text}". Use tap "…" for a specific item if you know its label.`,
      };
    }

    tried.add(navKey(entry));
    const before = screenFingerprint(nodes);
    await c.device.tap(...center(entry));
    await sleep(2000);
    const after = await stable(c);
    if (screenFingerprint(after) !== before) return { ok: true };
  }
  return { ok: false, why: `Could not open a content item under "${text}"` };
}

/** Runs QA's path steps from the current screen. Returns the failing step, if any. */
export async function runPath(
  c: PathCtx,
  steps: PathStep[],
  opts?: {
    onAfterStep?: (info: { step: PathStep; index: number; nodes: UiNode[] }) => void | Promise<void>;
    /** Auth flow E2E checks (from `flow logout` / `flow login` / …). */
    onFlowResults?: (results: import("./auth-flow").AuthFlowResult[]) => void | Promise<void>;
    flowCtx?: {
      dir: string;
      screenTitle: (nodes: UiNode[]) => string;
      note: (line: string) => Promise<void>;
    };
  },
): Promise<{ ok: true } | { ok: false; step: number; why: string }> {
  for (const [i, s] of steps.entries()) {
    if (c.runId) {
      const { honourRunControl } = await import("./run-control");
      await honourRunControl(c.runId);
    }
    const fail = (why: string) => ({ ok: false as const, step: i + 1, why });
    if (s.kind === "login") {
      const r = await loginHere(c);
      if (!r.ok) return fail(r.why ?? "Login failed");
    } else if (s.kind === "open") {
      await c.device.openUrl(s.target);
      await sleep(2500);
    } else if (s.kind === "reach") {
      const r = await reachScreen(c, s.text);
      if (!r.ok) return fail(r.why);
    } else if (s.kind === "enter") {
      const r = await enterSection(c, s.text);
      if (!r.ok) return fail(r.why);
    } else if (s.kind === "flow") {
      if (!opts?.flowCtx) return fail(`Flow "${s.name}" needs run context (internal)`);
      const { runAuthFlow } = await import("./auth-flow");
      const r = await runAuthFlow(c, s.name, opts.flowCtx, s.target);
      await opts.onFlowResults?.(r.results);
      if (!r.ok) return fail(r.why);
    } else if (s.kind === "tap") {
      // Prefer the label on this screen; soft-scroll if it sits below the fold (e.g. Logout on More).
      let target = await findOnScreenWithScroll(c, s.text, {
        exactOnly: !!s.optional,
        scrolls: s.optional ? 2 : 5,
      });
      if (!target && !s.optional) {
        await advanceInterstitials(c, (nodes) => !!findByText(nodes, s.text, false), 4);
        target = await findOnScreenWithScroll(c, s.text, { scrolls: 3 });
      }
      if (!target && s.optional) continue;
      if (!target) return fail(`"${s.text}" is not on the screen`);
      await c.device.tap(...center(target));
      await sleep(2000);
    } else if (s.kind === "type") {
      await advanceInterstitials(
        c,
        (nodes) => {
          const want = norm(s.field);
          return nodes.some((n) => n.editable && [n.text, n.desc, n.id, labelAbove(nodes, n)].some((v) => norm(v).includes(want)));
        },
        6,
      );
      const nodes = await stable(c);
      const want = norm(s.field);
      const field = nodes.find((n) => n.editable && [n.text, n.desc, n.id, labelAbove(nodes, n)].some((v) => norm(v).includes(want)));
      if (!field) return fail(`No field "${s.field}" on the screen`);
      await typeInto(c, field, s.value);
    } else if (s.kind === "back") {
      await c.device.back();
      await sleep(1500);
    } else if (s.kind === "wait") {
      await sleep(s.seconds * 1000);
    }
    if (opts?.onAfterStep) await opts.onAfterStep({ step: s, index: i, nodes: await stable(c) });
  }
  return { ok: true };
}
