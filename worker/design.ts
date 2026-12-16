import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import pixelmatch from "pixelmatch";
import type { Prisma, Severity } from "@prisma/client";
import { db } from "../src/lib/db";
import { figmaCompareIncompleteLine, figmaCompareIncompleteTitle } from "../src/lib/figma-compare";
import { cachedFrames } from "../src/lib/figma-cache";
import { fetchFrameImages, frameLink, type FigmaFrame, type FigmaText } from "../src/lib/figma";
import { runDir, runFileUrl } from "../src/lib/storage";
import { aiMode, compareWithDesign } from "../src/lib/ai";
import type { Step, StepText } from "./mobile";
import { compareElements, type Anchor, type Raw, type Rect } from "./ui-diff";

export { cachedFrames };

const DYNAMIC =
  /^(mon|tue|wed|thu|fri|sat|sun)(day|s|nesday|rsday|urday)?,?( \d{1,2})?$|^\d{1,2}$|^(today|yesterday|tomorrow)\b|\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]* \d{1,2}\b|\b\d{4}\b/i;
const MATCH_THRESHOLD = 0.6; // share of words an app screen and a Figma frame must share to be paired
const COPY_THRESHOLD = 0.8; // only report copy differences on confident pairs

type Row = { text: string; property: string; design: string; app: string };
type Found = {
  title: string;
  severity: Severity;
  category: string;
  expected: string;
  actual: string;
  confidence: number;
  reasoning: string;
  pair: Pair;
  rows?: Row[];
  crop?: { figma: string; app: string };
};
type Pair = {
  step: Step;
  frame: FigmaFrame;
  score: number;
  figmaFile?: string;
  diffFile?: string;
  mismatch?: number;
};

export async function runDesignCompare(
  runId: string,
  moduleId: string,
  nextIssueCode: () => Promise<(n: number) => string>,
  source: "Mobile" | "iOS" = "Mobile",
  opts: { attach?: boolean } = {},
) {
  const attach = !!opts.attach;
  const surface = source === "iOS" ? "iOS design" : "Design";
  const existing = attach ? await db.run.findUnique({ where: { id: runId } }) : null;
  const log: string[] = existing?.log ? existing.log.split("\n").filter(Boolean) : [];
  const steps: { n: number; file: string; action: string; screen: string }[] = [];
  const note = async (line: string, data: Prisma.RunUpdateInput = {}) => {
    log.push(`${new Date().toISOString().slice(11, 19)}  ${line}`);
    await db.run.update({
      where: { id: runId },
      data: attach ? { ...data, log: log.join("\n") } : { ...data, log: log.join("\n"), steps },
    });
  };

  try {
    await note(attach ? "Figma compare started" : `Started (AI mode: ${aiMode()})`, {
      status: "RUNNING",
      ...(attach ? {} : { startedAt: new Date() }),
    });
    if (attach) await db.issue.deleteMany({ where: { runId, surface, status: "OPEN" } });
    const mod = await db.module.findUniqueOrThrow({ where: { id: moduleId } });
    if (!mod.figmaUrl) throw new Error("Add the Figma link in Setup first.");

    const mobileRun = attach
      ? existing
      : await db.run.findFirst({
          where: { moduleId, agent: source, status: "DONE" },
          orderBy: { createdAt: "desc" },
        });
    const appSteps = ((mobileRun?.steps ?? []) as Step[]).filter((s) => s.texts?.length);
    if (!mobileRun || !appSteps.length) {
      throw new Error(`Run the ${source === "iOS" ? "iOS" : "Android"} agent first, so there are app screens to compare with the design.`);
    }
    await note(
      attach
        ? `Comparing ${appSteps.length} screenshots from this run with Figma`
        : `Using ${appSteps.length} screenshots from the mobile run of ${mobileRun.createdAt.toLocaleString("en-IN")}`,
    );
    if (appSteps.length <= 1) {
      await note(
        "Only one app screen was captured — the mobile/iOS run likely stopped early (often missing Test data for login, or a Screen path failure). Fix Setup and re-run the iOS/Android agent first for a fuller compare.",
      );
    }

    await note("Reading the Figma file");
    const { fileKey, frames, cached } = await cachedFrames(mod.figmaUrl);
    if (cached) await note("Using Figma frames cached in the last 6 hours");
    if (!frames.length) throw new Error("No phone-sized frames found under the Figma link.");
    await note(`${frames.length} phone frames in Figma`);

    // ----- pair each distinct app screen with its closest Figma frame -----
    // Skip dates, weekday chips and long feed cards when pairing — those change per user/day and
    // drown out the stable chrome (Home / Logs / Insights / More) that Figma shares.
    const pairTexts = (texts: { t?: string; text?: string; edit?: boolean }[]) =>
      texts
        .filter((t) => !t.edit)
        .map((t) => (t.t ?? t.text ?? "").trim())
        .filter((t) => t.length >= 2 && t.length <= 80 && !DYNAMIC.test(t));
    const distinct = new Map<string, Step>();
    for (const s of appSteps) {
      const k = [...words(pairTexts(s.texts!))].sort().join(" ");
      if (!distinct.has(k)) distinct.set(k, s);
    }
    const best = new Map<string, Pair>(); // frame id -> best app screen
    const unmatched: string[] = [];
    for (const step of distinct.values()) {
      const appWords = words(pairTexts(step.texts!));
      let top: Pair | null = null;
      for (const frame of frames) {
        const fw = words(pairTexts(frame.texts.map((t) => ({ text: t.text }))));
        const d = dice(appWords, fw);
        const c = containment(appWords, fw);
        // Tall (scrolling) frames hold more words than one app viewport — containment of the
        // screen's chrome matters more than overall Dice overlap.
        const score = fw.size > appWords.size * 1.8 ? 0.25 * d + 0.75 * c : 0.5 * d + 0.5 * c;
        if (!top || score > top.score) top = { step, frame, score };
      }
      if (!top || top.score < MATCH_THRESHOLD) {
        unmatched.push(`"${step.screen}" (step ${step.n})`);
        continue;
      }
      const prev = best.get(top.frame.id);
      if (!prev || top.score > prev.score) best.set(top.frame.id, top);
    }
    const pairs = [...best.values()].sort((a, b) => a.step.n - b.step.n);
    for (const p of pairs) await note(`App "${p.step.screen}" (step ${p.step.n}) ↔ Figma "${p.frame.name}" · ${Math.round(p.score * 100)}% match`);
    if (unmatched.length) await note(`No matching Figma frame for: ${unmatched.join(", ")}`);
    if (!pairs.length) throw new Error("None of the app screens matched a Figma frame. Check that the link points at this app's designs.");
    if (!attach) await db.run.update({ where: { id: runId }, data: { total: pairs.length } });

    // ----- render the matched frames at the phone's pixel width -----
    const appWidth = pairs[0].step.width || 1080;
    const scale = appWidth / pairs[0].frame.width;
    await note(`Downloading ${pairs.length} Figma frame images`);
    const images = await fetchFrameImages(fileKey, pairs.map((p) => p.frame.id), scale);

    const dir = runDir(runId);
    await mkdir(dir, { recursive: true });
    const srcDir = runDir(mobileRun.id);
    const found: Found[] = [];

    for (const [i, p] of pairs.entries()) {
      const tag = String(i + 1).padStart(2, "0");
      const appPng = await readFile(path.join(srcDir, p.step.file));
      const figPng = images.get(p.frame.id);

      // 1. pixel diff
      if (figPng) {
        const r = await pixelDiff(figPng, appPng, appWidth);
        p.figmaFile = `figma-${tag}.png`;
        p.diffFile = `diff-${tag}.png`;
        p.mismatch = r.mismatch;
        await writeFile(path.join(dir, p.figmaFile), r.figma);
        await writeFile(path.join(dir, p.diffFile), r.diff);
        await writeFile(path.join(dir, `pair-${tag}.png`), r.pair);
      }

      // 2. copy: Figma text that appears in the app with different wording (confident pairs only).
      // Missing elements, colours, sizes and positions are left to the AI compare; rule-based guesses were wrong too often.
      const appTexts = p.step.texts!.filter((t) => !t.edit);
      const copy: Row[] = [];
      if (p.score >= COPY_THRESHOLD) {
        for (const ft of p.frame.texts) {
          if (/^\d{1,2}:\d{2}$/.test(ft.text) || ft.text.length < 3) continue;
          const m = matchText(ft, appTexts);
          if (m?.kind !== "similar") continue;
          // The app may split one design text into two (e.g. "Create an account." + "Here" link):
          // if the missing part is another text on screen, it is the same copy.
          const rest = norm(ft.text).replace(norm(m.app.t), "").trim();
          if (rest && p.step.texts!.some((t) => t !== m.app && norm(t.t) === rest)) continue;
          copy.push({ text: ft.text, property: "Text", design: ft.text, app: m.app.t });
        }
      }
      if (copy.length) {
        found.push({
          title: `Text on "${p.step.screen}" differs from Figma "${p.frame.name}"`,
          severity: "TRIVIAL",
          category: "Content",
          expected: copy.map((r) => `"${r.design}"`).join("; "),
          actual: copy.map((r) => `"${r.app}"`).join("; "),
          confidence: 80,
          reasoning: "App text from the UI tree compared with the Figma text layer of the matched frame.",
          pair: p,
          rows: copy,
        });
      }

      // 3. element-level UI diff: sizes, margins, gaps, fills and text size of matched elements
      let uiCount = 0;
      if (figPng) {
        const s = appWidth / p.frame.width;
        const figResized = await sharp(figPng).resize({ width: appWidth }).png().toBuffer();
        const [figRaw, appRaw] = [await toRaw(figResized), await toRaw(appPng)];
        const used = new Set<StepText>();
        const anchors: Anchor[] = [];
        for (const ft of p.frame.texts) {
          if (/^\d{1,2}:\d{2}$/.test(ft.text) || ft.text.length < 2) continue;
          // Dates, weekdays and day numbers change with today's date and the data (which day is selected),
          // so the design cannot match them; comparing them only produces false differences.
          if (DYNAMIC.test(ft.text.trim())) continue;
          const figText = { x1: ft.box.x * s, y1: ft.box.y * s, x2: (ft.box.x + ft.box.w) * s, y2: (ft.box.y + ft.box.h) * s };
          const base = {
            label: ft.text.length > 30 ? `${ft.text.slice(0, 30)}…` : ft.text,
            figText,
            singleLine: ft.box.h < ft.lineHeight * 1.5,
            size: ft.size,
          };
          const m = matchText(ft, p.step.texts!);
          if (m && m.kind !== "contains" && !used.has(m.app)) {
            used.add(m.app);
            anchors.push({
              ...base,
              isInput: !!m.app.edit,
              appText: { x1: m.app.b[0], y1: m.app.b[1], x2: m.app.b[2], y2: m.app.b[3] },
              sameText: norm(m.app.t) === norm(ft.text),
            });
            continue;
          }
          // One design text shown as several app texts on one line ("Welcome" + "Back!"): join them.
          const parts = splitMatch(ft.text, p.step.texts!.filter((t) => !t.edit && !used.has(t)));
          if (parts) {
            parts.forEach((t) => used.add(t));
            anchors.push({
              ...base,
              isInput: false,
              appText: {
                x1: Math.min(...parts.map((t) => t.b[0])),
                y1: Math.min(...parts.map((t) => t.b[1])),
                x2: Math.max(...parts.map((t) => t.b[2])),
                y2: Math.max(...parts.map((t) => t.b[3])),
              },
              sameText: true,
            });
          }
        }
        const r = compareElements(figRaw, appRaw, anchors, s);
        // A text more than ~2x bigger or smaller than in Figma is a measuring mistake (the ink of an
        // icon or image was read as text), not a real size difference.
        for (const el of r.elements) {
          el.rows = el.rows.filter((row) => {
            if (row.property !== "Text size") return true;
            const ratio = parseFloat(row.app.replace(/[^\d.]/g, "")) / parseFloat(row.design);
            return ratio > 0.55 && ratio < 1.8;
          });
        }
        r.elements = r.elements.filter((el) => el.rows.length);
        // Screens matched with less certainty: still reported, but marked for review.
        const sure = p.score >= COPY_THRESHOLD;
        for (const [k, el] of r.elements.entries()) {
          const crop = (await cropPair(figResized, appPng, el.figRect, el.appRect, dir, `${tag}-${k + 1}`)) ?? undefined;
          const big = el.rows.some((row) => /Height|Width/.test(row.property) && Math.abs(+row.app - +row.design) / +row.design >= 0.25);
          const what =
            el.kind === "field" || el.label.startsWith("Top ")
              ? el.label
              : el.kind === "button/box"
                ? `"${el.label}" button/box`
                : `"${el.label}" text`;
          found.push({
            title: `${p.step.screen} screen · ${what}: ${el.rows.map((row) => `${row.property.toLowerCase()} ${row.app} vs ${row.design} in Figma`).join(", ")}`,
            severity: big ? "MAJOR" : "MINOR",
            category: "UI",
            expected: el.rows.map((row) => `${row.property} ${row.design}`).join(", ") + ` (Figma "${p.frame.name}")`,
            actual: el.rows.map((row) => `${row.property} ${row.app}`).join(", "),
            confidence: !sure ? 55 : el.rows.every((row) => row.property === "Text line height") ? 65 : 80,
            reasoning: "Measured the same way on the Figma render and the app screenshot (box edges found from pixels). Values are in Figma units.",
            pair: p,
            rows: el.rows.map((row) => ({ text: el.label, ...row })),
            crop,
          });
        }
        for (const [k, g] of r.gaps.entries()) {
          const crop = (await cropPair(figResized, appPng, g.figRect, g.appRect, dir, `${tag}-g${k + 1}`)) ?? undefined;
          found.push({
            title: `${p.step.screen} screen · Spacing between ${g.above} and ${g.below}: ${g.app} vs ${g.design} in Figma`,
            severity: "MINOR",
            category: "UI",
            expected: `Gap ${g.design}`,
            actual: `Gap ${g.app}`,
            confidence: sure ? 70 : 50,
            reasoning: "Vertical gap between the two elements, measured on both images. Values are in Figma units.",
            pair: p,
            rows: [{ text: `${g.above} → ${g.below}`, property: "Gap", design: `${g.design}`, app: `${g.app}` }],
            crop,
          });
        }
        uiCount = r.elements.length + r.gaps.length;
      }

      // 4. Claude visual review of the pair (live mode only)
      if (aiMode() === "live" && figPng) {
        try {
          const ai = await compareWithDesign(await readFile(path.join(dir, p.figmaFile!)), appPng, { screen: p.step.screen, frame: p.frame.name });
          for (const f of ai) found.push({ ...f, pair: p });
        } catch (err) {
          const msg = (err as Error).message || "";
          await note(
            /credit balance|too low|billing/i.test(msg)
              ? "AI compare skipped: Anthropic API credits are empty. Pixel/UI compare still ran. Add credits, or set AI_MODE=mock in .env."
              : `AI compare skipped: ${msg}`,
          );
        }
      }

      steps.push({
        n: i + 1,
        file: `pair-${tag}.png`,
        action: `${p.step.screen} ↔ ${p.frame.name}${p.mismatch !== undefined ? ` · ${p.mismatch}% px diff` : ""}`,
        screen: p.step.screen,
      });
      await note(
        `Compared "${p.step.screen}" with "${p.frame.name}": ${copy.length} text, ${uiCount} UI difference(s)`,
        attach ? {} : { completed: i + 1 },
      );
    }

    // ----- save issues -----
    // A new compare replaces the previous one's unreviewed design issues; confirmed and
    // false-positive ones stay, so QA decisions are never lost.
    const replaced = await db.issue.deleteMany({ where: { moduleId, surface, status: "OPEN", runId: { not: runId } } });
    if (replaced.count) await note(`Replaced ${replaced.count} unreviewed design issues from earlier compares`);
    const code = await nextIssueCode();
    for (const [i, f] of found.entries()) {
      await db.issue.create({
        data: {
          moduleId,
          runId,
          code: code(i + 1),
          title: f.title,
          severity: f.severity,
          category: f.category,
          surface,
          expected: f.expected,
          actual: f.actual,
          steps: [`Open the app screen "${f.pair.step.screen}" (mobile run step ${f.pair.step.n})`, `Compare with Figma frame "${f.pair.frame.name}"`],
          evidence: {
            type: "design",
            figma: f.crop ? runFileUrl(runId, f.crop.figma) : f.pair.figmaFile ? runFileUrl(runId, f.pair.figmaFile) : null,
            app: f.crop ? runFileUrl(runId, f.crop.app) : runFileUrl(mobileRun.id, f.pair.step.file),
            diff: f.crop ? null : f.pair.diffFile ? runFileUrl(runId, f.pair.diffFile) : null,
            frame: f.pair.frame.name,
            figmaLink: frameLink(fileKey, f.pair.frame.id),
            mismatch: f.pair.mismatch ?? null,
            rows: f.rows ?? [],
          },
          confidence: Math.max(0, Math.min(100, Math.round(f.confidence))),
          reasoning: f.reasoning,
        },
      });
    }
    await note(`Figma compare done: ${pairs.length} screens compared, ${found.length} issues`, {
      status: "DONE",
      finishedAt: new Date(),
    });
  } catch (err) {
    console.error("[run-design-compare]", err);
    const msg = (err as Error).message;
    if (attach) {
      // Keep the agent run Done — design mismatch is not an app-run failure.
      await note(figmaCompareIncompleteLine(msg), { status: "DONE", finishedAt: new Date() });
      try {
        const title = figmaCompareIncompleteTitle(msg);
        const existingIssue = await db.issue.findFirst({
          where: { runId, surface, actual: msg, status: { not: "FALSE_POSITIVE" }, title: { startsWith: "Figma compare" } },
        });
        if (existingIssue) {
          await db.issue.update({
            where: { id: existingIssue.id },
            data: {
              title,
              reasoning: "The agent run finished, but Figma compare could not finish. The app run itself stays Done.",
            },
          });
        } else {
          const code = await nextIssueCode();
          await db.issue.create({
            data: {
              moduleId,
              runId,
              code: code(1),
              title,
              severity: "MAJOR",
              category: "UI",
              surface,
              expected: "App screens pair with Figma frames so design differences can be reported",
              actual: msg,
              steps: ["Open this run", "Check Setup → Figma link and that captured screens belong to this design"],
              evidence: { type: "design", figma: null, app: null, diff: null, frame: null, figmaLink: null, rows: [] },
              confidence: 90,
              reasoning: "The agent run finished, but Figma compare could not finish. The app run itself stays Done.",
            },
          });
        }
      } catch (issueErr) {
        console.error("[run-design-compare] could not save compare issue", issueErr);
      }
    } else {
      await note(`Failed: ${msg}`, { status: "FAILED", error: msg, finishedAt: new Date() });
    }
  }
}

// ---------- matching ----------

export const norm = (s: string) => s.toLowerCase().replace(/[’']/g, "'").replace(/[^a-z0-9@.' ]+/g, " ").replace(/\s+/g, " ").trim();

export function words(texts: string[]) {
  return new Set(texts.flatMap((t) => norm(t).split(" ")).filter((w) => w.length > 2));
}
export function containment(app: Set<string>, frame: Set<string>) {
  if (!app.size) return 0;
  let n = 0;
  for (const w of app) if (frame.has(w)) n++;
  return n / app.size;
}
export function dice(a: Set<string>, b: Set<string>) {
  if (!a.size || !b.size) return 0;
  let both = 0;
  for (const w of a) if (b.has(w)) both++;
  return (2 * both) / (a.size + b.size);
}

export function matchText(ft: FigmaText, app: StepText[]): { kind: "exact" | "similar" | "contains"; app: StepText } | null {
  const f = norm(ft.text);
  const exact = app.find((a) => norm(a.t) === f);
  if (exact) return { kind: "exact", app: exact };
  let bestSim: { a: StepText; r: number } | null = null;
  for (const a of app) {
    const r = similarity(f, norm(a.t));
    if (!bestSim || r > bestSim.r) bestSim = { a, r };
  }
  if (bestSim && bestSim.r >= 0.75) return { kind: "similar", app: bestSim.a };
  const contains = app.find((a) => {
    const n = norm(a.t);
    return f.length > 2 && n.length > 2 && (n.includes(f) || f.includes(n));
  });
  if (contains) return { kind: "contains", app: contains };
  return null;
}

/** App texts on one row that, read left to right, spell the design text. */
export function splitMatch(text: string, app: StepText[]): StepText[] | null {
  const want = norm(text);
  const pieces = app.filter((a) => norm(a.t).length > 1 && want.includes(norm(a.t)));
  if (pieces.length < 2) return null;
  for (const first of pieces) {
    const row = pieces
      .filter((a) => Math.abs((a.b[1] + a.b[3]) / 2 - (first.b[1] + first.b[3]) / 2) < (first.b[3] - first.b[1]) / 2)
      .sort((a, b) => a.b[0] - b.b[0]);
    if (row.length >= 2 && norm(row.map((a) => a.t).join(" ")) === want) return row;
  }
  return null;
}

/** 1 - normalised Levenshtein distance. */
export function similarity(a: string, b: string) {
  if (a === b) return 1;
  if (!a.length || !b.length) return 0;
  if (Math.abs(a.length - b.length) / Math.max(a.length, b.length) > 0.5) return 0;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let last = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, last + (a[i - 1] === b[j - 1] ? 0 : 1));
      last = tmp;
    }
  }
  return 1 - prev[b.length] / Math.max(a.length, b.length);
}

// ---------- pixels ----------

export const toRaw = async (png: Buffer): Promise<Raw> => {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: info.channels };
};

/** Crops the same area from both images with the element outlined, for the issue evidence. */
export async function cropPair(figPng: Buffer, appPng: Buffer, fr: Rect, ar: Rect, dir: string, tag: string) {
  const one = async (png: Buffer, r: Rect, name: string) => {
    const meta = await sharp(png).metadata();
    const W = meta.width ?? 0;
    const H = meta.height ?? 0;
    if (W < 1 || H < 1) return null;
    // A layer can sit above the frame, so y can be negative. Keep only the part that is on the image.
    const y1 = Math.min(r.y1, r.y2);
    const y2 = Math.max(r.y1, r.y2);
    const top = Math.max(0, Math.round(y1 - 160));
    const bottom = Math.min(H, Math.round(y2 + 160));
    if (top >= H || bottom - top < 1) return null;
    const x1 = Math.max(0, Math.min(W - 1, Math.round(Math.min(r.x1, r.x2))));
    const yy1 = Math.max(0, Math.min(H - 1, Math.round(y1)));
    const x2 = Math.max(x1 + 1, Math.min(W, Math.round(Math.max(r.x1, r.x2))));
    const yy2 = Math.max(yy1 + 1, Math.min(H, Math.round(y2)));
    const pad = 6;
    const box = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg"><rect x="${x1 - pad}" y="${yy1 - pad}" width="${Math.max(1, x2 - x1 + pad * 2)}" height="${Math.max(1, yy2 - yy1 + pad * 2)}" fill="none" stroke="#ff1f5a" stroke-width="6" rx="10"/></svg>`;
    const marked = await sharp(png).composite([{ input: Buffer.from(box), left: 0, top: 0 }]).png().toBuffer();
    await sharp(marked).extract({ left: 0, top, width: W, height: bottom - top }).png().toFile(path.join(dir, name));
    return name;
  };
  const figma = await one(figPng, fr, `el-${tag}-figma.png`);
  const app = await one(appPng, ar, `el-${tag}-app.png`);
  if (!figma || !app) return null;
  return { figma, app };
}

async function pixelDiff(figPng: Buffer, appPng: Buffer, width: number) {
  const fig = await sharp(figPng).resize({ width }).png().toBuffer();
  const [fm, am] = [await sharp(fig).metadata(), await sharp(appPng).metadata()];
  const height = Math.min(fm.height!, am.height!);
  const crop = (b: Buffer) => sharp(b).extract({ left: 0, top: 0, width, height }).ensureAlpha().raw().toBuffer();
  const [fRaw, aRaw] = [await crop(fig), await crop(appPng)];
  const diff = Buffer.alloc(width * height * 4);
  const bad = pixelmatch(fRaw, aRaw, diff, width, height, { threshold: 0.15, alpha: 0.25, diffColor: [255, 0, 80] });
  const toPng = (raw: Buffer) => sharp(raw, { raw: { width, height, channels: 4 } }).png().toBuffer();
  const [figOut, diffOut] = [await toPng(fRaw), await toPng(diff)];
  // Figma | App | Diff, scaled down for the run strip
  const third = Math.round(width / 3);
  const tile = async (b: Buffer) => sharp(b).resize({ width: third }).png().toBuffer();
  const tiles = [await tile(figOut), await tile(await toPng(aRaw)), await tile(diffOut)];
  const th = (await sharp(tiles[0]).metadata()).height!;
  const pair = await sharp({ create: { width: third * 3 + 16, height: th, channels: 4, background: "#00000000" } })
    .composite(tiles.map((input, i) => ({ input, left: i * (third + 8), top: 0 })))
    .png()
    .toBuffer();
  return { figma: figOut, diff: diffOut, pair, mismatch: Math.round((bad / (width * height)) * 100) };
}
