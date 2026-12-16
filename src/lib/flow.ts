/**
 * How the agents find the screens a module is about.
 *
 * 1. Story keywords (always): words from the story and acceptance criteria. Explorers try matching
 *    buttons and links first, and the first screen that shows them is treated as the target screen.
 * 2. Optional path (Setup → Screen path). Prefer naming the destination — you do not need every
 *    intermediate tap (tutorials, Next, Get Started are advanced automatically):
 *      go to "Edit Profile"          reach that screen/tab/hub and stay there (no auto drill-in)
 *      go into "Section Name"        enter a content card under that mid-screen section (explicit inside)
 *      tap "Logout"                  exact button/row (actions like Logout — not go to)
 *      flow logout                   E2E journey (not app-specific): dialog cancel + confirm
 *      flow login                    E2E login with Test data
 *      flow login-logout             login then logout
 *      flow forgot-password          E2E reset entry (link → email → submit)
 *      flow confirm "Logout"         Custom flow: type a journey/action name (recipe or confirm-sheet E2E)
 *      flow area "Logs"              Custom screen/area: reach that place + full UI/functional
 *      login                         log in with the test account from Test data
 *      open /cart                    web: URL or path; mobile: deep link (myapp://cart)
 *      tap "Shop"                    or: click "Shop" (exact item when you need a specific card)
 *      tap? "English"                optional: tapped when it is on screen, skipped when not
 *      type "shirt" into "Search"
 *      back
 *      wait 2
 *    Steps may also be on one line, separated by → or ->.
 *
 * Built-in `flow …` recipes = standard cross-app journeys (dropdown).
 * Two typed options: Custom flow (journey/action) and Custom screen/area (destination UI+functional).
 * Go to = navigate only. Flow = test related journey/area end-to-end.
 * Add new cross-app recipes in JOURNEY_FLOWS only when the pattern is reusable.
 */

/** Built-in E2E journey recipes — extend here (aliases → canonical name). */
export const JOURNEY_FLOWS = {
  logout: {
    label: "Logout (cancel + confirm)",
    aliases: ["logout", "signout", "sign-out", "log-out"],
    needsTarget: false,
  },
  login: {
    label: "Login",
    aliases: ["login", "signin", "sign-in", "log-in"],
    needsTarget: false,
  },
  "login-logout": {
    label: "Login - logout",
    aliases: ["login-logout", "signin-signout", "loginlogout"],
    needsTarget: false,
  },
  "forgot-password": {
    label: "Forgot password",
    aliases: ["forgot-password", "forgotpassword", "reset-password", "forgot-password-reset"],
    needsTarget: false,
  },
  /**
   * Type a journey/action name (Logout, Delete Account, …).
   * Built-in match → that recipe; else on-screen action → cancel+confirm flow E2E.
   */
  confirm: {
    label: "Custom flow (type name)",
    aliases: ["confirm", "confirm-dialog", "dialog", "action", "custom-action", "custom"],
    needsTarget: true,
  },
  /**
   * Type a screen/tab/section (Logs, More, Edit Profile, …).
   * Reach it and run full destination UI + functional E2E (max relevant checks).
   */
  area: {
    label: "Custom screen / area (type name)",
    aliases: ["area", "screen", "custom-screen", "screen-e2e", "area-e2e"],
    needsTarget: true,
  },
} as const;

export type AuthFlowName = keyof typeof JOURNEY_FLOWS;

/** Typed flows that need a free-text target in the UI / path syntax. */
export const TARGETED_FLOWS: ReadonlySet<AuthFlowName> = new Set(["confirm", "area"]);

/** Auth recipes own their E2E checks; typed custom/area still run the normal functional suite. */
export const AUTH_OWNED_FLOWS: ReadonlySet<AuthFlowName> = new Set([
  "logout",
  "login",
  "login-logout",
  "forgot-password",
]);

export function journeyNeedsTarget(name: AuthFlowName): boolean {
  return JOURNEY_FLOWS[name].needsTarget;
}

/** Normalize "Login - logout" / "forgot password" → journey keys. */
export function normalizeJourneyKey(raw: string) {
  return raw
    .toLowerCase()
    .trim()
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-");
}

export function parseJourneyFlowName(raw: string): AuthFlowName | null {
  const key = normalizeJourneyKey(raw);
  for (const [name, meta] of Object.entries(JOURNEY_FLOWS) as [AuthFlowName, (typeof JOURNEY_FLOWS)[AuthFlowName]][]) {
    const aliases: readonly string[] = meta.aliases;
    if (name === key || aliases.includes(key) || normalizeJourneyKey(meta.label) === key) return name;
  }
  return null;
}

/**
 * When Custom flow types a known journey (e.g. "Logout"), resolve to that built-in.
 */
export function resolveBuiltInFromCustomTarget(
  raw: string,
): Exclude<AuthFlowName, "confirm" | "area"> | null {
  const name = parseJourneyFlowName(raw);
  if (!name || name === "confirm" || name === "area") return null;
  return name;
}

export type PathStep =
  | { kind: "login" }
  | { kind: "open"; target: string }
  | { kind: "reach"; text: string }
  | { kind: "enter"; text: string }
  | { kind: "tap"; text: string; optional?: boolean }
  | { kind: "type"; value: string; field: string }
  | { kind: "back" }
  | { kind: "wait"; seconds: number }
  /** `target` required for `confirm` (custom flow) and `area` (screen/area E2E). */
  | { kind: "flow"; name: AuthFlowName; target?: string };

const unquote = (s: string) => s.trim().replace(/^["'“”‘’](.*)["'“”‘’]$/, "$1").trim();

/** URL, site path, or app deep link — as opposed to a screen name like "Edit Profile". */
function looksLikeLink(target: string) {
  return /^(https?:\/\/|\/|[a-z][a-z0-9+.-]*:\/\/)/i.test(target);
}

export function parsePath(text: string): { steps: PathStep[]; errors: string[] } {
  const steps: PathStep[] = [];
  const errors: string[] = [];
  const lines = text
    .replace(/\r/g, "")
    .split(/\n|→|->/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  for (const line of lines) {
    let m: RegExpMatchArray | null;
    if (/^(log ?in|sign ?in)$/i.test(line)) steps.push({ kind: "login" });
    else if ((m = line.match(/^flow\s+(.+)$/i))) {
      const rest = m[1].trim();
      // `flow confirm "Logout"` | `flow area "Logs"` | `flow screen "Logs"`
      const withTarget = rest.match(
        /^(confirm(?:-dialog)?|dialog|custom-action|custom-screen|action|area|screen(?:-e2e)?|area-e2e|custom)\s+(.+)$/i,
      );
      if (withTarget) {
        const kindKey = withTarget[1].toLowerCase();
        const target = unquote(withTarget[2]);
        // `custom-screen` / area / screen* → area; bare `custom` / confirm / action → custom flow
        const flowName: AuthFlowName = /^(area|screen|custom-screen)/i.test(kindKey) ? "area" : "confirm";
        if (!target) {
          errors.push(
            flowName === "area"
              ? `Custom screen/area needs a name: flow area "Logs"`
              : `Custom flow needs a name: flow confirm "Logout"`,
          );
        } else {
          steps.push({ kind: "flow", name: flowName, target });
        }
      } else {
        const name = parseJourneyFlowName(unquote(rest));
        if (!name) {
          errors.push(
            `Unknown flow "${unquote(rest)}". Standard: ${Object.keys(JOURNEY_FLOWS)
              .filter((k) => !TARGETED_FLOWS.has(k as AuthFlowName))
              .join(", ")}. Typed: flow confirm "Logout" or flow area "Logs".`,
          );
        } else if (journeyNeedsTarget(name)) {
          errors.push(
            name === "area"
              ? `flow area needs a name: flow area "Logs"`
              : `flow confirm needs a name: flow confirm "Logout"`,
          );
        } else {
          steps.push({ kind: "flow", name });
        }
      }
    } else if ((m = line.match(/^(?:go into|go in to|go in|enter|open in|inside)\s+(.+)$/i))) {
      const target = unquote(m[1]);
      if (!target) errors.push(`Go into needs a section or area name: "${line}"`);
      else steps.push({ kind: "enter", text: target });
    } else if ((m = line.match(/^(?:open|visit)\s+(.+)$/i))) {
      const target = unquote(m[1]);
      if (!target) errors.push(`Open needs a URL or deep link: "${line}"`);
      else steps.push({ kind: "open", target });
    } else if ((m = line.match(/^(?:go to|goto|reach|screen)\s+(.+)$/i))) {
      const target = unquote(m[1]);
      if (!target) errors.push(`Go to needs a screen name (or a URL): "${line}"`);
      else if (looksLikeLink(target)) steps.push({ kind: "open", target });
      else steps.push({ kind: "reach", text: target });
    } else if ((m = line.match(/^type\s+(.+?)\s+(?:into|in)\s+(.+)$/i))) {
      const value = unquote(m[1]);
      const field = unquote(m[2]);
      if (!value || !field) errors.push(`Type needs a value and a field: "${line}"`);
      else steps.push({ kind: "type", value, field });
    } else if ((m = line.match(/^(?:tap|click|press|select|choose)(\?)?\s+(?:on\s+)?(.+?)(\s+if (?:shown|there|present|visible))?$/i))) {
      const textLabel = unquote(m[2]);
      if (!textLabel) errors.push(`Tap needs a label: "${line}"`);
      else steps.push({ kind: "tap", text: textLabel, ...(m[1] || m[3] ? { optional: true } : {}) });
    } else if (/^(back|go back)$/i.test(line)) steps.push({ kind: "back" });
    else if ((m = line.match(/^wait\s+(\d+(?:\.\d+)?)\s*s?/i))) steps.push({ kind: "wait", seconds: Math.min(30, Number(m[1])) });
    else
      errors.push(
        `Could not read: "${line}". Use go to "…", go into "…", flow ${Object.keys(JOURNEY_FLOWS).join("|")}, login, open …, tap "…", tap? "…", type "…" into "…", back or wait N.`,
      );
  }
  return { steps, errors };
}

export const describeStep = (s: PathStep) =>
  s.kind === "login"
    ? "Log in with the test account"
    : s.kind === "open"
      ? `Open ${s.target}`
      : s.kind === "reach"
        ? `Go to "${s.text}"`
        : s.kind === "enter"
          ? `Go into "${s.text}"`
          : s.kind === "flow"
            ? s.name === "confirm" && s.target
              ? (() => {
                  const builtIn = resolveBuiltInFromCustomTarget(s.target);
                  return builtIn
                    ? `Flow: ${JOURNEY_FLOWS[builtIn].label}`
                    : `Custom flow: "${s.target}"`;
                })()
              : s.name === "area" && s.target
                ? `Custom screen/area: "${s.target}"`
                : `Flow: ${JOURNEY_FLOWS[s.name].label}`
            : s.kind === "tap"
              ? `Tap "${s.text}"${s.optional ? " if shown" : ""}`
              : s.kind === "type"
                ? `Type "${/pass|pin|otp/i.test(s.field) ? "•••••" : s.value}" into "${s.field}"`
                : s.kind === "back"
                  ? "Go back"
                  : `Wait ${s.seconds} s`;

/** One PathStep back to the line syntax agents parse. */
export function formatPathStep(s: PathStep): string {
  switch (s.kind) {
    case "login":
      return "login";
    case "open":
      return `open ${s.target}`;
    case "reach":
      return `go to "${s.text}"`;
    case "enter":
      return `go into "${s.text}"`;
    case "flow":
      return TARGETED_FLOWS.has(s.name) && s.target
        ? `flow ${s.name === "area" ? "area" : "confirm"} "${s.target}"`
        : `flow ${s.name}`;
    case "tap":
      return `${s.optional ? "tap?" : "tap"} "${s.text}"`;
    case "type":
      return `type "${s.value}" into "${s.field}"`;
    case "back":
      return "back";
    case "wait":
      return `wait ${s.seconds}`;
  }
}

export const serializePath = (steps: PathStep[]) => steps.map(formatPathStep).join("\n");

/** True when Test data has both an email address and a `password:` line (needed for path `login`). */
export function hasLoginCredentials(testData: string) {
  return /([\w.+-]+@[\w-]+\.[\w.]+)/.test(testData) && /password\s*[:=]\s*\S+/i.test(testData);
}

/** Path steps that sign in (or go to a screen that usually sits behind login). */
export function pathNeedsTestAccount(steps: PathStep[]) {
  return steps.some((s) => {
    if (s.kind === "login" || s.kind === "reach") return true;
    if (s.kind !== "flow") return false;
    if (s.name === "login" || s.name === "login-logout" || s.name === "forgot-password") return true;
    if (s.name === "confirm" && s.target) {
      const builtIn = resolveBuiltInFromCustomTarget(s.target);
      return builtIn === "login" || builtIn === "login-logout" || builtIn === "forgot-password";
    }
    return false;
  });
}

/** Resolve an `open` target against the web start URL (relative paths) or return absolute/deep links as-is. */
export function resolveOpenTarget(target: string, baseUrl: string): string | null {
  const t = target.trim();
  if (!t) return null;
  try {
    return new URL(t, baseUrl.trim() || undefined).href;
  } catch {
    return t;
  }
}

const STOP = new Set(
  (
    "want able that this with from have will should when then given user users customer customers they their them there " +
    "into onto after before about which while where what would could also only just more most some such than very each " +
    "screen page app application button click tap shows show shown display displayed displays able see sees view views " +
    "able must need needs make makes made using use used get gets order so-that because other others same"
  ).split(" "),
);

/** Words (and quoted phrases) from the story and acceptance criteria that name what the module is about. */
export function storyKeywords(story: string, criteria: string): string[] {
  const text = `${story}\n${criteria}`;
  const quoted = [...text.matchAll(/["“']([^"”']{3,40})["”']/g)].map((m) => m[1].toLowerCase().trim());
  const words = text
    .toLowerCase()
    .replace(/\bac\d+\b/g, " ")
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4 && !STOP.has(w) && !/^\d+$/.test(w));
  const counts = new Map<string, number>();
  for (const w of words) counts.set(w, (counts.get(w) ?? 0) + 1);
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([w]) => w);
  return [...new Set([...quoted, ...ranked])].slice(0, 15);
}

/** Actionable functional probes preferred from story / acceptance criteria (rule-based, no AI). */
export type FunctionalProbeIntent = { kind: "see" | "tap" | "keyword"; text: string };

export function functionalProbeIntents(story: string, criteria: string): FunctionalProbeIntent[] {
  const text = `${story}\n${criteria}`.trim();
  if (!text) return [];
  const out: FunctionalProbeIntent[] = [];
  const push = (kind: FunctionalProbeIntent["kind"], raw: string) => {
    const t = raw.replace(/\s+/g, " ").trim();
    if (t.length < 3 || t.length > 48) return;
    if (STOP.has(t.toLowerCase())) return;
    out.push({ kind, text: t });
  };
  for (const m of text.matchAll(/["“']([^"”']{3,40})["”']/g)) push("see", m[1]);
  for (const line of text.split(/\n+/)) {
    const t = line.replace(/^\s*[-*•\d.)]+\s*/, "").trim();
    if (!t || t.length < 8) continue;
    let m: RegExpMatchArray | null;
    if ((m = t.match(/\b(?:tap|click|open|select|press)\s+(?:on\s+|the\s+)?["“']?([^"”'.]{3,40})["”']?/i))) {
      push("tap", m[1]);
    } else if ((m = t.match(/\b(?:see|show|shows|display|displays|view|views)\s+(?:the\s+)?["“']?([^"”'.]{3,40})["”']?/i))) {
      push("see", m[1]);
    }
  }
  for (const k of storyKeywords(story, criteria).slice(0, 8)) push("keyword", k);
  const seen = new Set<string>();
  return out.filter((i) => {
    const key = `${i.kind}:${i.text.toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 12);
}

/** How many keywords a label or a screen's texts contain (whole-word, simple plural tolerant). */
export function keywordHits(text: string, keywords: string[]) {
  const t = ` ${text.toLowerCase().replace(/[^a-z0-9]+/g, " ")} `;
  return keywords.filter((k) => {
    const base = k.replace(/[^a-z0-9 ]+/g, " ").trim().replace(/s$/, "");
    return base && new RegExp(`\\b${base.replace(/ /g, "\\s+")}(s|es)?\\b`).test(t);
  }).length;
}

/** Field hints in common app languages (English, Spanish, French, Portuguese, German). Case-insensitive. */
export const EMAIL_HINT = /e-?mail|correo|courriel|endere[cç]o de e-?mail/i;
export const PASSWORD_HINT = /pass|contrase[nñ]a|clave|mot de passe|senha|kennwort/i;
