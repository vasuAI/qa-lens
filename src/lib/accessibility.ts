import sharp from "sharp";
import type { Severity } from "@prisma/client";
import type { UiNode } from "./android";

/**
 * Accessibility checks on one captured screen: the UI tree plus its screenshot.
 * Rules follow WCAG 2.2 / platform guidelines and only use what any app exposes, so they work on every build.
 * Each rule reports at most a few elements per screen, so one bad component does not flood the report.
 */

export type A11yLevel = "Critical" | "Serious" | "Moderate" | "Minor" | "Best practice";
export type A11yFinding = {
  rule: string;
  level: A11yLevel;
  element: string;
  bounds: [number, number, number, number];
  description: string;
  fix: string;
  wcag: string;
};
export type A11yElement = {
  /** Kind of control as a reader would call it: Text field, Button, Icon button, Switch… */
  type: string;
  element: string;
  /** What a screen reader announces as its name ("" = nothing). */
  spoken: string;
  testId: string;
  bounds: [number, number, number, number];
  /** Accessibility problems on this element (test ID is reported separately). */
  problems: string[];
};
export type A11yScreen = { title: string; file: string; annotated: string; findings: A11yFinding[]; elements: A11yElement[] };

export const LEVEL_ORDER: A11yLevel[] = ["Critical", "Serious", "Moderate", "Minor", "Best practice"];
export const LEVEL_SEVERITY: Record<A11yLevel, Severity> = {
  Critical: "CRITICAL",
  Serious: "MAJOR",
  Moderate: "MINOR",
  Minor: "TRIVIAL",
  "Best practice": "TRIVIAL",
};
const LEVEL_COLOR: Record<A11yLevel, string> = {
  Critical: "#c62828",
  Serious: "#ef6c00",
  Moderate: "#f9a825",
  Minor: "#1565c0",
  "Best practice": "#6a1b9a",
};

const PER_RULE = 6;
const TEST_ID_LIMIT = 10;
const area = (b: number[]) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
const inside = (a: number[], b: number[]) => a[0] >= b[0] && a[1] >= b[1] && a[2] <= b[2] && a[3] <= b[3];
const overlap = (a: number[], b: number[]) => area([Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])]);
const shortId = (n: UiNode) => n.id.split("/").pop() || "";
export const elementName = (n: UiNode) =>
  (n.text || n.desc || n.hint || "").replace(/\s+/g, " ").trim().slice(0, 50) ||
  shortId(n) ||
  `${n.cls.split(".").pop() || "element"} at (${Math.round((n.bounds[0] + n.bounds[2]) / 2)}, ${Math.round((n.bounds[1] + n.bounds[3]) / 2)})`;

/** Text a screen reader would announce for this element: its own, or merged from the elements inside it. */
function spokenName(n: UiNode, all: UiNode[]) {
  const own = (n.desc || n.text || n.hint || "").trim();
  if (own) return own;
  return all
    .filter((c) => c !== n && inside(c.bounds, n.bounds) && (c.text || c.desc).trim())
    .map((c) => (c.desc || c.text).trim())
    .join(" ")
    .trim();
}

/** sRGB relative luminance and WCAG contrast ratio. */
const lum = ([r, g, b]: number[]) => {
  const f = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};
export const contrast = (a: number[], b: number[]) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};

/** Background = most common colour in the box; text = the most different colour that still covers a real share of it. */
function textColours(raw: Buffer, width: number, box: number[]) {
  const buckets = new Map<number, { n: number; r: number; g: number; b: number }>();
  let total = 0;
  for (let y = box[1]; y < box[3]; y++) {
    for (let x = box[0]; x < box[2]; x++) {
      const i = (y * width + x) * 4;
      const [r, g, b] = [raw[i], raw[i + 1], raw[i + 2]];
      const k = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      const e = buckets.get(k) ?? { n: 0, r: 0, g: 0, b: 0 };
      e.n++;
      e.r += r;
      e.g += g;
      e.b += b;
      buckets.set(k, e);
      total++;
    }
  }
  if (total < 50) return null;
  const list = [...buckets.values()].map((e) => ({ n: e.n, c: [e.r / e.n, e.g / e.n, e.b / e.n] })).sort((a, b) => b.n - a.n);
  const bg = list[0];
  // A flat box (no visible text) or a photo (no dominant background) cannot be measured reliably.
  if (bg.n / total < 0.35) return null;
  const fgs = list.slice(1).filter((e) => e.n / total >= 0.03);
  if (!fgs.length) return null;
  const fg = fgs.reduce((best, e) => (contrast(e.c, bg.c) > contrast(best.c, bg.c) ? e : best));
  return { bg: bg.c, fg: fg.c, ratio: contrast(fg.c, bg.c) };
}

const hex = (c: number[]) => `#${c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
const ALL_CAPS = /^[^a-z]*[A-Z]{4,}[^a-z]*$/;
const DECORATIVE =
  /Layout$|ViewGroup$|^android\.view\.View$|ScrollView$|RecyclerView$|ViewPager|ListView$|WebView$|^XCUIElementType(Other|ScrollView|Table|CollectionView|WebView|Cell|NavigationBar|TabBar)$/;

/**
 * @param pxPerDp screenshot pixels per dp (Android density / 160) or per point (iOS scale).
 * @param minTarget minimum touch target in dp / pt: 48 on Android, 44 on iOS.
 */
export async function auditScreen(nodes: UiNode[], png: Buffer, pxPerDp: number, minTarget = 48): Promise<A11yFinding[]> {
  const out: A11yFinding[] = [];
  const add = (f: A11yFinding) => {
    if (out.filter((x) => x.rule === f.rule).length < PER_RULE) out.push(f);
  };
  const img = sharp(png).removeAlpha().ensureAlpha();
  const { data: raw, info } = await img.raw().toBuffer({ resolveWithObject: true });
  const onScreen = (n: UiNode) =>
    area(n.bounds) > 0 && n.bounds[0] < info.width && n.bounds[1] < info.height && n.bounds[2] > 0 && n.bounds[3] > 0;
  const visible = nodes.filter(onScreen);
  const clickable = visible.filter((n) => n.clickable && n.enabled && !n.editable);
  const named = new Map(clickable.map((n) => [n, spokenName(n, visible)]));

  // 1. Accessible name: a control a screen reader announces only as "button" or "unlabelled".
  for (const n of clickable) {
    if (named.get(n)) continue;
    // A container that only wraps a labelled control is fine: the inner control is what gets focus.
    if (clickable.some((o) => o !== n && named.get(o) && (inside(n.bounds, o.bounds) || inside(o.bounds, n.bounds)))) continue;
    if (area(n.bounds) > info.width * info.height * 0.5) continue; // full-screen tap catchers / scrims
    add({
      rule: "Accessible name",
      level: "Critical",
      element: elementName(n),
      bounds: n.bounds,
      description: "This interactive element has no text or content description, so a screen reader announces it without a name.",
      fix: "Set contentDescription (Android) / accessibilityLabel (iOS / React Native) to what the control does.",
      wcag: "4.1.2 Name, Role, Value",
    });
  }

  // 2. Inputs: the field itself must carry its name (contentDescription / accessibilityLabel).
  // A placeholder (Android hint) is not a label: it is an example, it disappears once text is typed,
  // and a visible label above the field is not read with the field unless it is linked to it.
  for (const n of visible.filter((x) => x.editable)) {
    if (n.desc.trim()) continue;
    const placeholder = (n.hint || "").trim();
    const visibleLabel = visible
      .filter((o) => o !== n && !o.editable && !o.clickable && o.text.trim() && o.text.length <= 40)
      .filter((o) => o.bounds[3] <= n.bounds[1] + 4 && n.bounds[1] - o.bounds[3] <= 40 * pxPerDp)
      .filter((o) => Math.min(o.bounds[2], n.bounds[2]) - Math.max(o.bounds[0], n.bounds[0]) > 0)
      .sort((a, b) => b.bounds[3] - a.bounds[3])[0];
    const typed = n.text.trim() && n.text.trim() !== placeholder;
    add({
      rule: "Input label",
      level: !placeholder && !visibleLabel ? "Critical" : visibleLabel ? "Serious" : "Moderate",
      element: placeholder || elementName(n),
      bounds: n.bounds,
      description: visibleLabel
        ? `The visible label "${visibleLabel.text.trim()}" is not linked to this field, and the field has no accessibilityLabel / contentDescription. A screen reader reads ${placeholder ? `only the placeholder "${placeholder}"` : "it as an unnamed edit box"}${placeholder ? ", which is gone once the user types" : ""}.`
        : placeholder
          ? `The field is named only by its placeholder "${placeholder}"; it has no accessibilityLabel / contentDescription, and the placeholder disappears once the user types.`
          : typed
            ? "The field has no label, placeholder or content description; its only name is its current text, which changes as the user types."
            : "The field has no label, placeholder or content description, so a screen reader announces only \"edit box\".",
      fix: visibleLabel
        ? `Set accessibilityLabel="${visibleLabel.text.trim()}" on the input (React Native), or labelFor / contentDescription on Android, so the label is read with the field.`
        : "Give the field an accessibilityLabel (React Native / iOS) or contentDescription / labelFor (Android) that names it.",
      wcag: "1.3.1 Info and Relationships, 3.3.2 Labels or Instructions, 4.1.2 Name, Role, Value",
    });
  }

  // 2b. Test IDs: interactive elements without one cannot be targeted reliably by automation or by
  // accessibility tooling (React Native testID becomes the Android resource-id / iOS identifier).
  const interactive = visible.filter((n) => n.clickable || n.editable); // disabled ones too: they still need an id
  const noId = interactive.filter((n) => !n.id.trim() && area(n.bounds) <= info.width * info.height * 0.5);
  for (const n of noId.filter((n) => !noId.some((o) => o !== n && inside(o.bounds, n.bounds) && !inside(n.bounds, o.bounds)) || n.editable).slice(0, TEST_ID_LIMIT)) {
    out.push({
      rule: "Missing test ID",
      level: n.editable ? "Moderate" : "Minor",
      element: elementName(n),
      bounds: n.bounds,
      description: `${n.editable ? "Input field" : "Interactive element"} has no testID / resource-id${noId.length > TEST_ID_LIMIT ? ` (${noId.length} such elements on this screen)` : ""}.`,
      fix: "Add a unique testID (React Native) / resource-id (Android) / accessibilityIdentifier (iOS).",
      wcag: "Testability (best practice)",
    });
  }

  // 3. Touch target size.
  for (const n of clickable) {
    const w = (n.bounds[2] - n.bounds[0]) / pxPerDp;
    const h = (n.bounds[3] - n.bounds[1]) / pxPerDp;
    if (w >= minTarget && h >= minTarget) continue;
    // Inline links inside a paragraph are exempt in WCAG 2.5.8.
    if (n.text && visible.some((o) => o !== n && !o.clickable && o.text.length > n.text.length + 20 && inside(n.bounds, o.bounds))) continue;
    // A small control inside a large enough tappable parent is reached through the parent.
    if (clickable.some((o) => o !== n && inside(n.bounds, o.bounds) && (o.bounds[2] - o.bounds[0]) / pxPerDp >= minTarget && (o.bounds[3] - o.bounds[1]) / pxPerDp >= minTarget)) continue;
    add({
      rule: "Tappable area",
      level: w < 24 || h < 24 ? "Serious" : "Moderate",
      element: elementName(n),
      bounds: n.bounds,
      description: `Touch target is ${Math.round(w)}×${Math.round(h)} dp; the minimum is ${minTarget}×${minTarget} dp.`,
      fix: `Make the tappable area at least ${minTarget}×${minTarget} dp (padding or hit slop), without changing the visual size if needed.`,
      wcag: "2.5.8 Target Size (Minimum)",
    });
  }

  // 4. Colour contrast of text.
  const texts = visible
    .filter((n) => n.text.trim() && !n.editable && /Text|Button|^android\.view\.View$/.test(n.cls))
    .filter((n) => (n.bounds[3] - n.bounds[1]) / pxPerDp >= 10 && (n.bounds[2] - n.bounds[0]) / pxPerDp >= 10)
    .slice(0, 60);
  // WCAG exempts inactive controls: text that is disabled itself or sits in a disabled control.
  const disabled = visible.filter((n) => !n.enabled);
  for (const n of texts) {
    if (!n.enabled || disabled.some((d) => inside(n.bounds, d.bounds))) continue;
    const box = [
      Math.max(0, n.bounds[0]),
      Math.max(0, n.bounds[1]),
      Math.min(info.width, n.bounds[2]),
      Math.min(info.height, n.bounds[3]),
    ];
    const c = textColours(raw, info.width, box);
    if (!c) continue;
    // Large text (about 18pt, or 14pt bold) needs 3:1. A single line's box this tall means large text.
    const large = (n.bounds[3] - n.bounds[1]) / pxPerDp >= 32 && !n.text.includes("\n");
    const need = large ? 3 : 4.5;
    if (c.ratio >= need || c.ratio < 1.15) continue; // under 1.15 means the "text" colour was really a shade of the background
    add({
      rule: "Color contrast",
      level: c.ratio < 3 ? "Serious" : "Moderate",
      element: elementName(n),
      bounds: n.bounds,
      description: `Text contrast is ${c.ratio.toFixed(2)}:1 (text ${hex(c.fg)} on ${hex(c.bg)}); at least ${need}:1 is required.`,
      fix: "Darken the text or lighten the background (or the reverse) until the ratio passes.",
      wcag: "1.4.3 Contrast (Minimum)",
    });
  }

  // 5. Same name on different controls: a screen-reader user cannot tell them apart.
  const byName = new Map<string, UiNode[]>();
  for (const n of clickable) {
    const name = (named.get(n) ?? "").toLowerCase().trim();
    if (!name || name.length > 40) continue;
    byName.set(name, [...(byName.get(name) ?? []), n]);
  }
  for (const [, list] of byName) {
    const distinct = list.filter((n, i) => !list.slice(0, i).some((o) => inside(n.bounds, o.bounds) || inside(o.bounds, n.bounds)));
    if (distinct.length < 2 || distinct.length > 4) continue; // list rows ("View", "Edit") repeat by design
    add({
      rule: "Duplicate name",
      level: "Minor",
      element: elementName(distinct[0]),
      bounds: distinct[1].bounds,
      description: `${distinct.length} different controls are announced as "${named.get(distinct[0])}".`,
      fix: "Give each control a name that says what it acts on (e.g. \"Edit email\", \"Edit phone\").",
      wcag: "2.4.6 Headings and Labels",
    });
  }

  // 6. All-caps labels: some screen readers spell them letter by letter.
  for (const n of clickable) {
    const t = n.text.trim();
    if (!t || !ALL_CAPS.test(t) || t.length > 40) continue;
    add({
      rule: "Label capitalization",
      level: "Best practice",
      element: elementName(n),
      bounds: n.bounds,
      description: `"${t}" is in capital letters in the text itself; screen readers may read it as an abbreviation.`,
      fix: "Store the label in normal case and use textAllCaps / text-transform for the look.",
      wcag: "Best practice",
    });
  }

  // 7. Overlapping text (also run with a larger font size): text drawn over other text is unreadable.
  const textNodes = visible.filter((n) => n.text.trim() && !DECORATIVE.test(n.cls));
  for (let i = 0; i < textNodes.length; i++) {
    for (let j = i + 1; j < textNodes.length; j++) {
      const [a, b] = [textNodes[i], textNodes[j]];
      if (inside(a.bounds, b.bounds) || inside(b.bounds, a.bounds)) continue;
      const o = overlap(a.bounds, b.bounds);
      if (o < 0.3 * Math.min(area(a.bounds), area(b.bounds))) continue;
      add({
        rule: "Text overlap",
        level: "Serious",
        element: elementName(a),
        bounds: [Math.min(a.bounds[0], b.bounds[0]), Math.min(a.bounds[1], b.bounds[1]), Math.max(a.bounds[2], b.bounds[2]), Math.max(a.bounds[3], b.bounds[3])],
        description: `"${elementName(a)}" and "${elementName(b)}" are drawn over each other.`,
        fix: "Let the layout grow with the text (wrap content, no fixed heights) and test with large font sizes.",
        wcag: "1.4.4 Resize Text",
      });
    }
  }

  return out.sort((a, b) => LEVEL_ORDER.indexOf(a.level) - LEVEL_ORDER.indexOf(b.level));
}

function controlType(n: UiNode, spoken: string) {
  const c = n.cls.split(".").pop() ?? "";
  if (n.editable) return n.password ? "Password field" : "Text field";
  if (/Switch|Toggle/.test(c)) return "Switch";
  if (/CheckBox/.test(c)) return "Checkbox";
  if (/RadioButton/.test(c)) return "Radio button";
  if (/SeekBar|Slider/.test(c)) return "Slider";
  if (/Spinner/.test(c)) return "Dropdown";
  // No words on it (only an icon, or a name given just for screen readers) = icon button.
  if (/Image/.test(c) || (!spoken && !n.text.trim())) return "Icon button";
  if (/TextView|StaticText|Link$/.test(c)) return "Link";
  return "Button";
}

/**
 * Every control a user can operate on this screen, with what a screen reader says for it and which checks it fails.
 * A finding belongs to a control when it is on the control itself or on text inside it (e.g. contrast of a button label).
 */
export function elementInventory(nodes: UiNode[], findings: A11yFinding[], size: { width: number; height: number }): A11yElement[] {
  const visible = nodes.filter((n) => area(n.bounds) > 0 && n.bounds[0] < size.width && n.bounds[1] < size.height && n.bounds[2] > 0 && n.bounds[3] > 0);
  const controls = visible.filter((n) => (n.clickable || n.editable) && area(n.bounds) <= size.width * size.height * 0.5);
  const same = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - b[i]) <= 2);
  return controls
    .sort((a, b) => a.bounds[1] - b.bounds[1] || a.bounds[0] - b.bounds[0])
    .map((n) => {
      const spoken = (n.editable ? n.desc || n.hint || "" : spokenName(n, visible)).replace(/\s+/g, " ").trim();
      const mine = findings.filter((f) => f.rule !== "Missing test ID" && (same(f.bounds, n.bounds) || (f.rule === "Color contrast" && inside(f.bounds, n.bounds))));
      return {
        type: controlType(n, spoken),
        element: elementName(n),
        spoken: spoken.slice(0, 80),
        testId: shortId(n),
        bounds: n.bounds,
        problems: [...new Set(mine.map((f) => `${f.rule}: ${f.description}`))],
      };
    });
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** The screenshot with a numbered box around each finding (numbers match the report table). */
export async function annotate(png: Buffer, findings: A11yFinding[]): Promise<Buffer> {
  const { width = 1080, height = 1920 } = await sharp(png).metadata();
  const stroke = Math.max(3, Math.round(width / 270));
  const r = Math.max(18, Math.round(width / 40));
  const placed: [number, number][] = [];
  const boxes: string[] = [];
  const labels: string[] = [];
  findings.forEach((f, i) => {
    const [x1, y1, x2, y2] = f.bounds.map((v, k) => Math.max(0, Math.min(k % 2 ? height : width, v)));
    const col = LEVEL_COLOR[f.level];
    let cx = Math.min(width - r, Math.max(r, x1));
    const cy = Math.min(height - r, Math.max(r, y1));
    // Two findings on one element: put the second number beside the first, not on top of it.
    while (placed.some(([px, py]) => Math.abs(px - cx) < r * 2.3 && Math.abs(py - cy) < r * 2.3)) cx += r * 2.4;
    if (cx > width - r) cx = width - r;
    placed.push([cx, cy]);
    boxes.push(`<rect x="${x1}" y="${y1}" width="${Math.max(1, x2 - x1)}" height="${Math.max(1, y2 - y1)}" fill="none" stroke="${col}" stroke-width="${stroke}"/>`);
    labels.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="${col}" stroke="#fff" stroke-width="${Math.max(2, stroke - 1)}"/>
<text x="${cx}" y="${cy}" font-family="Arial, Helvetica, sans-serif" font-size="${Math.round(r * 1.1)}" font-weight="700" fill="#fff" text-anchor="middle" dominant-baseline="central">${i + 1}</text>`);
  });
  // Numbers last, so no box is drawn over them.
  const marks = [...boxes, ...labels].join("\n");
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${marks}</svg>`);
  return sharp(png).composite([{ input: svg, top: 0, left: 0 }]).png().toBuffer();
}

/** The same control seen on several screens (tab bar, header icons) is listed once. */
export function appComponents(screens: A11yScreen[]) {
  const map = new Map<string, A11yElement & { screens: string[] }>();
  for (const s of screens) {
    for (const e of s.elements ?? []) {
      const key = `${e.type}|${e.testId || e.element.replace(/ at \(\d+, \d+\)$/, `@${Math.round(e.bounds[1] / 100)}`)}`;
      const cur = map.get(key);
      if (!cur) map.set(key, { ...e, screens: [s.title], problems: [...e.problems] });
      else {
        if (!cur.screens.includes(s.title)) cur.screens.push(s.title);
        for (const p of e.problems) if (!cur.problems.some((q) => q.split(":")[0] === p.split(":")[0])) cur.problems.push(p);
      }
    }
  }
  return [...map.values()].sort((a, b) => Number(!a.problems.length) - Number(!b.problems.length) || a.type.localeCompare(b.type));
}

function componentsHtml(screens: A11yScreen[]) {
  const list = appComponents(screens);
  if (!list.length) return "";
  const bad = list.filter((e) => e.problems.length);
  const ids = list.filter((e) => e.testId).length;
  const row = (e: (typeof list)[number]) =>
    `<tr><td>${esc(e.type)}</td><td class="el">${esc(e.element)}</td><td>${e.spoken ? `"${esc(e.spoken)}"` : `<span class="no">nothing</span>`}</td><td>${e.testId ? esc(e.testId) : `<span class="no">missing</span>`}</td><td>${e.problems.length ? `<span class="no">Not accessible</span>` : `<span class="yes">Accessible</span>`}</td><td>${e.problems.map((p) => esc(p)).join("<br>") || "—"}</td><td>${esc(e.screens.slice(0, 4).join(", "))}${e.screens.length > 4 ? ` +${e.screens.length - 4}` : ""}</td></tr>`;
  return `<section class="components"><h2>Components in the app</h2>
<div class="cards">
  <div class="card"><b>${list.length}</b>Controls found</div>
  <div class="card"><b style="color:#2e7d32">${list.length - bad.length}</b>Accessible</div>
  <div class="card"><b style="color:#c62828">${bad.length}</b>Not accessible</div>
  <div class="card"><b>${ids}/${list.length}</b>Have a test ID</div>
</div>
<p class="sub">Every button, link, icon and input the scan reached, listed once even when it appears on several screens. "Read as" is what a screen reader announces as its name.</p>
<table><thead><tr><th>Type</th><th>Element</th><th>Read as</th><th>Test ID</th><th>Status</th><th>Problems</th><th>Screens</th></tr></thead><tbody>
${list.map(row).join("")}
</tbody></table></section>`;
}

/** A smaller JPEG of the annotated screenshot for the PDF (full size stays on disk). */
export const reportImage = (png: Buffer) => sharp(png).resize({ width: 600 }).jpeg({ quality: 80 }).toBuffer();

/** Printable report: summary first, then one section per screen. Images are inlined (JPEG, see reportImage) so the PDF is self-contained. */
export function reportHtml(input: {
  app: string;
  device: string;
  date: Date;
  screens: (A11yScreen & { image: Buffer })[];
  notes: string[];
}) {
  const all = input.screens.flatMap((s) => s.findings);
  const counts = LEVEL_ORDER.map((l) => [l, all.filter((f) => f.level === l).length] as const);
  const byRule = [...new Set(all.map((f) => f.rule))].map((r) => [r, all.filter((f) => f.rule === r).length] as const).sort((a, b) => b[1] - a[1]);
  const pill = (l: A11yLevel) => `<span class="pill" style="background:${LEVEL_COLOR[l]}">${l}</span>`;
  const screens = input.screens
    .map(
      (s, i) => `<section class="screen">
  <h2>${i + 1}. ${esc(s.title)} <small>${s.findings.length} issue${s.findings.length === 1 ? "" : "s"}</small></h2>
  <div class="row">
    <img src="data:image/jpeg;base64,${s.image.toString("base64")}" />
    ${
      s.findings.length
        ? `<table><thead><tr><th>#</th><th>Issue type</th><th>Severity</th><th>Element</th><th>Description</th></tr></thead><tbody>
      ${s.findings
        .map(
          (f, k) =>
            `<tr><td class="n">${k + 1}</td><td>${esc(f.rule)}<div class="sub">${esc(f.wcag)}</div></td><td>${pill(f.level)}</td><td class="el">${esc(f.element)}</td><td>${esc(f.description)}<div class="sub">Fix: ${esc(f.fix)}</div></td></tr>`,
        )
        .join("")}
    </tbody></table>`
        : `<p class="ok">No issues found on this screen.</p>`
    }
  </div>
</section>`,
    )
    .join("\n");
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Accessibility report</title><style>
  * { box-sizing: border-box; }
  body { font-family: -apple-system, "Segoe UI", Roboto, Arial, sans-serif; color: #1a1a1a; margin: 0; font-size: 11px; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  .meta { color: #555; margin-bottom: 16px; }
  .cards { display: flex; flex-wrap: wrap; gap: 8px; margin: 12px 0; }
  .card { flex: 1 1 80px; min-width: 0; border: 1px solid #ddd; border-radius: 8px; padding: 8px 10px; }
  .card b { display: block; font-size: 22px; }
  .pill { color: #fff; border-radius: 10px; padding: 1px 7px; font-size: 10px; white-space: nowrap; }
  .screen { page-break-before: always; }
  h2 { font-size: 15px; margin: 0 0 10px; } h2 small { color: #777; font-weight: 400; }
  .row { display: flex; gap: 14px; align-items: flex-start; }
  .row img { width: 210px; border: 1px solid #ccc; border-radius: 6px; flex: none; }
  table { border-collapse: collapse; width: 100%; }
  th, td { border-bottom: 1px solid #e3e3e3; text-align: left; padding: 5px 6px; vertical-align: top; }
  th { background: #f4f4f4; font-size: 10px; text-transform: uppercase; color: #555; }
  td.n { font-weight: 700; } td.el { word-break: break-word; max-width: 110px; }
  .sub { color: #777; margin-top: 2px; font-size: 10px; }
  .ok { color: #2e7d32; font-weight: 600; }
  .yes { color: #2e7d32; font-weight: 600; } .no { color: #c62828; font-weight: 600; }
  .components { page-break-before: always; }
  .components td { font-size: 10px; }
  ul { margin: 6px 0; padding-left: 18px; }
</style></head><body>
<h1>Accessibility report</h1>
<div class="meta">${esc(input.app)} · ${esc(input.device)} · ${input.date.toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}</div>
<div class="cards">
  <div class="card"><b>${all.length}</b>Issues</div>
  <div class="card"><b>${input.screens.length}</b>Screens scanned</div>
  ${counts.map(([l, n]) => `<div class="card"><b style="color:${LEVEL_COLOR[l]}">${n}</b>${l}</div>`).join("")}
</div>
<h2>Issues by type</h2>
<table><thead><tr><th>Issue type</th><th>Count</th></tr></thead><tbody>
${byRule.map(([r, n]) => `<tr><td>${esc(r)}</td><td>${n}</td></tr>`).join("") || `<tr><td colspan="2">None</td></tr>`}
</tbody></table>
${componentsHtml(input.screens)}
${input.notes.length ? `<h2 style="margin-top:14px">Scan notes</h2><ul>${input.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : ""}
<p class="sub" style="margin-top:14px">Automated checks find about a third of accessibility problems. Screen-reader order, meaning of labels and focus behaviour still need a manual pass.</p>
${screens}
</body></html>`;
}
