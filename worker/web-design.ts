/**
 * Web design compare: pairs each page from the last web run with its desktop Figma frame and compares
 * the matched elements one by one. The browser gives exact values (computed font size, weight, colour,
 * element boxes, background, border radius), so unlike the mobile compare nothing is guessed from pixels.
 * All values are reported in Figma units.
 */
import { existsSync } from "node:fs";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import sharp from "sharp";
import type { Prisma, Severity } from "@prisma/client";
import { db } from "../src/lib/db";
import { figmaCompareIncompleteLine, figmaCompareIncompleteTitle } from "../src/lib/figma-compare";
import { fetchFrameImages, frameLink, type FigmaFrame, type FigmaText } from "../src/lib/figma";
import { isFigmaStubUrl, renderFrameHtml } from "../src/lib/figma-stub";
import { runDir, runFileUrl } from "../src/lib/storage";
import { cachedFrames, containment, cropPair, dice, matchText, splitMatch, words } from "./design";
import { SNAPSHOT_JS, type DomSnapshot, type DomText, type WebStep } from "./web";

const STUB_VIEWPORT = { width: 1440, height: 900 };

const MATCH_THRESHOLD = 0.6;
const CONFIDENT = 0.8;

type Row = { text: string; property: string; design: string; app: string };
type Rect = { x1: number; y1: number; x2: number; y2: number };
type Pair = { step: WebStep; snap: DomSnapshot; frame: FigmaFrame; score: number };
type Found = {
  title: string;
  severity: Severity;
  category: string;
  expected: string;
  actual: string;
  confidence: number;
  rows: Row[];
  pair: Pair;
  crop?: { figma: string; app: string };
  figRect?: Rect;
  appRect?: Rect;
};

export async function runWebDesignCompare(
  runId: string,
  moduleId: string,
  nextIssueCode: () => Promise<(n: number) => string>,
  opts: { attach?: boolean } = {},
) {
  const attach = !!opts.attach;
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
    await note(attach ? "Figma compare started" : "Started", {
      status: "RUNNING",
      ...(attach ? {} : { startedAt: new Date() }),
    });
    if (attach) await db.issue.deleteMany({ where: { runId, surface: "Web design", status: "OPEN" } });
    const mod = await db.module.findUniqueOrThrow({ where: { id: moduleId } });
    if (!mod.figmaUrl) throw new Error("Add the Figma link in Setup first.");

    await note("Reading the Figma file");
    const { fileKey, frames, cached } = await cachedFrames(mod.figmaUrl, "web");
    if (cached) await note("Using Figma frames cached in the last 6 hours");
    if (!frames.length) throw new Error("No desktop-sized frames (1024–2560 wide) found under the Figma link.");
    await note(`${frames.length} desktop frames in Figma`);

    const dir = runDir(runId);
    await mkdir(dir, { recursive: true });

    const stubMode = isFigmaStubUrl(mod.webUrl) || (!mod.webUrl.trim() && !!mod.figmaUrl.trim());
    let pairs: Pair[] = [];
    let appShotRunId = runId;

    if (stubMode) {
      await note("Figma stub mode — building throwaway pages from frame text (no checked-in copy file)");
      pairs = await buildStubPairs(frames, dir, note);
      appShotRunId = runId;
    } else {
      const webRun = attach
        ? existing
        : await db.run.findFirst({ where: { moduleId, agent: "Web", status: "DONE" }, orderBy: { createdAt: "desc" } });
      const webSteps = ((webRun?.steps ?? []) as WebStep[]).filter((s) => (s.status ?? 200) < 400);
      if (!webRun || !webSteps.length) {
        throw new Error(
          "Run the web agent first, or set the web URL to the Figma stub (Setup → Use Figma stub) so pages can be built from the design.",
        );
      }
      const srcDir = runDir(webRun.id);
      appShotRunId = webRun.id;
      await note(
        attach
          ? `Comparing ${webSteps.length} pages from this run with Figma`
          : `Using ${webSteps.length} pages from the web run of ${webRun.createdAt.toLocaleString("en-IN")}`,
      );

      const best = new Map<string, Pair>();
      const unmatched: string[] = [];
      for (const step of webSteps) {
        const snap = JSON.parse(await readFile(path.join(srcDir, step.dom), "utf8")) as DomSnapshot;
        const appWords = words(snap.texts.filter((t) => !t.edit).map((t) => t.t));
        let top: Pair | null = null;
        for (const frame of frames) {
          const fw = words(frame.texts.map((t) => t.text));
          const score = 0.5 * dice(appWords, fw) + 0.5 * containment(appWords, fw);
          if (!top || score > top.score) top = { step, snap, frame, score };
        }
        if (!top || top.score < MATCH_THRESHOLD) {
          unmatched.push(`"${step.screen}"`);
          continue;
        }
        const prev = best.get(top.frame.id);
        if (!prev || top.score > prev.score) best.set(top.frame.id, top);
      }
      pairs = [...best.values()].sort((a, b) => a.step.n - b.step.n);
      for (const p of pairs) await note(`Page "${p.step.screen}" ↔ Figma "${p.frame.name}" · ${Math.round(p.score * 100)}% match`);
      if (unmatched.length) await note(`No matching Figma frame for: ${unmatched.join(", ")}`);
      if (!pairs.length) throw new Error("None of the pages matched a Figma frame. Check that the link points at this web app's designs.");
    }

    if (!attach) await db.run.update({ where: { id: runId }, data: { total: pairs.length } });
    const found: Found[] = [];

    for (const [i, p] of pairs.entries()) {
      const tag = String(i + 1).padStart(2, "0");
      const s = p.snap.width / p.frame.width; // app px per Figma unit
      const u = (v: number) => Math.round(v / s);
      const where = `${p.step.screen} page`;
      const before = found.length;

      // ----- match Figma texts to DOM texts -----
      const used = new Set<DomText>();
      const anchors: { ft: FigmaText; app: DomText; joined?: DomText[] }[] = [];
      const missing: string[] = [];
      const unplaced: FigmaText[] = [];
      const copy: Row[] = [];
      for (const ft of p.frame.texts) {
        if (ft.text.length < 2 || /^\d{1,2}:\d{2}$/.test(ft.text)) continue;
        const m = matchText(ft, p.snap.texts.filter((t) => !used.has(t)));
        if (m && m.kind !== "contains") {
          const app = m.app as DomText;
          used.add(app);
          anchors.push({ ft, app });
          if (m.kind === "similar" && !app.edit && p.score >= CONFIDENT) copy.push({ text: ft.text, property: "Text", design: ft.text, app: app.t });
          continue;
        }
        const parts = splitMatch(ft.text, p.snap.texts.filter((t) => !t.edit && !used.has(t))) as DomText[] | null;
        if (parts) {
          parts.forEach((t) => used.add(t));
          anchors.push({ ft, app: parts[0], joined: parts });
          continue;
        }
        if (p.score >= CONFIDENT && ft.text.length >= 3) unplaced.push(ft);
      }
      // A Figma text with no match: if an unmatched page text sits in the same place, the copy changed;
      // otherwise it is missing from the page.
      for (const ft of unplaced) {
        const near = p.snap.texts.find(
          (t) => !used.has(t) && !t.edit && Math.abs(u(t.b[0]) - ft.box.x) <= 24 && Math.abs(u(t.b[1]) - ft.box.y) <= 24,
        );
        if (near) {
          used.add(near);
          anchors.push({ ft, app: near });
          copy.push({ text: ft.text, property: "Text", design: ft.text, app: near.t });
        } else missing.push(ft.text);
      }

      if (copy.length) {
        found.push({
          title: `${where} · text differs from Figma: ${copy.map((r) => `"${r.app}" vs "${r.design}"`).join(", ").slice(0, 140)}`,
          severity: "TRIVIAL",
          category: "Content",
          expected: copy.map((r) => `"${r.design}"`).join("; "),
          actual: copy.map((r) => `"${r.app}"`).join("; "),
          confidence: 80,
          rows: copy,
          pair: p,
        });
      }
      if (missing.length) {
        found.push({
          title: `${where} · ${missing.length} text(s) from Figma not on the page: ${missing.slice(0, 3).map((t) => `"${t.slice(0, 30)}"`).join(", ")}`,
          severity: "MINOR",
          category: "UI",
          expected: missing.map((t) => `"${t}"`).join("; "),
          actual: "Not found on the page",
          confidence: 60,
          rows: missing.map((t) => ({ text: t.slice(0, 40), property: "Present", design: "yes", app: "not found" })),
          pair: p,
        });
      }

      // ----- element by element -----
      for (const { ft, app, joined } of anchors) {
        const rows: Row[] = [];
        const label = ft.text.length > 30 ? `${ft.text.slice(0, 30)}…` : ft.text;
        const add = (property: string, design: string | number, appV: string | number) => rows.push({ text: label, property, design: String(design), app: String(appV) });
        const texts = joined ?? [app];
        const isPlaceholder = !!app.edit;

        if (!isPlaceholder || app.t === ft.text) {
          const size = texts[0].size / s;
          if (ft.size && Math.abs(size - ft.size) >= 1) add("Text size", ft.size, round1(size));
          if (Math.abs(texts[0].weight - ft.weight) >= 100) add("Font weight", ft.weight, texts[0].weight);
          if (ft.font && texts[0].font && !sameFont(ft.font, texts[0].font)) add("Font", ft.font, texts[0].font);
          if (ft.color && texts[0].color && !isPlaceholder && dist(ft.color, texts[0].color) > 40) add("Text colour", ft.color, texts[0].color);
          const lh = texts[0].lineHeight / s;
          if (ft.lineHeight && Math.abs(lh - ft.lineHeight) >= 3 && ft.box.h < ft.lineHeight * 1.5) add("Line height", Math.round(ft.lineHeight), Math.round(lh));
        }

        const fc = ft.container;
        const ac = app.container;
        // Only compare boxes that are clearly the element's own (button, field, chip), not a card
        // holding many texts: a card's size depends on everything in it.
        const ownBox = (h: number) => h < 120;
        if (fc && ac && ownBox(fc.box.h) && ownBox(u(ac.b[3] - ac.b[1]))) {
          const aw = u(ac.b[2] - ac.b[0]);
          const ah = u(ac.b[3] - ac.b[1]);
          const fw = Math.round(fc.box.w);
          const fh = Math.round(fc.box.h);
          // Browser boxes are exact, so small differences are real (allow 1-2 units for rounding).
          if (Math.abs(aw - fw) >= 4) add("Width", fw, aw);
          if (Math.abs(ah - fh) >= 3) add("Height", fh, ah);
          if (fc.fill && ac.fill && dist(fc.fill, ac.fill) > 20) add("Background colour", fc.fill, ac.fill);
          else if (fc.fill && !ac.fill && !ac.stroke) add("Background colour", fc.fill, "none");
          if (Math.abs(u(ac.radius) - fc.radius) >= 3 && Math.min(fc.radius, u(ac.radius)) < Math.min(fw, fh) / 2 - 1) add("Corner radius", Math.round(fc.radius), u(ac.radius));
          if (fc.stroke && ac.stroke && dist(fc.stroke, ac.stroke) > 40) add("Border colour", fc.stroke, ac.stroke);
          else if (fc.stroke && !ac.stroke && !fc.fill) add("Border", fc.stroke, "none");
          else if (!fc.stroke && ac.stroke && !ac.fill && !fc.fill) add("Border", "none", ac.stroke);
        } else if (fc && !ac && fc.fill && ownBox(fc.box.h) && !isPlaceholder) {
          add("Background colour", fc.fill, "none");
        }
        const fx = Math.round(fc && ownBox(fc.box.h) ? fc.box.x : ft.box.x);
        const ax = u(ac && ownBox(u(ac.b[3] - ac.b[1])) ? ac.b[0] : Math.min(...texts.map((t) => t.b[0])));
        if (Math.abs(ax - fx) >= 12) add("Left position", fx, ax);

        if (!rows.length) continue;
        const big = rows.some((r) => (/Width|Height/.test(r.property) && Math.abs(+r.app - +r.design) / +r.design >= 0.25) || (r.property === "Text size" && Math.abs(+r.app - +r.design) >= 2));
        const what = isPlaceholder ? `"${label}" field` : fc && ownBox(fc.box.h) ? `"${label}" button/box` : `"${label}" text`;
        found.push({
          title: `${where} · ${what}: ${rows.map((r) => `${r.property.toLowerCase()} ${r.app} vs ${r.design} in Figma`).join(", ")}`,
          severity: big ? "MAJOR" : "MINOR",
          category: "UI",
          expected: rows.map((r) => `${r.property} ${r.design}`).join(", ") + ` (Figma "${p.frame.name}")`,
          actual: rows.map((r) => `${r.property} ${r.app}`).join(", "),
          confidence: 85,
          rows,
          pair: p,
          figRect: scaleRect(fc && ownBox(fc.box.h) ? fc.box : ft.box, s),
          appRect: rectOf(ac && ownBox(u(ac.b[3] - ac.b[1])) ? ac.b : union(texts)),
        });
      }

      // ----- vertical spacing between neighbouring elements -----
      const boxes = anchors
        .map((a) => {
          const fc = a.ft.container && a.ft.container.box.h < 120 ? a.ft.container.box : a.ft.box;
          const ac = a.app.container && a.app.container.b[3] - a.app.container.b[1] < 120 * s ? a.app.container.b : union(a.joined ?? [a.app]);
          return { label: a.ft.text.slice(0, 24), f: { x1: fc.x, y1: fc.y, x2: fc.x + fc.w, y2: fc.y + fc.h }, a: rectOf(ac) };
        })
        .sort((x, y) => x.f.y1 - y.f.y1);
      for (let k = 0; k + 1 < boxes.length; k++) {
        const [x, y] = [boxes[k], boxes[k + 1]];
        if (y.f.y1 < x.f.y2 || Math.min(x.f.x2, y.f.x2) - Math.max(x.f.x1, y.f.x1) <= 0) continue; // not stacked
        if (x.a.y1 === y.a.y1 && x.a.y2 === y.a.y2) continue; // same box on the page
        const fg = Math.round(y.f.y1 - x.f.y2);
        const ag = u(y.a.y1 - x.a.y2);
        if (fg > 200 || Math.abs(ag - fg) < 6 || Math.abs(ag - fg) / Math.max(fg, 1) < 0.2) continue;
        found.push({
          title: `${where} · Spacing between "${x.label}" and "${y.label}": ${ag} vs ${fg} in Figma`,
          severity: "MINOR",
          category: "UI",
          expected: `Gap ${fg}`,
          actual: `Gap ${ag}`,
          confidence: 75,
          rows: [{ text: `${x.label} → ${y.label}`, property: "Gap", design: String(fg), app: String(ag) }],
          pair: p,
          figRect: scaleRect({ x: Math.min(x.f.x1, y.f.x1), y: x.f.y1, w: Math.max(x.f.x2, y.f.x2) - Math.min(x.f.x1, y.f.x1), h: y.f.y2 - x.f.y1 }, s),
          appRect: { x1: Math.min(x.a.x1, y.a.x1), y1: x.a.y1, x2: Math.max(x.a.x2, y.a.x2), y2: y.a.y2 },
        });
      }

      // ----- images for the evidence -----
      const figPng = await fetchFrameImages(fileKey, [p.frame.id], s)
        .then((m) => m.get(p.frame.id))
        .catch(async (err: Error) => {
          await note(`Figma image for "${p.frame.name}" not downloaded (${err.message}); issues are saved without the Figma crop`);
          return undefined;
        });
      const appPng = await readFile(path.join(stubMode ? dir : runDir(appShotRunId), p.step.file));
      if (figPng) {
        const fig = await sharp(figPng).resize({ width: p.snap.width }).png().toBuffer();
        await writeFile(path.join(dir, `figma-${tag}.png`), fig);
        let k = 0;
        for (const f of found.slice(before)) {
          if (!f.figRect || !f.appRect) continue;
          k += 1;
          f.crop = (await cropPair(fig, appPng, f.figRect, f.appRect, dir, `${tag}-${k}`)) ?? undefined;
        }
        const half = 480;
        const [a, b] = [await sharp(fig).resize({ width: half }).png().toBuffer(), await sharp(appPng).resize({ width: half }).png().toBuffer()];
        const h = Math.min(Math.max((await sharp(a).metadata()).height!, (await sharp(b).metadata()).height!), 1400);
        const cut = async (x: Buffer) => sharp(x).extract({ left: 0, top: 0, width: half, height: Math.min(h, (await sharp(x).metadata()).height!) }).png().toBuffer();
        await sharp({ create: { width: half * 2 + 8, height: h, channels: 4, background: "#00000000" } })
          .composite([{ input: await cut(a), left: 0, top: 0 }, { input: await cut(b), left: half + 8, top: 0 }])
          .png()
          .toFile(path.join(dir, `pair-${tag}.png`));
      }
      steps.push({ n: i + 1, file: `pair-${tag}.png`, action: `${p.step.screen} ↔ ${p.frame.name}`, screen: p.step.screen });
      await note(
        `Compared "${p.step.screen}" with "${p.frame.name}": ${anchors.length} elements matched, ${found.length - before} difference(s)`,
        attach ? {} : { completed: i + 1 },
      );
    }

    const replaced = await db.issue.deleteMany({ where: { moduleId, surface: "Web design", status: "OPEN", runId: { not: runId } } });
    if (replaced.count) await note(`Replaced ${replaced.count} unreviewed web design issues from earlier compares`);
    const code = await nextIssueCode();
    for (const [i, f] of found.entries()) {
      const tag = String(pairs.indexOf(f.pair) + 1).padStart(2, "0");
      await db.issue.create({
        data: {
          moduleId,
          runId,
          code: code(i + 1),
          title: f.title,
          severity: f.severity,
          category: f.category,
          surface: "Web design",
          expected: f.expected,
          actual: f.actual,
          steps: [`Open ${f.pair.step.url}`, `Compare with Figma frame "${f.pair.frame.name}"`],
          evidence: {
            type: "design",
            figma: f.crop ? runFileUrl(runId, f.crop.figma) : existsSync(path.join(runDir(runId), `figma-${tag}.png`)) ? runFileUrl(runId, `figma-${tag}.png`) : null,
            app: f.crop ? runFileUrl(runId, f.crop.app) : runFileUrl(appShotRunId, f.pair.step.file),
            diff: null,
            frame: f.pair.frame.name,
            figmaLink: frameLink(fileKey, f.pair.frame.id),
            rows: f.rows,
          },
          confidence: f.confidence,
          reasoning: stubMode
            ? "Throwaway page built from Figma text layers, compared with the rendered Figma frame. Values are in Figma units."
            : "Browser-computed styles and element boxes compared with the Figma layers of the matched frame. Values are in Figma units.",
        },
      });
    }
    await note(`Figma compare done: ${pairs.length} pages compared, ${found.length} issues`, {
      status: "DONE",
      finishedAt: new Date(),
    });
  } catch (err) {
    console.error("[run-web-design]", err);
    const msg = (err as Error).message;
    if (attach) {
      await note(figmaCompareIncompleteLine(msg), { status: "DONE", finishedAt: new Date() });
      try {
        const title = figmaCompareIncompleteTitle(msg);
        const existingIssue = await db.issue.findFirst({
          where: { runId, surface: "Web design", actual: msg, status: { not: "FALSE_POSITIVE" }, title: { startsWith: "Figma compare" } },
        });
        if (existingIssue) {
          await db.issue.update({
            where: { id: existingIssue.id },
            data: {
              title,
              reasoning: "The web run finished, but Figma compare could not finish. The web run itself stays Done.",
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
              surface: "Web design",
              expected: "Web pages pair with Figma frames so design differences can be reported",
              actual: msg,
              steps: ["Open this run", "Check Setup → Figma link and the web URL / stub setting"],
              evidence: { type: "design", figma: null, app: null, diff: null, frame: null, figmaLink: null, rows: [] },
              confidence: 90,
              reasoning: "The web run finished, but Figma compare could not finish. The web run itself stays Done.",
            },
          });
        }
      } catch (issueErr) {
        console.error("[run-web-design] could not save compare issue", issueErr);
      }
    } else {
      await note(`Failed: ${msg}`, { status: "FAILED", error: msg, finishedAt: new Date() });
    }
  }
}

/** Render each Figma frame as HTML, open in Chromium, capture DOM + screenshot — 1:1 pairs. */
async function buildStubPairs(
  frames: FigmaFrame[],
  dir: string,
  note: (line: string, data?: Prisma.RunUpdateInput) => Promise<void>,
): Promise<Pair[]> {
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({ viewport: STUB_VIEWPORT, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    const pairs: Pair[] = [];
    for (const [i, frame] of frames.entries()) {
      const tag = String(i + 1).padStart(2, "0");
      // No sibling nav — sticky frame links would pollute DOM text matching against Figma.
      const html = renderFrameHtml(frame);
      const htmlFile = path.join(dir, `stub-${tag}.html`);
      const shotFile = `stub-${tag}.png`;
      const domFile = `stub-${tag}.json`;
      await writeFile(htmlFile, html);
      await page.goto(pathToFileURL(htmlFile).href, { waitUntil: "load", timeout: 30_000 });
      const snap = (await page.evaluate(SNAPSHOT_JS)) as DomSnapshot;
      snap.url = `figma-stub://${frame.id}`;
      snap.title = frame.name;
      snap.heading = frame.name;
      await page.screenshot({ path: path.join(dir, shotFile), fullPage: true });
      await writeFile(path.join(dir, domFile), JSON.stringify(snap));
      const step: WebStep = {
        n: i + 1,
        file: shotFile,
        dom: domFile,
        action: `Figma stub · ${frame.name}`,
        screen: frame.name || `Frame ${i + 1}`,
        url: snap.url,
        width: snap.width || STUB_VIEWPORT.width,
        loadMs: null,
        loggedIn: false,
        status: 200,
      };
      // snap is already in memory; design loop expects snap on the pair (not re-read from web run)
      pairs.push({ step, snap, frame, score: 1 });
      await note(`Stub page "${step.screen}" ↔ Figma "${frame.name}" · 100% match (built from frame text)`);
    }
    return pairs;
  } finally {
    await browser.close();
  }
}

const round1 = (v: number) => Math.round(v * 10) / 10;
const rectOf = (b: [number, number, number, number]): Rect => ({ x1: b[0], y1: b[1], x2: b[2], y2: b[3] });
const scaleRect = (b: { x: number; y: number; w: number; h: number }, s: number): Rect => ({ x1: b.x * s, y1: b.y * s, x2: (b.x + b.w) * s, y2: (b.y + b.h) * s });
const union = (ts: DomText[]): [number, number, number, number] => [
  Math.min(...ts.map((t) => t.b[0])),
  Math.min(...ts.map((t) => t.b[1])),
  Math.max(...ts.map((t) => t.b[2])),
  Math.max(...ts.map((t) => t.b[3])),
];
const sameFont = (a: string, b: string) => {
  const n = (x: string) => x.toLowerCase().replace(/[^a-z]/g, "");
  return n(a).includes(n(b)) || n(b).includes(n(a));
};
function dist(a: string, b: string) {
  const p = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const [x, y] = [p(a), p(b)];
  return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
}
