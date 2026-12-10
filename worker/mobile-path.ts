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
  const pw2 = nodes.find((n) => n.editable && (n.password || n.bounds[1] === pw.bounds[1]))!;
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

function inTabBar(n: UiNode, maxY: number) {
  const h = n.bounds[3] - n.bounds[1];
  return n.bounds[1] > maxY * 0.72 && h < maxY * 0.22;
}

function labelMatches(label: string, destination: string) {
  const t = norm(label);
  const want = norm(destination);
  if (!t || !want) return false;
  return t === want || t.includes(want) || (want.length >= 4 && t.length >= 4 && want.includes(t));
}

/**
 * True when we are *on* the destination screen — not when its name only appears as a bottom-tab
 * label (those stay visible on every tab), and not when it is still only a tappable menu/list row
 * we still need to open (e.g. a settings list row with the same title).
 */
function reachedDestination(nodes: UiNode[], text: string) {
  const want = norm(text);
  if (!want) return false;
  const maxY = Math.max(1, ...nodes.map((n) => n.bounds[3]));
  const maxX = Math.max(1, ...nodes.map((n) => n.bounds[2]));
  // Clickable menu / match row with this label = gateway, not arrival.
  const stillToOpen = nodes.some((n) => {
    if (!n.clickable || n.editable || inTabBar(n, maxY)) return false;
    if (!labelMatches(labelOf(n), text)) return false;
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
      return labelMatches(labelOf(n), text);
    })
  ) {
    return true;
  }
  // "go to Edit X" when the app edits X in place on the X screen (no separate Edit row).
  return actionOnHubArrival(nodes, text);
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
  if (n.clickable && label.length <= 3) {
    const nearField = nodes.some((e) => {
      if (!e.editable) return false;
      const gap = Math.min(Math.abs(e.bounds[1] - n.bounds[3]), Math.abs(n.bounds[1] - e.bounds[3]));
      return gap < 140;
    });
    const shortPeers = nodes.some(
      (o) => o !== n && o.clickable && labelOf(o).length > 0 && labelOf(o).length <= 3 && sameRow(n, o),
    );
    if (nearField && shortPeers) return true;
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

  for (const n of nodes) {
    if (n.editable) continue;
    if (n.bounds[2] <= n.bounds[0] || n.bounds[3] <= n.bounds[1]) continue;
    if (tried.has(navKey(n))) continue;
    if (DANGEROUS_NAV.test(`${n.text} ${n.desc} ${n.id}`)) continue;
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

/** Language chooser screens (any locale) — pick a labelled option, prefer English if present. */
function languageChoice(nodes: UiNode[]) {
  const copy = nodes.map((n) => n.text || "").join(" ");
  if (!/language|idioma|langue|sprache|choose your/i.test(copy)) return undefined;
  return (
    nodes.find((n) => /^(english)$/i.test((n.text || n.desc).trim())) ??
    nodes.find((n) => n.clickable && (n.text || n.desc).trim().length >= 2 && (n.text || n.desc).trim().length <= 24 && !FORWARD.test((n.text || n.desc).trim()))
  );
}

/**
 * Navigate to a named screen — generic for any label (tabs like Insights/Logs, or nested screens).
 * Tab-bar labels alone do not count as arrived (they stay visible on every screen).
 */
async function reachScreen(c: PathCtx, text: string): Promise<{ ok: true } | { ok: false; why: string }> {
  let loggedIn = false;
  const tried = new Set<string>();
  const opened: string[] = [];
  let depth = 0;
  let idle = 0;

  const arrived = (nodes: UiNode[]) => reachedDestination(nodes, text) && !forwardControl(nodes);

  for (let i = 0; i < 28; i++) {
    const nodes = await stable(c);
    const maxY = Math.max(1, ...nodes.map((n) => n.bounds[3]));

    if (arrived(nodes)) return { ok: true };

    // 1) Login when needed.
    if (!loggedIn && hasPasswordField(nodes) && testAccount(c.testData).email) {
      const r = await loginHere(c);
      if (!r.ok) return { ok: false, why: r.why ?? "Login failed while going to the screen" };
      loggedIn = true;
      continue;
    }

    // 2) Tutorials / language chooser.
    const fwd = forwardControl(nodes);
    const lang = !fwd ? languageChoice(nodes) : undefined;
    if (fwd || lang) {
      await c.device.tap(...center((fwd ?? lang)!));
      await sleep(1800);
      continue;
    }

    // 3) Destination control visible (tab, menu row, or in-content) → tap it.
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
      const exactTap = norm(labelOf(direct)) === want || (want.length >= 4 && norm(labelOf(direct)).includes(want));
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

/** Runs QA's path steps from the current screen. Returns the failing step, if any. */
export async function runPath(
  c: PathCtx,
  steps: PathStep[],
  opts?: { onAfterStep?: (info: { step: PathStep; index: number; nodes: UiNode[] }) => void | Promise<void> },
): Promise<{ ok: true } | { ok: false; step: number; why: string }> {
  for (const [i, s] of steps.entries()) {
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
    } else if (s.kind === "tap") {
      let target: UiNode | undefined;
      const tries = s.optional ? 2 : 4;
      for (let k = 0; k < tries && !target; k++) {
        target = findByText(await stable(c), s.text, s.optional);
        if (!target && !s.optional) {
          await advanceInterstitials(c, (nodes) => !!findByText(nodes, s.text, false), 4);
          target = findByText(await stable(c), s.text, false);
        }
        if (!target) await sleep(1000);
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
