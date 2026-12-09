/**
 * How the agents find the screens a module is about.
 *
 * 1. Story keywords (always): words from the story and acceptance criteria. Explorers try matching
 *    buttons and links first, and the first screen that shows them is treated as the target screen.
 * 2. Optional path (Inputs > Advanced): steps written by QA, one per line, for screens the keywords
 *    cannot find. Same syntax for web and mobile:
 *      login                         log in with the test account from Test data
 *      open /cart                    web: URL or path; mobile: deep link (myapp://cart)
 *      tap "Shop"                    or: click "Shop"
 *      tap? "English"                optional: tapped when it is on screen, skipped when not (one path for
 *                                    builds that differ, e.g. a language or onboarding screen only on iOS)
 *      type "shirt" into "Search"
 *      back
 *      wait 2
 *    Steps may also be on one line, separated by → or ->.
 */

export type PathStep =
  | { kind: "login" }
  | { kind: "open"; target: string }
  | { kind: "tap"; text: string; optional?: boolean }
  | { kind: "type"; value: string; field: string }
  | { kind: "back" }
  | { kind: "wait"; seconds: number };

const unquote = (s: string) => s.trim().replace(/^["'“”‘’](.*)["'“”‘’]$/, "$1").trim();

export function parsePath(text: string): { steps: PathStep[]; errors: string[] } {
  const steps: PathStep[] = [];
  const errors: string[] = [];
  const lines = text
    .split(/\n|→|->/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  for (const line of lines) {
    let m: RegExpMatchArray | null;
    if (/^(log ?in|sign ?in)$/i.test(line)) steps.push({ kind: "login" });
    else if ((m = line.match(/^(?:open|go to|goto|visit)\s+(.+)$/i))) steps.push({ kind: "open", target: unquote(m[1]) });
    else if ((m = line.match(/^type\s+(.+?)\s+(?:into|in)\s+(.+)$/i))) steps.push({ kind: "type", value: unquote(m[1]), field: unquote(m[2]) });
    else if ((m = line.match(/^(?:tap|click|press|select|choose)(\?)?\s+(?:on\s+)?(.+?)(\s+if (?:shown|there|present|visible))?$/i)))
      steps.push({ kind: "tap", text: unquote(m[2]), ...(m[1] || m[3] ? { optional: true } : {}) });
    else if (/^(back|go back)$/i.test(line)) steps.push({ kind: "back" });
    else if ((m = line.match(/^wait\s+(\d+(?:\.\d+)?)\s*s?/i))) steps.push({ kind: "wait", seconds: Math.min(30, Number(m[1])) });
    else errors.push(`Could not read: "${line}". Use login, open …, tap "…", tap? "…", type "…" into "…", back or wait N.`);
  }
  return { steps, errors };
}

export const describeStep = (s: PathStep) =>
  s.kind === "login"
    ? "Log in with the test account"
    : s.kind === "open"
      ? `Open ${s.target}`
      : s.kind === "tap"
        ? `Tap "${s.text}"${s.optional ? " if shown" : ""}`
        : s.kind === "type"
          ? `Type "${/pass|pin|otp/i.test(s.field) ? "•••••" : s.value}" into "${s.field}"`
          : s.kind === "back"
            ? "Go back"
            : `Wait ${s.seconds} s`;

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
