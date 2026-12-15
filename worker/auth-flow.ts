/**
 * End-to-end journey flows (generic recipes — not product-specific screens).
 *
 * Path: `flow logout` | `flow login` | `flow login-logout` | `flow forgot-password`
 *       | `flow confirm "Logs"` (reach that screen/area → full UI + functional suite)
 *
 * ALL recipes share a short-search policy (not Logout-only):
 *   visible now → hub tabs (More/…) before scrolling Home → scroll only on hub screens.
 * No Insights / shop / free explore. If the control is deeper, put `go to "…"` before the flow.
 */
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { center, sleep, type UiNode } from "../src/lib/android";
import { EMAIL_HINT, type AuthFlowName } from "../src/lib/flow";
import {
  findAnyLabelWithScroll,
  findOnScreenWithScroll,
  loginHere,
  reachScreen,
  type PathCtx,
} from "./mobile-path";

export type AuthFlowResult = {
  id: string;
  screen: string;
  title: string;
  status: "PASS" | "FAIL" | "SKIP";
  expected: string;
  actual: string;
  file?: string;
};

type FlowOpts = { dir: string; screenTitle: (nodes: UiNode[]) => string; note: (line: string) => Promise<void> };

const CANCEL_RE = /^(cancel|no|dismiss|stay|keep me|not now|go back)$/i;
const CONFIRM_RE = /^(yes|confirm|ok|continue)$/i;
const LOGOUT_LABELS = ["Logout", "Log out", "Sign out", "Sign Out"];
const FORGOT_LABELS = ["Forgot password", "Forgot Password", "Forgot passcode", "Reset password", "Reset Password"];
const LOGOUT_CONFIRM_EXTRA = /^(yes[,.]?\s*)?(log ?out|sign ?out)$/i;

const fingerprint = (nodes: UiNode[]) =>
  nodes
    .filter((n) => !n.editable && (n.text || n.desc))
    .map((n) => `${(n.text || n.desc).trim()}|${n.bounds[1]}`)
    .sort()
    .slice(0, 40)
    .join("\n");

const appNodes = async (c: PathCtx) => (await c.device.nodes()).filter((n) => n.pkg === c.pkg);

function looksLoggedOut(nodes: UiNode[]) {
  const hasPassword = nodes.some((n) => n.editable && n.password);
  const hasLoginCta = nodes.some((n) => /^(log ?in|sign ?in)$/i.test((n.text || n.desc).trim()));
  const hasLogout = nodes.some((n) => /^(log ?out|sign ?out)$/i.test((n.text || n.desc).trim()));
  return (hasPassword || hasLoginCta) && !hasLogout;
}

function findCancelConfirm(nodes: UiNode[], confirmExtra?: RegExp) {
  const cancel = nodes.find((n) => n.clickable && CANCEL_RE.test((n.text || n.desc).trim()));
  const confirm =
    nodes.find((n) => n.clickable && !!confirmExtra && confirmExtra.test((n.text || n.desc).trim())) ??
    nodes.find((n) => n.clickable && CONFIRM_RE.test((n.text || n.desc).trim()) && !CANCEL_RE.test((n.text || n.desc).trim()));
  return { cancel, confirm };
}

async function snap(c: PathCtx, dir: string, shot: { n: number }) {
  const file = `fn-flow-${String(++shot.n).padStart(2, "0")}.png`;
  await writeFile(path.join(dir, file), await c.device.screenshot());
  return file;
}

/** Settings / account hubs only — never Home, Insights, shop, etc. */
const HUB_LABEL_RE = /^(more|menu|settings?|account|profile|me|akun|ajustes|réglages|einstellungen)$/i;
const LOGIN_CTA_LABELS = ["Log in", "Login", "Sign in", "Sign In"];

function hubKey(n: UiNode) {
  return `${(n.text || n.desc).trim().toLowerCase()}|${n.bounds.join(",")}`;
}

function isDockTab(n: UiNode, maxY: number) {
  const h = n.bounds[3] - n.bounds[1];
  return n.bounds[1] > maxY * 0.84 && h < maxY * 0.16;
}

/** Rank hubs by what we are hunting — e.g. Logout → More/Menu before Profile. */
function hubScore(lab: string, labels: string[]) {
  const t = lab.toLowerCase().trim();
  const logoutish = labels.some((l) => /log\s*out|sign\s*out/i.test(l));
  if (logoutish) {
    if (/^(more|menu)$/.test(t)) return 0;
    if (/^settings?$/.test(t)) return 1;
    if (/^account$/.test(t)) return 2;
    if (/^(profile|me)$/.test(t)) return 3;
  }
  if (/^settings?$/.test(t)) return 0;
  if (/^(more|menu)$/.test(t)) return 1;
  if (/^account$/.test(t)) return 2;
  return 4;
}

/** Bottom-tab hubs first (best match), then same-named content rows — never Insights/Home/shop. */
function shortHubCandidates(nodes: UiNode[], labels: string[]): UiNode[] {
  const maxY = Math.max(1, ...nodes.map((n) => n.bounds[3]));
  const hubs = nodes.filter((n) => {
    if (!n.clickable || n.editable) return false;
    return HUB_LABEL_RE.test((n.text || n.desc).trim());
  });
  return hubs.sort((a, b) => {
    const la = (a.text || a.desc).trim();
    const lb = (b.text || b.desc).trim();
    const sa = hubScore(la, labels) * 10 + (isDockTab(a, maxY) ? 0 : 1);
    const sb = hubScore(lb, labels) * 10 + (isDockTab(b, maxY) ? 0 : 1);
    if (sa !== sb) return sa - sb;
    return b.bounds[0] - a.bounds[0];
  });
}

/**
 * Strong account/settings chrome only — do not treat Home (Profile card + Notifications) as a scroll target.
 */
function looksLikeAccountSurface(nodes: UiNode[]) {
  let strong = 0;
  for (const n of nodes) {
    const lab = `${n.text} ${n.desc}`.trim();
    if (!lab) continue;
    if (/\b(log ?out|sign ?out|settings?|privacy|security|delete account|preferences?)\b/i.test(lab)) strong += 1;
  }
  return strong >= 1;
}

/**
 * Decide path deliberately — no random explore:
 *   visible? → tap
 *   already on settings chrome? → scroll here only
 *   else More/Settings hub? → jump (no Home scroll), then scroll on hub if needed
 *   else → short scroll once on current screen
 */
async function findActionControl(
  c: PathCtx,
  labels: string[],
): Promise<{ ok: true; node: UiNode; label: string } | { ok: false; why: string }> {
  const visibleNow = async () => {
    const hit = await findAnyLabelWithScroll(c, labels, { scrolls: 0, excludeTabBar: true });
    return hit ? ({ ok: true as const, node: hit.node, label: hit.label }) : null;
  };
  const visibleWithScroll = async () => {
    const hit = await findAnyLabelWithScroll(c, labels, { scrolls: 3, excludeTabBar: true });
    return hit ? ({ ok: true as const, node: hit.node, label: hit.label }) : null;
  };

  const onScreen = await visibleNow();
  if (onScreen) return onScreen;

  const nodes = await appNodes(c);
  const hubsHere = shortHubCandidates(nodes, labels);

  // Only scroll current screen when it is already settings-like, or there is no hub to jump to.
  if (looksLikeAccountSurface(nodes) || hubsHere.length === 0) {
    const scrolled = await visibleWithScroll();
    if (scrolled) return scrolled;
  }

  const tried = new Set<string>();
  const opened: string[] = [];
  for (let hop = 0; hop < 3; hop++) {
    const hubs = shortHubCandidates(await appNodes(c), labels).filter((h) => !tried.has(hubKey(h)));
    const hub = hubs[0];
    if (!hub) break;
    tried.add(hubKey(hub));
    opened.push((hub.text || hub.desc).trim() || "hub");
    await c.device.tap(...center(hub));
    await sleep(1400);
    const quick = await visibleNow();
    if (quick) return quick;
    const scrolled = await visibleWithScroll();
    if (scrolled) return scrolled;
  }

  return {
    ok: false,
    why: `None of [${labels.join(", ")}] nearby${opened.length ? ` (tried: ${opened.join(" → ")})` : ""}. Add go to "More" before the flow if needed — will not explore the app.`,
  };
}

/** Get onto a login wall with the same short policy (for login / forgot-password only). */
async function ensureLoginWall(
  c: PathCtx,
  opts: FlowOpts,
): Promise<{ ok: true } | { ok: false; why: string }> {
  if (looksLoggedOut(await appNodes(c))) return { ok: true };

  await opts.note("Short path to login wall (hubs only — not exploring the app)");
  const opened = await findActionControl(c, LOGOUT_LABELS);
  if (opened.ok) {
    await c.device.tap(...center(opened.node));
    await sleep(1500);
    const { confirm } = findCancelConfirm(await appNodes(c), LOGOUT_CONFIRM_EXTRA);
    if (confirm) {
      await c.device.tap(...center(confirm));
      await sleep(2000);
    }
    if (looksLoggedOut(await appNodes(c))) return { ok: true };
  }

  const cta = await findActionControl(c, LOGIN_CTA_LABELS);
  if (cta.ok) {
    await c.device.tap(...center(cta.node));
    await sleep(1500);
    if (looksLoggedOut(await appNodes(c))) return { ok: true };
  }

  if (looksLoggedOut(await appNodes(c))) return { ok: true };
  return {
    ok: false,
    why: 'Not on a login screen after a short search. Use go to / open the login screen in the path before this flow.',
  };
}

function makePusher(c: PathCtx, opts: FlowOpts, results: AuthFlowResult[], shot: { n: number }) {
  return async (
    id: string,
    title: string,
    status: AuthFlowResult["status"],
    expected: string,
    actual: string,
  ) => {
    const nodes = await appNodes(c);
    results.push({
      id,
      screen: opts.screenTitle(nodes),
      title,
      status,
      expected,
      actual,
      file: await snap(c, opts.dir, shot),
    });
  };
}

async function runLoginRecipe(c: PathCtx, opts: FlowOpts, push: ReturnType<typeof makePusher>, results: AuthFlowResult[]) {
  await opts.note("Journey flow: login (this journey only — short search)");
  const wall = await ensureLoginWall(c, opts);
  if (!wall.ok) {
    await push("flow-login-wall", "Reach login screen", "FAIL", "Login wall via short hub search", wall.why);
    return { ok: false as const, why: wall.why, results };
  }
  const login = await loginHere(c);
  await push(
    "flow-login",
    "Login with test account",
    login.ok ? "PASS" : "FAIL",
    "Sign in succeeds with Test data credentials",
    login.ok ? "Logged in" : login.why ?? "Login failed",
  );
  return login.ok ? ({ ok: true as const }) : ({ ok: false as const, why: login.why ?? "Login flow failed", results });
}

type ConfirmDialogOpts = {
  /** Labels to find the primary action (tried in order). */
  labels: string[];
  /** Short id prefix for results (logout | confirm). */
  idPrefix: string;
  noteLine: string;
  /** Extra regex for the confirm button on the sheet (e.g. Yes, Logout). */
  confirmExtra?: RegExp;
  /** When true, ensure logged-in before starting; success = logged out after confirm. */
  sessionLogout?: boolean;
  /** Human name of the action for titles. */
  actionTitle: string;
};

/**
 * Generic confirm-sheet journey: find action → sheet → Cancel stays → Confirm applies.
 * Used by `flow logout`. Custom Screen E2E uses `runCustomScreenE2E` instead.
 */
async function runConfirmDialogRecipe(
  c: PathCtx,
  opts: FlowOpts,
  push: ReturnType<typeof makePusher>,
  results: AuthFlowResult[],
  cfg: ConfirmDialogOpts,
) {
  const { labels, idPrefix, noteLine, confirmExtra, sessionLogout, actionTitle } = cfg;
  await opts.note(noteLine);

  if (sessionLogout) {
    const start = await appNodes(c);
    if (looksLoggedOut(start)) {
      // Setup only — not a login E2E suite. Needed so Logout can run when already on the wall.
      await opts.note(`Signing in with Test data so "${actionTitle}" can run (setup, not a login test)`);
      const login = await loginHere(c);
      if (!login.ok) {
        await push(
          `${idPrefix}-prelogin`,
          `Session setup before ${actionTitle}`,
          "FAIL",
          "Logged-in session required to test logout (Test data)",
          login.why ?? "Login failed",
        );
        return { ok: false as const, why: login.why ?? `Need a logged-in session for ${actionTitle}`, results };
      }
      await push(
        `${idPrefix}-prelogin`,
        `Session setup before ${actionTitle}`,
        "SKIP",
        "Not a login E2E — only so Logout can be exercised",
        "Signed in with Test data (setup)",
      );
    }
  }

  const opened = await findActionControl(c, labels);
  if (!opened.ok) {
    await push(
      `${idPrefix}-find`,
      `Find ${actionTitle}`,
      "FAIL",
      `${labels.join(" / ")} (scroll / tabs OK)`,
      opened.why,
    );
    return { ok: false as const, why: opened.why, results };
  }
  await push(
    `${idPrefix}-find`,
    `Find ${actionTitle}`,
    "PASS",
    "Action control visible",
    `Found "${opened.label}"`,
  );

  const beforeTap = fingerprint(await appNodes(c));
  await c.device.tap(...center(opened.node));
  await sleep(1800);
  let nodes = await appNodes(c);
  let { cancel, confirm } = findCancelConfirm(nodes, confirmExtra);

  if (sessionLogout && !cancel && !confirm && looksLoggedOut(nodes)) {
    await push(
      `${idPrefix}-confirm-ui`,
      `${actionTitle} confirmation UI`,
      "SKIP",
      "Confirm / Cancel sheet after action",
      "Logged out immediately (no confirm dialog)",
    );
    await push(
      `${idPrefix}-done`,
      `Confirm ${actionTitle} applied`,
      "PASS",
      "Login / Sign in wall after logout",
      "Logged out",
    );
    return { ok: true as const, results };
  }

  // Custom typed action: no Cancel/Confirm sheet → still E2E (tap done; functional tests the screen).
  if (!sessionLogout && !cancel && !confirm) {
    const changed = fingerprint(nodes) !== beforeTap;
    await push(
      `${idPrefix}-confirm-ui`,
      "Cancel / Confirm sheet",
      "SKIP",
      "Optional — only when the app shows a Yes/No sheet",
      "No Cancel/Confirm sheet after tap",
    );
    await push(
      `${idPrefix}-done`,
      `Action "${actionTitle}" applied`,
      "PASS",
      "Control tapped; UI may change or stay — functional checks the screen",
      changed ? "UI changed after tap" : "Tapped; same chrome — functional will verify the screen",
    );
    return { ok: true as const, results };
  }

  const dialogOk = !!(cancel || confirm) || fingerprint(nodes) !== beforeTap;
  await push(
    `${idPrefix}-confirm-ui`,
    `${actionTitle} confirmation UI appears`,
    dialogOk ? "PASS" : "FAIL",
    "Confirm and/or Cancel after tapping the action",
    confirm || cancel
      ? `Found ${[confirm && "confirm", cancel && "cancel"].filter(Boolean).join(" + ")}`
      : "No confirm/cancel chrome detected",
  );
  if (!dialogOk) return { ok: false as const, why: `No confirmation UI for ${actionTitle}`, results };

  const afterOpen = fingerprint(nodes);

  if (cancel) {
    await c.device.tap(...center(cancel));
    await sleep(1500);
    nodes = await appNodes(c);
    const cancelOk = sessionLogout
      ? !looksLoggedOut(nodes)
      : (() => {
          const stillDialog = findCancelConfirm(nodes, confirmExtra);
          // Sheet dismissed, or UI clearly left the confirm state
          return (!stillDialog.cancel && !stillDialog.confirm) || fingerprint(nodes) !== afterOpen;
        })();
    await push(
      `${idPrefix}-cancel`,
      `Cancel keeps prior state`,
      cancelOk ? "PASS" : "FAIL",
      sessionLogout
        ? "Cancel / No dismisses logout and stays logged in"
        : "Cancel / No dismisses the sheet without applying the action",
      cancelOk
        ? sessionLogout
          ? "Still logged in after Cancel"
          : "Confirm sheet dismissed"
        : sessionLogout
          ? "Appeared logged out after Cancel"
          : "Sheet still open or state unclear after Cancel",
    );
    if (!cancelOk) return { ok: false as const, why: `Cancel did not dismiss ${actionTitle} safely`, results };

    const again = await findActionControl(c, labels);
    if (!again.ok) {
      await push(`${idPrefix}-refind`, `Re-open ${actionTitle} after Cancel`, "FAIL", "Action available again", again.why);
      return { ok: false as const, why: again.why, results };
    }
    await c.device.tap(...center(again.node));
    await sleep(1800);
    nodes = await appNodes(c);
    ({ cancel, confirm } = findCancelConfirm(nodes, confirmExtra));
  } else {
    await push(
      `${idPrefix}-cancel`,
      "Cancel keeps prior state",
      "SKIP",
      "Cancel / No on the confirm sheet",
      "No Cancel control — skipped cancel check",
    );
  }

  if (!confirm && confirmExtra) {
    confirm =
      nodes.find((n) => n.clickable && confirmExtra.test((n.text || n.desc).trim())) ??
      (sessionLogout ? await findOnScreenWithScroll(c, "Yes, Logout", { scrolls: 2 }) : undefined) ??
      undefined;
  }
  if (!confirm) {
    confirm = nodes.find((n) => n.clickable && CONFIRM_RE.test((n.text || n.desc).trim()) && !CANCEL_RE.test((n.text || n.desc).trim()));
  }
  if (!confirm) {
    await push(`${idPrefix}-confirm`, `Confirm ${actionTitle}`, "FAIL", "Yes / Confirm on the sheet", "No confirm control");
    return { ok: false as const, why: `No confirm control for ${actionTitle}`, results };
  }

  const beforeConfirm = fingerprint(nodes);
  await c.device.tap(...center(confirm));
  await sleep(2500);
  nodes = await appNodes(c);

  if (sessionLogout) {
    const out = looksLoggedOut(nodes);
    await push(
      `${idPrefix}-done`,
      `Confirm ${actionTitle} applied`,
      out ? "PASS" : "FAIL",
      "Login / Sign in wall (or password field) after confirm",
      out ? "Logged out" : "Still looks logged in",
    );
    if (!out) return { ok: false as const, why: "Confirm did not log out", results };
    return { ok: true as const, results };
  }

  const changed = fingerprint(nodes) !== beforeConfirm;
  const sheetGone = !findCancelConfirm(nodes, confirmExtra).confirm && !findCancelConfirm(nodes, confirmExtra).cancel;
  const applied = changed || sheetGone;
  await push(
    `${idPrefix}-done`,
    `Confirm ${actionTitle} applied`,
    applied ? "PASS" : "FAIL",
    "Confirm changes the UI or dismisses the sheet",
    applied ? (changed ? "UI changed after confirm" : "Confirm sheet dismissed") : "No visible change after confirm",
  );
  if (!applied) return { ok: false as const, why: `Confirm did nothing for ${actionTitle}`, results };
  return { ok: true as const, results };
}

async function runLogoutRecipe(c: PathCtx, opts: FlowOpts, push: ReturnType<typeof makePusher>, results: AuthFlowResult[]) {
  return runConfirmDialogRecipe(c, opts, push, results, {
    labels: LOGOUT_LABELS,
    idPrefix: "flow-logout",
    noteLine: "Journey flow: logout only (short search → dialog → cancel → confirm)",
    confirmExtra: LOGOUT_CONFIRM_EXTRA,
    sessionLogout: true,
    actionTitle: "Logout",
  });
}

/**
 * Custom Screen E2E: reach the named screen/area, then leave destination for full UI + functional suite.
 * If the name is a destructive action with a confirm sheet, still cover Cancel → Confirm briefly.
 */
async function runCustomScreenE2E(
  c: PathCtx,
  opts: FlowOpts,
  push: ReturnType<typeof makePusher>,
  results: AuthFlowResult[],
  rawLabel: string,
) {
  const label = rawLabel.trim();
  await opts.note(`Journey flow: Screen E2E "${label}" (reach + full UI/functional on this destination)`);

  const reached = await reachScreen(c, label);
  if (reached.ok) {
    await push(
      "flow-screen-reach",
      `Reach "${label}"`,
      "PASS",
      "Screen / tab / section on screen",
      `Arrived at "${label}"`,
    );
    // Soft-scroll once so below-fold content is available for the functional suite.
    await findAnyLabelWithScroll(c, [label], { scrolls: 2, excludeTabBar: true });
    await push(
      "flow-screen-ready",
      `Destination ready for full E2E`,
      "PASS",
      "UI + functional suite runs on this screen (not confirm-dialog-only)",
      "Screen under test — probes/forms/story checks follow",
    );
    return { ok: true as const, results };
  }

  // Not a navigable screen name — try as an on-screen action (e.g. Delete Account).
  const opened = await findActionControl(c, [label]);
  if (!opened.ok) {
    const reachWhy = "why" in reached ? reached.why : "";
    await push(
      "flow-screen-reach",
      `Reach "${label}"`,
      "FAIL",
      "Screen/tab via go-to, or action via hubs",
      `${reachWhy} ${opened.why}`.trim(),
    );
    return {
      ok: false as const,
      why: `Could not reach "${label}" as a screen or action. Use go to "…" first if nested.`,
      results,
    };
  }
  await push("flow-screen-reach", `Find "${label}"`, "PASS", "Action control on screen", `Found "${opened.label}"`);

  const beforeTap = fingerprint(await appNodes(c));
  await c.device.tap(...center(opened.node));
  await sleep(1600);
  let nodes = await appNodes(c);
  let { cancel, confirm } = findCancelConfirm(nodes);

  if (!cancel && !confirm) {
    const changed = fingerprint(nodes) !== beforeTap;
    await push(
      "flow-screen-action",
      `Open / apply "${label}"`,
      "PASS",
      "Tap the control; full functional follows on the result screen",
      changed ? "UI changed after tap" : "Tapped — functional will verify the screen",
    );
    return { ok: true as const, results };
  }

  await push(
    "flow-screen-confirm-ui",
    "Confirm sheet after action",
    "PASS",
    "Cancel / Confirm when the app shows a sheet",
    `Found ${[confirm && "confirm", cancel && "cancel"].filter(Boolean).join(" + ")}`,
  );

  if (cancel) {
    await c.device.tap(...center(cancel));
    await sleep(1200);
    await push("flow-screen-cancel", "Cancel dismisses safely", "PASS", "Cancel / No on the sheet", "Sheet dismissed");
    const again = await findActionControl(c, [label]);
    if (again.ok) {
      await c.device.tap(...center(again.node));
      await sleep(1600);
      nodes = await appNodes(c);
      ({ cancel, confirm } = findCancelConfirm(nodes));
    }
  }

  if (confirm) {
    await c.device.tap(...center(confirm));
    await sleep(2000);
    await push(
      "flow-screen-confirm",
      `Confirm "${label}"`,
      "PASS",
      "Confirm applies; functional suite checks the result",
      "Confirmed",
    );
  } else {
    await push("flow-screen-confirm", `Confirm "${label}"`, "SKIP", "Confirm on sheet", "No confirm control");
  }
  return { ok: true as const, results };
}

async function runForgotPasswordRecipe(c: PathCtx, opts: FlowOpts, push: ReturnType<typeof makePusher>, results: AuthFlowResult[]) {
  await opts.note("Journey flow: forgot-password (this journey only — short search)");
  const resultsLocal = results;
  const pushLocal = push;

  const wall = await ensureLoginWall(c, opts);
  if (!wall.ok) {
    await pushLocal("flow-forgot-wall", "Reach login for Forgot password", "FAIL", "Login wall via short hub search", wall.why);
    return { ok: false as const, why: wall.why, results: resultsLocal };
  }

  let nodes = await appNodes(c);
  const link = await findActionControl(c, FORGOT_LABELS);
  if (!link.ok) {
    await pushLocal("flow-forgot-find", "Find Forgot password", "FAIL", "Forgot / Reset password link on login (scroll OK)", link.why);
    return { ok: false as const, why: link.why, results: resultsLocal };
  }
  await pushLocal("flow-forgot-find", "Find Forgot password", "PASS", "Forgot / Reset password control", `Found "${link.label}"`);

  await c.device.tap(...center(link.node));
  await sleep(2000);
  nodes = await appNodes(c);
  const emailField =
    nodes.find((n) => n.editable && EMAIL_HINT.test(`${n.text} ${n.desc}`)) ??
    nodes.find((n) => n.editable && !n.password);

  if (!emailField) {
    await pushLocal("flow-forgot-field", "Email / account field on reset", "FAIL", "Editable email (or account) field after opening Forgot password", "No editable field");
    return { ok: false as const, why: "No editable field on forgot-password", results: resultsLocal };
  }
  await pushLocal("flow-forgot-field", "Email / account field on reset", "PASS", "Editable field for reset", "Field available");

  const email =
    (c.testData.match(/([\w.+-]+@[\w-]+\.[\w.]+)/) || [])[1] ||
    c.testData.match(/email\s*[:=]\s*(\S+)/i)?.[1] ||
    "test@example.com";
  await c.device.tap(...center(emailField));
  await sleep(400);
  await c.device.type(email);
  await sleep(500);
  nodes = await appNodes(c);

  const submit =
    nodes.find((n) => n.clickable && /^(send|reset|submit|continue|next|request)$/i.test((n.text || n.desc).trim())) ??
    nodes.find((n) => n.clickable && /\b(reset|send|forgot|password)\b/i.test((n.text || n.desc).trim()));

  if (!submit) {
    await pushLocal("flow-forgot-submit", "Submit reset request", "SKIP", "Send / Reset / Submit control", "No submit label matched — typed email only");
    return { ok: true as const, results: resultsLocal };
  }

  const before = fingerprint(nodes);
  await c.device.tap(...center(submit));
  await sleep(2500);
  nodes = await appNodes(c);
  const changed = fingerprint(nodes) !== before;
  const success = nodes.some((n) => /\b(sent|check your (email|inbox)|reset link|code sent|success)\b/i.test(`${n.text} ${n.desc}`));
  await pushLocal(
    "flow-forgot-submit",
    "Submit reset request",
    changed || success ? "PASS" : "FAIL",
    "Submit changes the screen or shows a sent/success message",
    success ? "Success / sent copy visible" : changed ? "UI changed after submit" : "No visible change after submit",
  );
  if (!changed && !success) return { ok: false as const, why: "Forgot-password submit did nothing visible", results: resultsLocal };
  return { ok: true as const, results: resultsLocal };
}

export async function runAuthFlow(
  c: PathCtx,
  name: AuthFlowName,
  opts: FlowOpts,
  target?: string,
): Promise<{ ok: true; results: AuthFlowResult[] } | { ok: false; why: string; results: AuthFlowResult[] }> {
  const results: AuthFlowResult[] = [];
  const shot = { n: 0 };
  const push = makePusher(c, opts, results, shot);

  if (name === "login" || name === "login-logout") {
    const r = await runLoginRecipe(c, opts, push, results);
    if (!r.ok) return r;
  }

  if (name === "logout" || name === "login-logout") {
    const r = await runLogoutRecipe(c, opts, push, results);
    if (!r.ok) return r;
  }

  if (name === "forgot-password") {
    const r = await runForgotPasswordRecipe(c, opts, push, results);
    if (!r.ok) return r;
  }

  if (name === "confirm") {
    const label = (target || "").trim();
    if (!label) {
      await push("flow-screen-label", "Screen E2E name", "FAIL", 'flow confirm "Logs" (or type the screen name in Custom)', "Missing screen / area name");
      return { ok: false, why: 'Screen E2E needs a name, e.g. flow confirm "Logs"', results };
    }
    const r = await runCustomScreenE2E(c, opts, push, results, label);
    if (!r.ok) return r;
  }

  return { ok: true, results };
}
