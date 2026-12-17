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
  const bullets = text
    .split(/\n+/)
    .map((line) => plainLineSafe(line))
    .filter((line) => line.length >= 3 && line.length <= 40 && line.split(/\s+/).length <= 5);
  return [...new Set([...quoted, ...bullets.map((line) => line.toLowerCase()), ...ranked])].slice(0, 24);
}

function plainLineSafe(line: string) {
  return line
    .replace(/^\s*[-*•#\d.)]+\s*/, "")
    .replace(/[*_`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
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
    if ((m = t.match(/\b(?:tapping|tap|clicking|click|opening|open|selecting|select|pressing|press)\s+(?:on\s+)?(?:the\s+)?["“']([^"”']{3,40})["”']/i))
      || (m = t.match(/\b(?:tapping|tap|clicking|click|opening|open|selecting|select|pressing|press)\s+(?:on\s+)?(?:the\s+)?([A-Za-z][A-Za-z0-9 /&'-]{2,40}?)(?=\s*(?:option|button|link|screen)?\s*[,.]|$)/i))) {
      if (!/^(it|this|that|this option|on it|on this)$/i.test(m[1].trim()) && !/\b(user will|redirect)/i.test(m[1])) push("tap", m[1]);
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
  }).slice(0, 24);
}

export type StoryAction = {
  /**
   * see: copy or a control is on screen. tap: press it (and land on `expect`). reach: get to a named place.
   * visual: a colour, icon or border rule that needs eyes on the screenshot. range: how far a list or calendar
   * may scroll (`max` units forward from the current one).
   */
  kind: "see" | "tap" | "reach" | "visual" | "range";
  text: string;
  expect?: string;
  surface?: "app" | "web";
  /** The top-level acceptance-criteria point the step sits under. */
  section?: string;
  /** The screen this point is about, when the story says so ("On the Logs screen …", lines under "Logs – navigates to …"). */
  on?: string;
  max?: number;
};

const cleanStoryTarget = (raw: string) =>
  raw
    .replace(/["“”]/g, "")
    .replace(/^(the|a|an)\s+/i, "")
    .replace(/\s+(screen|option|button|link|cta|control|section|tab)$/i, "")
    .replace(/\s+page$/i, (suffix, _offset, full) => (full.trim().split(/\s+/).length > 2 ? "" : suffix))
    .replace(/[.:]+$/, "")
    .replace(/\s+/g, " ")
    .trim();

/** "On Mobile:", "Web only:" at the start of a line. */
const SURFACE_PREFIX = /^(?:on\s+)?(mobile(?:\s+app)?|app|ios|android|web)(?:\s+only)?\s*:\s*/i;
/** "(Mobile only)", "(Mobile App)", "(Web)" inside a line. */
const SURFACE_NOTE = /\(\s*(mobile|app|ios|android|web)(?:\s+(?:only|app))?\s*\)/i;
/** A point another story owns. */
const ELSEWHERE_LINE = /\b(?:separate|another|different|other)\s+(?:story|ticket)\b|\bout of scope\b/i;
/** Requirement prose ("The calendar opens with", "Days are shown with …"), not copy on the screen. */
const STORY_PROSE =
  /\b(allows?|opens?|shows?|shown|displays?|displayed|depends?|represents?|calculated|changes?|arrives?|becomes?|in view|move|scroll(?:s|ing)?|confirms?|estimated|assumed|handled|covered|appears?|starts?|up to|such as|if applicable|is|are|was|will|can|cannot|only|tappable|clickable|selected)\b/i;
/** A time span the story talks about ("current month", "future months"), not a label. */
const TIME_SPAN = /\b(current|future|previous|past|next|upcoming)\s+(months?|weeks?|years?|dates?|days?)\b/i;
/** Section words that name a part of the story rather than text in the app. */
const HEADING_WORD = /\b(section|navigation|behaviou?r|rules?|state|indicators?|header|overview|general|details?)$/i;
/** Look and feel the run cannot read from text. */
const VISUAL_WORD =
  /\b(colou?rs?|icons?|borders?|dotted|dashed|solid|thumbnails?|images?|bold|fonts?|highlight(?:ed)?|red|green|purple|blue|yellow|orange|pink|grey|gray)\b/i;

/** Lines that start a condition or a rule ("After four cards:", "When the user taps …"). */
const LEAD_PROSE = /^(after|before|until|once|when|whenever|if|while|by default|each|every)\b/i;
/** Part of each item ("Content title"), described rather than printed. */
const ITEM_PART = /\b(title|subtitle|description|category|thumbnail)s?\b/i;
/** A heading such as "Forgot Password:" that names a control, not a rule or a section. */
const isTopic = (topic: string) =>
  looksLikeUiLabel(topic) && !HEADING_WORD.test(topic) && !STORY_PROSE.test(topic) && !TIME_SPAN.test(topic) && !LEAD_PROSE.test(topic);

const surfaceOf = (word: string | undefined): "app" | "web" | undefined =>
  !word ? undefined : /web/i.test(word) ? "web" : "app";

/** A short line that names something on screen (copy, a control, an icon), not prose or a heading. */
function screenCopyLine(plain: string) {
  if (/:\s*$/.test(plain)) return null; // "Year:", "Display Rules:" head a list
  if (LEAD_PROSE.test(plain)) return null;
  const label = plain.replace(SURFACE_NOTE, "").replace(/[:.]+$/, "").replace(/\s+/g, " ").trim();
  if (/\s[–—-]\s/.test(label)) return null; // "Home Screen – Header & Navigation"
  if (HEADING_WORD.test(label) || STORY_PROSE.test(label) || TIME_SPAN.test(label)) return null;
  return looksLikeUiLabel(label) ? label : null;
}

/**
 * Ordered steps written in the stories: see this, tap that, then land on the named screen.
 * Used only when Setup has no Screen path. An explicit path still wins.
 * Generic wording rules only (no app or screen names): taps and where they lead, "X – navigates to Y",
 * "Back button … to return to Y", "Title: …", placeholders such as <User First Name> or "in X days",
 * colour / icon rules, and how far a list may scroll ("up to 6 months").
 */
export function extractStoryActions(story: string, criteria: string): StoryAction[] {
  const actions: StoryAction[] = [];
  const seen = new Set<string>();
  let section = "";
  const push = (action: StoryAction) => {
    const text = action.kind === "visual" ? action.text.replace(/\s+/g, " ").trim() : cleanStoryTarget(action.text);
    const expect = action.expect ? cleanStoryTarget(action.expect) : undefined;
    if (text.length < 3 || text.length > (action.kind === "visual" ? 110 : 48)) return;
    if (/^(acceptance criteria|pre condition|business logics?|error & validations?|for app|for web)$/i.test(text)) return;
    const key = `${action.kind}:${text.toLowerCase()}:${(expect ?? "").toLowerCase()}:${action.surface ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    actions.push({
      kind: action.kind,
      text,
      ...(expect ? { expect } : {}),
      ...(action.surface ? { surface: action.surface } : {}),
      ...(section ? { section } : {}),
      ...(lineOn ? { on: lineOn } : {}),
      ...(action.max ? { max: action.max } : {}),
    });
  };
  const destOf = (line: string) => {
    const dest = line.match(
      /\b(?:redirected|redirects|taken|navigat(?:e|ed|es)|go(?:es)?|opens?|(?:takes?|brings?|sends?|returns?|lands?)(?:\s+(?:the\s+)?(?:user|you|them))?)\s+(?:the\s+(?:user|you)\s+)?(?:back\s+)?(?:to|on)\s+(?:the\s+)?["“]?([^"”.,]{2,48})/i,
    );
    return dest?.[1]?.split(/\s+(?:with|and)\s+|\s+in\s+(?:a|an|the)\s+/i)[0]?.trim();
  };

  let lastTap = -1;
  let tapIndent = -1;
  /** A screen a tap opened; lines indented under that tap are about it. */
  let navScreen: { name: string; indent: number } | null = null;
  let lineOn = "";
  let lastLabel = "";
  let surface: "app" | "web" | undefined;
  for (const line of `${story}\n${criteria}`.split(/\n+/)) {
    const plain = plainLineSafe(line);
    if (!plain) continue;
    const indent = line.match(/^\s*/)?.[0].length ?? 0;
    const head = plain.replace(/[:.]+$/, "");
    if (/^for app$/i.test(head)) {
      surface = "app";
      continue;
    }
    if (/^for web$/i.test(head)) {
      surface = "web";
      continue;
    }
    if (STORY_SECTION.test(head)) {
      surface = undefined;
      section = "";
      continue;
    }
    // A top-level bullet ("• Calendar View – General Behaviour") starts a new part of the story.
    if (indent === 0 && /^\s*[-*•]/.test(line)) section = head.slice(0, 60);
    if (tapIndent >= 0 && indent <= tapIndent) tapIndent = -1;
    if (navScreen && indent <= navScreen.indent) navScreen = null;
    // "On the Logs screen, …", "The Logs screen shows …": this line is about that screen.
    const named = plain.match(/\b(?:[Oo]n|[Ii]n|[Ff]rom)\s+the\s+["“]?([A-Z][\w &/-]{1,30}?)["”]?\s+(?:screen|page)\b/)?.[1]
      ?? plain.match(/^(?:the\s+)?["“]?([A-Z][\w &/-]{1,30}?)["”]?\s+(?:screen|page)\s+(?:shows?|displays?|has|contains|lists|includes)\b/i)?.[1];
    lineOn = named ? cleanStoryTarget(named) : navScreen?.name ?? "";
    if (ELSEWHERE_LINE.test(plain)) continue;
    const prefix = plain.match(SURFACE_PREFIX);
    const body = prefix ? plain.slice(prefix[0].length) : plain;
    const lineSurface = surfaceOf(prefix?.[1]) ?? surfaceOf(plain.match(SURFACE_NOTE)?.[1]) ?? surface;

    // How far a list or calendar may go: "Future months (up to 6 months)".
    const span = plain.match(/\bup to\s+(\d{1,2})\s+(month|week|year|day)s?\b/i);
    if (span) push({ kind: "range", text: span[2].toLowerCase(), max: Number(span[1]), ...(lineSurface ? { surface: lineSurface } : {}) });

    const tap = body.match(
      /\b(?:by\s+)?(?:tapping|taps?|clicking|clicks?|pressing|press(?:es)?|selecting|selects?)\s+(?:on\s+)?(?:the\s+)?["“]([^"”]{2,48})["”]/i,
    ) ?? body.match(/\b(?:tapping|taps?|clicking|clicks?|pressing|press(?:es)?|selecting|selects?)\s+(?:on\s+)?(it|this|that)\b/i)
      ?? body.match(
      /\b(?:by\s+)?(?:tapping|taps?|clicking|clicks?|pressing|press(?:es)?|selecting|selects?)\s+(?:on\s+)?(?:the\s+)?(it|this option|this|that|[A-Za-z][A-Za-z0-9 /&'-]{1,40}?)(?=\s*(?:option|button|link)?\s*[,.:]|$)/i,
    );
    const destName = destOf(body);
    if (tap) {
      const raw = tap[1].trim();
      const lead = body.split(/[:.]/)[0]?.trim() ?? "";
      const pronoun = /^(it|this|that|this option)$/i.test(raw);
      const text = pronoun ? (looksLikeUiLabel(lead) ? lead : lastLabel) : raw;
      if (text) {
        push({ kind: "tap", text, ...(destName ? { expect: destName } : {}), ...(lineSurface ? { surface: lineSurface } : {}) });
        lastTap = actions.length - 1;
        tapIndent = indent;
        if (destName) navScreen = { name: cleanStoryTarget(destName), indent };
      }
      continue;
    }
    // "Back button (Mobile only) to return to Home."
    const back = body.match(
      /^(?:the\s+)?([A-Za-z][\w ]{1,30}?)\s+(?:button|icon|link|arrow)\b[^.]*?\bto\s+(?:return|go back|navigate|go|get back)\s+(?:back\s+)?to\s+(?:the\s+)?["“]?([A-Za-z][\w ]{1,30}?)["”]?(?:\s+(?:screen|page))?\.?$/i,
    );
    if (back) {
      push({ kind: "tap", text: back[1], expect: back[2], ...(lineSurface ? { surface: lineSurface } : {}) });
      continue;
    }
    // "Logs – navigates to the Logs screen", "Home – selected by default".
    const dash = body.match(/^["“]?([^–—"”:]{2,30}?)["”]?\s+[–—-]\s+(.+)$/);
    if (dash) {
      const where = destOf(dash[2]);
      if (where) {
        push({ kind: "tap", text: dash[1], expect: where, ...(lineSurface ? { surface: lineSurface } : {}) });
        navScreen = { name: cleanStoryTarget(where), indent };
      }
      else if (/\b(selected|default|active|highlighted|visible|shown)\b/i.test(dash[2])) push({ kind: "see", text: dash[1], ...(lineSurface ? { surface: lineSurface } : {}) });
      continue;
    }
    if (destName) {
      const underTap = lastTap >= 0 && !actions[lastTap].expect && (tapIndent >= 0 || /\bredirect/i.test(plain));
      // A web-only outcome under a tap ("On Web: opens … in a modal") is not where the app lands.
      if (underTap && lineSurface !== "web" && actions[lastTap].surface !== "web") {
        actions[lastTap].expect = cleanStoryTarget(destName);
        navScreen = { name: cleanStoryTarget(destName), indent: tapIndent };
      }
      else if (!underTap) push({ kind: "reach", text: destName, ...(lineSurface ? { surface: lineSurface } : {}) });
      continue;
    }
    // "Welcome text: Hi, <User First Name>", "Colour & Icon: Red with blood drop icon".
    const kv = body.match(/^([A-Za-z][A-Za-z &/]{1,28}):\s*([^"“”].*)$/);
    if (kv) {
      if (VISUAL_WORD.test(kv[1])) {
        push({ kind: "visual", text: `${lastLabel ? `${lastLabel}: ` : ""}${kv[2].replace(/\.$/, "")}`, ...(lineSurface ? { surface: lineSurface } : {}) });
        continue;
      }
      if (/\b(text|title|label|heading|copy|caption|placeholder|greeting|name)\b/i.test(kv[1])) {
        push({ kind: "see", text: kv[2].replace(/\.$/, ""), ...(lineSurface ? { surface: lineSurface } : {}) });
        continue;
      }
    }
    for (const match of plain.matchAll(/["“]([^"”]{3,48})["”]/g)) {
      // A quoted message ("error … "X"", "toast "Y"") is checked by the validation / journey checks, not as screen copy.
      const before = plain.slice(0, match.index ?? 0);
      if (/\b(toast|message|snackbar|stating|states|says|error|alert)\s*(?:as|of|like)?\s*:?\s*$/i.test(before)) continue;
      if (!/\b(required|invalid|must be|credentials|internet|success)\b/i.test(match[1])) {
        push({ kind: "see", text: match[1], ...(lineSurface ? { surface: lineSurface } : {}) });
        lastLabel = match[1];
      }
    }
    if (/["“]/.test(plain)) continue;
    const label = head.trim();
    if (/^(preconditions?|acceptance criteria|placeholder text|ctas?|story|email|phone number|password|error & validations?|business logics?|for app|for web)$/i.test(label)) {
      continue;
    }
    // "Forgot Password:" heads the lines about that control; "By tapping on it" below means it.
    if (/:\s*$/.test(body)) {
      const topic = body.replace(SURFACE_NOTE, "").replace(/[:\s]+$/, "").trim();
      if (isTopic(topic)) {
        lastLabel = topic;
        // One generic word ("Year:", "Password:") is a topic; a longer name is a control the screen shows.
        if (topic.split(/\s+/).length > 1 || /\?$/.test(topic)) push({ kind: "see", text: topic, ...(lineSurface ? { surface: lineSurface } : {}) });
      }
      continue;
    }
    const copy = screenCopyLine(body);
    // "Content title", "Content thumbnail/image": a part of each item, not words the app prints.
    if (copy && (ITEM_PART.test(copy) || (VISUAL_WORD.test(copy) && !/\bicons?$/i.test(copy)))) {
      push({ kind: "visual", text: copy, ...(lineSurface ? { surface: lineSurface } : {}) });
      continue;
    }
    if (copy) {
      push({ kind: "see", text: copy, ...(lineSurface ? { surface: lineSurface } : {}) });
      lastLabel = copy;
      continue;
    }
    // Look and feel that needs the screenshot: "Days are shown with dotted borders."
    if (VISUAL_WORD.test(body) && !/:\s*$/.test(body)) push({ kind: "visual", text: body.replace(/\.$/, ""), ...(lineSurface ? { surface: lineSurface } : {}) });
  }
  return actions.slice(0, 60);
}

/** Drop section headings, journey-owned taps, and error sentences so a run follows real extra controls. */
export function actionableStorySteps(actions: StoryAction[]) {
  return actions.filter((action) => {
    if (/^(preconditions?|acceptance criteria|placeholder text|ctas?|story|email|phone number|error & validations?|business logics?|for app|for web)$/i.test(action.text)) return false;
    if (action.kind === "see" && /\b(required|valid email|valid phone|invalid credentials|logged out successfully|internet connection|app name|logo)\b/i.test(action.text)) return false;
    if (action.kind === "see" && /^(login|log in|sign in|logout|log out|sign out|cancel|continue)$/i.test(action.text)) return false;
    if (STORY_PLACEHOLDER.test(action.text) || STORY_SECTION.test(action.text) || TICKET_KEY.test(action.text)) return false;
    if (action.kind === "tap" && /^(log ?in|sign ?in|log ?out|sign ?out|cancel|continue|forgot password|reset password)$/i.test(action.text)) return false;
    if (action.kind === "reach" && /^(login|log in|sign in|home|forgot password|login screen)$/i.test(action.text)) return false;
    return true;
  });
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

export type BundledStory = {
  name?: string;
  storyKey?: string;
  story: string;
  acceptanceCriteria: string;
};

/** Stories uploaded together. The module story stays first so a later edit still counts. */
export function parseStoryBundle(raw: string): BundledStory[] {
  if (!raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const row = item as Record<string, unknown>;
      const story = String(row.story ?? "");
      const acceptanceCriteria = String(row.acceptanceCriteria ?? "");
      if (!story.trim() && !acceptanceCriteria.trim()) return [];
      return [{
        name: String(row.name ?? ""),
        storyKey: String(row.storyKey ?? ""),
        story,
        acceptanceCriteria,
      }];
    });
  } catch {
    return [];
  }
}

export function serializeStoryBundle(stories: BundledStory[]) {
  return JSON.stringify(
    stories.map((story) => ({
      name: story.name ?? "",
      storyKey: story.storyKey ?? "",
      story: story.story,
      acceptanceCriteria: story.acceptanceCriteria,
    })),
  );
}

/** Current module story plus any other stories uploaded with it. */
export function combineStoryCorpus(mod: { story: string; acceptanceCriteria: string; storyBundle?: string; storyKey?: string | null; name?: string }) {
  const bundle = parseStoryBundle(mod.storyBundle ?? "");
  const parts: BundledStory[] = [];
  const seen = new Set<string>();
  const add = (part: BundledStory) => {
    const key = `${part.storyKey ?? ""}\n${part.story}\n${part.acceptanceCriteria}`.trim().toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    parts.push(part);
  };
  add({ story: mod.story, acceptanceCriteria: mod.acceptanceCriteria, storyKey: mod.storyKey ?? "", name: mod.name ?? "" });
  for (const part of bundle) {
    const key = `${part.story}\n${part.acceptanceCriteria}`.trim().toLowerCase();
    const existing = parts.find((row) => `${row.story}\n${row.acceptanceCriteria}`.trim().toLowerCase() === key);
    if (existing) {
      if (!existing.name && part.name) existing.name = part.name;
      if (!existing.storyKey && part.storyKey) existing.storyKey = part.storyKey;
      continue;
    }
    add(part);
  }
  return {
    story: parts.map((part) => part.story.trim()).filter(Boolean).join("\n\n"),
    acceptanceCriteria: parts.map((part) => part.acceptanceCriteria.trim()).filter(Boolean).join("\n\n"),
    titles: parts.map((part) => part.storyKey || part.name || "").filter(Boolean),
  };
}

export type InferredJourney = "login" | "logout" | "login-logout" | "forgot-password";

/**
 * Minimum journeys implied by story headings and wording.
 * Used only when Setup has no Screen path. An explicit path still wins.
 */
export type SubjectKind = "login" | "logout" | "login-logout" | "forgot-password" | "screen";

/** What a story title is about: an auth flow, or a screen / feature ("Home", "My Profile"). */
export function subjectKind(subject: string): SubjectKind {
  const login = /\b(log ?in|sign ?in)\b/i.test(subject);
  const logout = /\b(log ?out|sign ?out)\b/i.test(subject);
  if (login && logout) return "login-logout";
  if (/\b(forgot|reset)\s+password\b/i.test(subject)) return "forgot-password";
  if (logout) return "logout";
  if (login) return "login";
  return "screen";
}

const isTitleLine = (line: string) =>
  line.length >= 2 && line.length <= 48 && line.split(/\s+/).length <= 6 && !/[.!?:]$/.test(line) && !/^(as an?|given|when|then|i)\b/i.test(line);

/**
 * The main subject of each story: its title line (the heading above "As a …"), else what "I want …" names.
 * A run tests the subject end to end; other screens a story mentions are only opened to check navigation.
 */
export function storySubjects(story: string): string[] {
  const lines = story.split(/\n/).map((line) => plainLineSafe(line).replace(/^#+\s*/, ""));
  const out: string[] = [];
  const add = (subject: string) => {
    const clean = subject.replace(/\s+(screen|page)$/i, "").trim();
    if (clean && !out.some((item) => item.toLowerCase() === clean.toLowerCase())) out.push(clean);
  };
  const fromWant = (line: string) => {
    const want = line.match(/\bI\s+want\b(.*)$/i)?.[1] ?? "";
    if (/\b(log ?out|sign ?out)\b/i.test(want)) return "Logout";
    if (/\b(log ?in|sign ?in)\b/i.test(want)) return "Login";
    return want.match(/\bthe\s+([A-Z][\w &/-]{1,30}?)\s+(?:screen|page|section|tab)\b/)?.[1] ?? "";
  };
  for (let i = 0; i < lines.length; i++) {
    if (!/^as an?\b/i.test(lines[i])) continue;
    let title = "";
    for (let j = i - 1; j >= 0 && j >= i - 5; j--) {
      const line = lines[j];
      if (!line || STORY_SECTION.test(line.replace(/[:.]+$/, "")) || TICKET_KEY.test(line)) continue;
      if (isTitleLine(line)) title = line;
      break;
    }
    add(title || fromWant(lines[i]));
  }
  if (!out.length) {
    const first = lines.find((line) => line && !STORY_SECTION.test(line.replace(/[:.]+$/, "")) && !TICKET_KEY.test(line));
    if (first && isTitleLine(first)) add(first);
  }
  return out;
}

/**
 * Which auth journeys a story asks for: its subject ("Logout" story → logout), plus a login or logout the
 * acceptance criteria actually perform (a tap on Log in / Log out). Naming a screen ("redirected to the Login
 * screen") is not a journey. Stories with no title and no steps fall back to the words they use.
 */
export function inferStoryJourneys(story: string, criteria: string): InferredJourney[] {
  const text = `${story}\n${criteria}`;
  const kinds = storySubjects(story).map(subjectKind);
  const tapActions = extractStoryActions(story, criteria).filter((action) => action.kind === "tap" && action.surface !== "web");
  const taps = tapActions.map((action) => action.text);
  // Outside a Login story, a login journey runs only when the story says where a login leads
  // ("tap Login with valid details → Home"). "Tap Login with no data → error" is a validation check, not a journey.
  let login =
    kinds.includes("login") ||
    kinds.includes("login-logout") ||
    tapActions.some((action) => /^(log ?in|sign ?in)$/i.test(action.text) && (!kinds.length || !!action.expect));
  let logout = kinds.includes("logout") || kinds.includes("login-logout") || taps.some((tap) => /^(log ?out|sign ?out)$/i.test(tap));
  let forgot = kinds.includes("forgot-password") || taps.some((tap) => /^(forgot|reset) password\??$/i.test(tap));
  if (!kinds.length && !taps.length) {
    login = /\b(log\s*in|sign\s*in|login)\b/i.test(text);
    logout = /\b(log\s*out|sign\s*out|logout)\b/i.test(text);
    forgot = /\b(forgot[- ]password|reset(?:\s+your)?\s+password)\b/i.test(text);
  }
  const journeys: InferredJourney[] = [];
  // Forgot password stays on the login wall, so run it before a journey that signs in.
  if (forgot) journeys.push("forgot-password");
  if (login && logout) journeys.push("login-logout");
  else if (logout) journeys.push("logout");
  else if (login) journeys.push("login");
  return journeys;
}

const MESSAGE_LINE = /\b(error|toast|message|says|stating|shown|required|invalid|success|validation)\b/i;
const MESSAGE_WORDS = /\b(required|invalid|please|must|success|credential|error|valid|internet|complete|incorrect|between)\b/i;

function looksLikeMessage(phrase: string) {
  const words = phrase.split(/\s+/).filter(Boolean);
  return words.length >= 3 || MESSAGE_WORDS.test(phrase);
}

/** Quoted user-facing messages the story says the app should show. Button names are not messages. */
export function storyMessageClaims(story: string, criteria: string): string[] {
  const claims: string[] = [];
  for (const line of `${story}\n${criteria}`.split(/\n+/)) {
    if (!MESSAGE_LINE.test(line)) continue;
    for (const match of line.matchAll(/["“]([^"”]{4,120})["”]/g)) {
      const phrase = match[1].replace(/\s+/g, " ").trim();
      const before = line.slice(0, match.index ?? 0);
      const named = /\b(toast|message|snackbar|stating|states|says|error|alert|text)\s*(?:as|of|like)?\s*:?\s*$/i.test(before);
      if (phrase && (named || looksLikeMessage(phrase))) claims.push(phrase);
    }
  }
  return [...new Set(claims.map((claim) => claim.toLowerCase()))].map(
    (lower) => claims.find((claim) => claim.toLowerCase() === lower) ?? lower,
  );
}

export type StoryCheck =
  | "login-ui"
  | "login-button"
  | "blur-required"
  | "password-length"
  | "invalid-phone"
  | "password-toggle"
  | "create-account"
  | "logout-dialog";

/** What the story says the login / logout journeys should end on. Every field comes from the story text. */
export type JourneyExpect = {
  /** Screen named after tapping Log in (e.g. "Home"). */
  afterLogin?: string;
  /** Screen named after tapping Forgot password. */
  afterForgot?: string;
  /** Screen named after confirming Log out (e.g. "Login"). */
  afterLogout?: string;
  /** Lines the story lists for the confirm pop-up (title, question). */
  dialogText: string[];
  /** Toast / message the story says follows logout. */
  logoutMessage?: string;
};

export type StoryPlan = {
  expect: JourneyExpect;
  /** Story titles: what the run tests end to end. */
  subjects: string[];
  /** Subjects that are screens or features (not login / logout flows). */
  subjectScreens: string[];
  /** Short labels the web page should show (lines under "For App" left out). */
  webUiLabels: string[];
  journeys: InferredJourney[];
  checks: StoryCheck[];
  uiLabels: string[];
  messages: string[];
  passwordMin: number | null;
  passwordMax: number | null;
  unexercised: string[];
  qualityNotes: string[];
};

const plainLine = (line: string) =>
  line
    .replace(/^\s*[-*•#\d.)]+\s*/, "")
    .replace(/[*_`]/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** Short on-screen copy, not a full instruction sentence. */
function looksLikeUiLabel(label: string) {
  const words = label.split(/\s+/).filter(Boolean);
  if (/["“”]/.test(label) || label.length < 3 || label.length > 40 || words.length > 6) return false;
  if (/^(on the|as an?|i want)\b/i.test(label)) return false;
  if (/\b(screen|page)\b/i.test(label) && words.length > 2) return false;
  if (/\b(log ?in|sign ?in).*\b(log ?out|sign ?out)\b/i.test(label)) return false;
  if (/[.?!]$/.test(label) && words.length > 4) return false;
  return !/\b(user|users|want|will|shall|must|should|tapping|click|clicked|enter|redirects?|view|shown|error|required|invalid|acceptance|criteria|condition|business|behaviour|behavior|validations?|logics?)\b/i.test(label);
}

const LOGIN_WORD = /^(log ?in|sign ?in)$/i;
const LOGOUT_WORD = /^(log ?out|sign ?out)$/i;

/**
 * Story-named outcomes for the journeys: where Log in leads, the pop-up copy, and the logout message.
 * Generic wording rules only ("redirected to", "pop-up with the following", "toast message"), no app names.
 */
export function journeyExpectations(story: string, criteria: string): JourneyExpect {
  const text = `${story}\n${criteria}`;
  const actions = extractStoryActions(story, criteria);
  const afterLogin = actions.find((a) => a.kind === "tap" && LOGIN_WORD.test(a.text) && a.expect && a.surface !== "web")?.expect;
  const afterForgot = actions.find((a) => a.kind === "tap" && /^(forgot|reset) password$/i.test(a.text) && a.expect && a.surface !== "web")?.expect;
  const afterLogout = actions.find((a) => a.kind === "tap" && LOGOUT_WORD.test(a.text) && a.expect && a.surface !== "web")?.expect;

  const dialogText: string[] = [];
  const lines = text.split(/\n+/);
  for (let i = 0; i < lines.length; i++) {
    if (!/\b(pop-?up|dialog|modal|alert|bottom sheet)\b/i.test(lines[i]) || !/\b(log ?out|sign ?out)\b/i.test(lines.slice(Math.max(0, i - 3), i + 4).join(" "))) continue;
    for (const raw of lines.slice(i + 1, i + 10)) {
      const line = plainLine(raw).replace(/:$/, "").trim();
      if (!line) continue;
      if (/^(ctas?|buttons?|actions?|error|business|preconditions?|acceptance criteria)\b/i.test(line)) break;
      if (/^(placeholder text|title|text|details?)$/i.test(line)) continue;
      if (line.length > 80 || /\b(by tapping|by clicking|user will|redirect)\b/i.test(line)) continue;
      if (!dialogText.some((d) => d.toLowerCase() === line.toLowerCase())) dialogText.push(line);
    }
    break;
  }

  let logoutMessage: string | undefined;
  for (const line of lines) {
    if (!/\b(toast|message|snackbar)\b/i.test(line) || !/\b(log(?:ged)? ?out|sign(?:ed)? ?out)\b/i.test(line)) continue;
    const quoted = [...line.matchAll(/["“]([^"”]{4,80})["”]/g)].map((m) => m[1].trim()).filter((q) => !LOGOUT_WORD.test(q));
    if (quoted.length) {
      logoutMessage = quoted[quoted.length - 1];
      break;
    }
  }
  return { afterLogin, afterForgot, afterLogout, dialogText: dialogText.slice(0, 6), logoutMessage };
}

/** Story section headings (any story template), not on-screen text. */
export const STORY_SECTION =
  /^(story|user story|description|summary|pre ?conditions?|acceptance criteria|business logics?|business rules?|error & validations?|errors? and validations?|validations?|placeholder text|ctas?|buttons?|notes?|test data|out of scope|assumptions?)$/i;
/** A stand-in for a link in story text ("Website URL", "[Web URL]"), not copy the app shows. */
export const STORY_PLACEHOLDER = /^\[?(website|web|landing page|site|app|store|play store|app store)\s*(url|link)\]?$/i;
/** A tracker key such as ABC-123 on its own line. */
const TICKET_KEY = /^[A-Z][A-Z0-9]+-\d+$/;
/** Actions that the login / logout journeys exercise themselves. */
const AUTH_ACTION = /^(log ?in|sign ?in|log ?out|sign ?out|cancel|ok|yes|no|submit|continue)$/i;

/**
 * Labels a login-type screen check should look for: the plan's labels minus the pop-up copy and the screens the
 * story only names as destinations. Shared by the mobile and web runs.
 */
export function screenLabelsToCheck(plan: StoryPlan, surface: "app" | "web") {
  const dialog = new Set(plan.expect.dialogText.map((line) => line.toLowerCase()));
  return (surface === "web" ? plan.webUiLabels : plan.uiLabels).filter((label) => !dialog.has(label.toLowerCase())).slice(0, 12);
}

/**
 * Whether a story label is on screen: exact (see storyLabelVisible), else every meaningful word of it is there.
 * "Create an account" matches "Create a … Account"; field labels like "Email/Phone Number" match either part.
 */
export function storyLabelRoughlyVisible(haystack: string, label: string) {
  if (storyLabelVisible(haystack, label)) return true;
  if (storySlotPattern(label)) return false;
  const words = label.toLowerCase().replace(/[^a-z0-9]+/g, " ").split(" ").filter((w) => w.length > 2 && !/^(the|and|for|you|your|with)$/.test(w));
  const text = ` ${haystack.toLowerCase().replace(/[^a-z0-9]+/g, " ")} `;
  return words.length > 0 && words.every((w) => text.includes(` ${w} `) || text.includes(` ${w}s `));
}

/** What an empty Screen path should still test, from story headings and any detail that is present. */
export function buildStoryPlan(story: string, criteria: string): StoryPlan {
  const text = `${story}\n${criteria}`;
  const journeys = inferStoryJourneys(story, criteria);
  const messages = storyMessageClaims(story, criteria);
  const checks: StoryCheck[] = [];
  const add = (check: StoryCheck) => {
    if (!checks.includes(check)) checks.push(check);
  };
  const subjectKinds = storySubjects(story).map(subjectKind);
  // Login is the subject: its screen gets every check. Login named by another story (e.g. "after logout,
  // tap Login with no data …"): only the checks that story spells out run.
  const loginSubject = !subjectKinds.length || subjectKinds.includes("login") || subjectKinds.includes("login-logout");
  const loginTaps = extractStoryActions(story, criteria).some((action) => action.kind === "tap" && /^(log ?in|sign ?in)$/i.test(action.text));
  const login = journeys.includes("login") || journeys.includes("login-logout") || loginTaps;
  const logout = journeys.includes("logout") || journeys.includes("login-logout");
  if (login && loginSubject) {
    add("login-ui");
    add("password-toggle");
  }
  if (login && !loginSubject && /\b(eye icon|show(?:s|n)? (?:the )?password|hide (?:the )?password|mask(?:ed)?)\b/i.test(text)) add("password-toggle");
  if (login && /\b(enabled once|both (?:the )?fields|correctly fill)/i.test(text)) add("login-button");
  if (login && /\b(clicked outside|click(?:ed)? outside|no data entered|is required)\b/i.test(text)) add("blur-required");
  if (login && /\b(phone number|valid phone)\b/i.test(text)) add("invalid-phone");
  const range = text.match(/between\s+(\d+)\s*(?:to|and|-)\s*(\d+)\s*characters/i) || text.match(/(\d+)\s*(?:to|-)\s*(\d+)\s*characters/i);
  const lessThan = text.match(/less than\s+(\d+)\s*characters/i);
  const passwordMin = range ? Number(range[1]) : lessThan ? Number(lessThan[1]) : null;
  const passwordMax = range ? Number(range[2]) : null;
  if (login && (passwordMin || /\bpassword\b[\s\S]{0,80}\bcharacters\b/i.test(text))) add("password-length");
  if (login && /\b(create (?:an |a )?account|register|sign ?up|didn.?t have an account)\b/i.test(text)) add("create-account");
  if (logout) add("logout-dialog");

  // Labels: short bullet lines and quoted copy. Generic rules only:
  //  - section headings, placeholders ("Website URL"), and non-text parts (logo, icon) are not labels;
  //  - Preconditions describe how the user got here, not this screen;
  //  - a screen named only as a redirect target ("redirected to the Home screen") is another screen;
  //  - lines under "For Web" / "For App" belong to that surface only.
  const actionsHere = extractStoryActions(story, criteria);
  const bulletLabels = new Set(
    text.split(/\n+/).map((line) => plainLine(line).replace(/[:.]+$/, "").trim().toLowerCase()).filter(Boolean),
  );
  const elsewhere = new Set(
    actionsHere
      .flatMap((a) => [a.kind === "reach" ? a.text : "", a.expect ?? ""])
      .filter((name) => name && !bulletLabels.has(name.toLowerCase()))
      .map((name) => name.toLowerCase()),
  );
  const labels: { label: string; surface?: "app" | "web" }[] = [];
  const pushLabel = (raw: string, surface?: "app" | "web") => {
    const label = plainLine(raw).replace(/[:.]+$/, "").trim();
    if (label.length < 3 || label.length > 48) return;
    if (/\b(required|invalid|must be|credentials|internet)\b/i.test(label)) return;
    if (STORY_SECTION.test(label) || STORY_PLACEHOLDER.test(label) || AUTH_ACTION.test(label)) return;
    if (TICKET_KEY.test(label)) return;
    if (/\b(logo|icon|image|illustration|banner|avatar)\b/i.test(label)) return;
    if (elsewhere.has(label.toLowerCase())) return;
    if (!labels.some((item) => item.label.toLowerCase() === label.toLowerCase())) labels.push({ label, surface });
  };
  let section = "";
  let surface: "app" | "web" | undefined;
  for (const line of text.split(/\n+/)) {
    const head = plainLine(line).replace(/[:.]+$/, "").trim();
    if (/^for app$/i.test(head)) { surface = "app"; continue; }
    if (/^for web$/i.test(head)) { surface = "web"; continue; }
    if (STORY_SECTION.test(head)) {
      section = head.toLowerCase();
      surface = undefined;
      continue;
    }
    // Preconditions say how the user got here; validation / business sections name fields and rules, not copy.
    if (/^(pre ?conditions?|error|errors? and|validations?|business|notes?|test data|out of scope|assumptions?)/.test(section)) continue;
    if (/\b(redirect|opens the)\b/i.test(line)) continue;
    for (const match of line.matchAll(/["“]([^"”]{3,48})["”]/g)) pushLabel(match[1], surface);
    if (/["“]/.test(line) || ELSEWHERE_LINE.test(line)) continue;
    const plainHere = plainLine(line);
    const topic = /:\s*$/.test(plainHere) ? plainHere.replace(SURFACE_NOTE, "").replace(/[:\s]+$/, "").trim() : "";
    const copy =
      screenCopyLine(plainHere) ??
      (topic.split(/\s+/).length > 1 && isTopic(topic) ? topic : null);
    if (/\bto\s+(?:return|go back|get back|navigate)\b|\s[–—-]\s/i.test(plainHere)) continue;
    if (copy && !VISUAL_WORD.test(copy) && !ITEM_PART.test(copy)) pushLabel(copy, surface);
  }
  const notMessage = (label: string) => !messages.some((message) => message.toLowerCase() === label.toLowerCase());
  const uiLabels = labels.filter((item) => item.surface !== "web").map((item) => item.label).filter(notMessage);
  const webUiLabels = labels.filter((item) => item.surface !== "app").map((item) => item.label).filter(notMessage);

  const unexercised: string[] = [];
  if (/\b(no internet|offline|internet connection)\b/i.test(text)) {
    unexercised.push("No-internet login error needs the device offline, so this run does not switch the network off.");
  }
  if (/\bback button\b/i.test(text) && /\b(privacy|consent|first[- ]time|exits? the app)\b/i.test(text)) {
    unexercised.push("Back-button behaviour from the first-time consent screen named in the story needs that starting state.");
  }
  if (/\b(complete your account setup|finish setup|before logging in)\b/i.test(text)) {
    unexercised.push("Incomplete web account setup needs a special account, so the normal test login does not cover it.");
  }

  const subjects = storySubjects(story);
  return {
    expect: journeyExpectations(story, criteria),
    subjects,
    subjectScreens: subjects.filter((subject) => subjectKind(subject) === "screen"),
    journeys,
    checks,
    uiLabels: uiLabels.slice(0, 16),
    webUiLabels: webUiLabels.slice(0, 16),
    messages,
    passwordMin,
    passwordMax,
    unexercised,
    qualityNotes: storyQualityNotes(story, criteria),
  };
}

/** Story copy can be split across nodes, and apps often say Log in where the story says Sign in. */
/** "<User First Name>", "{name}" and a lone X or N ("in X days") stand for a value the app fills in. */
const STORY_SLOT = /(<[^<>]{1,40}>|\{[^{}]{1,40}\})|(?<![\p{L}\p{N}])([XN])(?![\p{L}\p{N}])/u;

/** A pattern for a story line with slots, or null when the line is plain copy. */
export function storySlotPattern(label: string): RegExp | null {
  if (!STORY_SLOT.test(label)) return null;
  const pieces = label.split(new RegExp(STORY_SLOT.source, "gu")).filter((piece) => piece !== undefined && piece !== "");
  const words = (piece: string) =>
    piece
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean)
      .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("[^\\p{L}\\p{N}]+");
  const source = pieces
    .map((piece) => (/^(<.*>|\{.*\})$/.test(piece) ? "[\\p{L}\\p{N}][\\p{L}\\p{N}.'-]*" : /^[XN]$/.test(piece) ? "\\d+" : words(piece)))
    .filter(Boolean)
    .join("[^\\p{L}\\p{N}]+");
  return source ? new RegExp(`(?<![\\p{L}\\p{N}])${source}`, "iu") : null;
}

export function storyLabelVisible(haystack: string, label: string) {
  const slots = storySlotPattern(label);
  if (slots) return slots.test(haystack);
  const norm = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const text = norm(haystack);
  const want = norm(label);
  if (!want) return false;
  if (text.includes(want)) return true;
  const asLogin = want.replace(/\bsign in\b/g, "log in");
  const asSignIn = want.replace(/\blog in\b/g, "sign in");
  if (asLogin !== want && text.includes(asLogin)) return true;
  if (asSignIn !== want && text.includes(asSignIn)) return true;
  if (/\bemail\b/.test(want) && /\bphone\b/.test(want) && (/\bemail\b/.test(text) || /\bphone\b/.test(text))) return true;
  return false;
}

/** Whether a story message was seen, contradicted by a check that ran, or never reached. */
export function storyClaimOutcome(claim: string, observed: string, ranChecks: string): "seen" | "missing" | "not-run" {
  if (observed.toLowerCase().includes(claim.toLowerCase())) return "seen";
  const ran = ranChecks.toLowerCase();
  const claimText = claim.toLowerCase();
  if (/\b(internet|offline)\b/.test(claimText) || /\b(account setup|finish setup)\b/.test(claimText)) return "not-run";
  if (/\brequired\b/.test(claimText) && /\b(empty|blur|required|validation)\b/.test(ran)) return "missing";
  if (/\bvalid email\b/.test(claimText) && /\b(invalid email|email format|bad-email)\b/.test(ran)) return "missing";
  if (/\bvalid phone\b/.test(claimText) && /\bphone\b/.test(ran)) return "missing";
  if (/\b(character|between)\b/.test(claimText) && /\b(password length|short password)\b/.test(ran)) return "missing";
  if (/\b(invalid credentials|incorrect)\b/.test(claimText) && /\b(wrong password|invalid credential)\b/.test(ran)) return "missing";
  if (/\blogged out\b/.test(claimText) && /\b(logout|logged out)\b/.test(ran)) return "missing";
  return "not-run";
}

/** Story lines that look cut off, mistyped, or unlike a normal precondition. */
export function storyQualityNotes(story: string, criteria: string): string[] {
  const notes: string[] = [];
  const text = `${story}\n${criteria}`;
  for (const line of text.split(/\n+/)) {
    const raw = plainLine(line);
    if (raw.length < 12) continue;
    if (/^[a-z]\s+the\b/.test(raw)) notes.push(`Incomplete line: "${raw.slice(0, 140)}"`);
    else if (/\b(less|more|fewer|greater|longer|shorter)\b[^.]*\bthan\b[^.]*\bthan (a|an|the|user|it|this)\b/i.test(raw)) notes.push(`Story says "than" where the sentence needs "then": "${raw.slice(0, 120)}"`);
  }
  if (story.trim() && !criteria.trim() && !/\b(acceptance criteria|error|toast|redirect)/i.test(story)) {
    notes.push("The story has little acceptance detail, so the run used the headings for a minimum end-to-end check.");
  }
  return [...new Set(notes)].slice(0, 8);
}
