/**
 * Element-level UI diff between a Figma render and an app screenshot of the same screen.
 *
 * Both images are measured the same way: starting next to a text that appears in both, scan the
 * pixels outwards to find the edges of the box around it (input, button, card). Comparing boxes
 * measured identically on both sides gives real numbers: "Password field is 76 tall, design says 52".
 */

export type Raw = { data: Buffer; width: number; height: number; channels: number };
export type Rect = { x1: number; y1: number; x2: number; y2: number };
export type Measured = { box: Rect; fill: string } | null;

export type Anchor = {
  label: string; // text shown in the element
  isInput: boolean;
  figText: Rect; // in shared pixel space (Figma rendered at the app's width)
  appText: Rect;
  singleLine: boolean;
  size?: number; // Figma font size
  sameText?: boolean; // identical string on both sides, so ink width is comparable
};

export type ElementDiff = {
  label: string;
  kind: "field" | "button/box" | "text";
  rows: { property: string; design: string; app: string }[];
  figRect: Rect;
  appRect: Rect;
  score: number; // how big the difference is, for ordering
};
export type GapDiff = { above: string; below: string; design: number; app: number; figRect: Rect; appRect: Rect };

const EDGE = 12; // colour distance that counts as an edge (a 1px light border on white is ≈ 20)

function px(img: Raw, x: number, y: number): [number, number, number] {
  const o = (y * img.width + x) * img.channels;
  return [img.data[o], img.data[o + 1], img.data[o + 2]];
}
const dist = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const hex = (c: number[]) => `#${c.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
const inside = (img: Raw, x: number, y: number) => x >= 0 && y >= 0 && x < img.width && y < img.height;

/** Walk from (x,y) in direction (dx,dy); returns the last pixel before the colour changes. */
function scan(img: Raw, x: number, y: number, dx: number, dy: number, c0: number[]): number | null {
  for (let i = 1; ; i++) {
    const nx = x + dx * i;
    const ny = y + dy * i;
    if (!inside(img, nx, ny)) return null; // reached the image edge: no box
    if (dist(px(img, nx, ny), c0) > EDGE) return dx ? nx - dx : ny - dy;
  }
}

function boxFrom(img: Raw, sxIn: number, syIn: number, text: Rect, isInput = false): Measured {
  const sx = Math.round(sxIn); // Figma coordinates are scaled, so they arrive as decimals
  const sy = Math.round(syIn);
  if (!inside(img, sx, sy)) return null;
  const c0 = px(img, sx, sy);
  const top = scan(img, sx, sy, 0, -1, c0);
  const bottom = scan(img, sx, sy, 0, 1, c0);
  if (top === null || bottom === null) return null;
  // Measure the width on a row with no text or icons in the way: the seed row for input seeds and
  // seeds above the text, else halfway between the box top and the text top.
  // When the reported rect is the box itself (some inputs), the seed row is already clear of text.
  const rectIsBox = top >= text.y1 - 4 && bottom <= text.y2 + 4;
  let ys = sy;
  if (!rectIsBox && sy >= text.y1 - 2 && sy <= text.y2 + 2) {
    const gapAbove = text.y1 - top;
    if (gapAbove < 6) return null;
    ys = top + Math.max(2, Math.floor(gapAbove / 2));
  }
  const c1 = px(img, sx, ys);
  if (dist(c1, c0) > EDGE) return null;
  const left = scan(img, sx, ys, -1, 0, c0);
  const right = scan(img, sx, ys, 1, 0, c0);
  if (left === null || right === null) return null;
  const box = { x1: left, y1: top - 1, x2: right, y2: bottom + 1 };
  const h = box.y2 - box.y1;
  const w = box.x2 - box.x1;
  const th = text.y2 - text.y1;
  // An input's reported bounds can be a little larger or smaller than its drawn box; its centre must be inside.
  const cx = (text.x1 + text.x2) / 2;
  const cy = (text.y1 + text.y2) / 2;
  const contains = isInput
    ? box.x1 < cx && box.x2 > cx && box.y1 < cy && box.y2 > cy && box.y2 - box.y1 >= (text.y2 - text.y1) * 0.5
    : box.x1 <= text.x1 + 2 && box.x2 >= text.x2 - 2 && box.y1 <= text.y1 + 2 && box.y2 >= text.y2 - 2;
  // An input's own bounds can already be its bordered box, so it may be as tall as the "text".
  if (!contains || (!isInput && h < th * 1.3) || h > img.height * 0.2 || w < 40 || w < (text.x2 - text.x1) * 0.9) return null;
  // Full-width sheets/backgrounds are not elements.
  if (box.x1 < img.width * 0.015 && box.x2 > img.width * 0.985) return null;
  return { box, fill: hex(c0) };
}

/** Smallest box around a text, trying seed points on each side of it. */
export function measure(img: Raw, t: Rect, isInput = false): Measured {
  const cy = Math.round((t.y1 + t.y2) / 2);
  const cx = Math.round((t.x1 + t.x2) / 2);
  const seeds: [number, number][] = [
    // inside an input whose bounds are the box itself: just below its top edge, mid-width (clear of text and corners)
    ...(isInput ? ([[cx, t.y1 + 16], [cx, t.y1 + 24], [cx, t.y2 - 16]] as [number, number][]) : []),
    [t.x1 - 6, cy],
    [t.x1 + 4, t.y1 - 4],
    [cx, t.y1 - 5],
    [t.x2 + 6, cy],
    [cx, t.y2 + 5],
  ];
  let best: Measured = null;
  for (const [x, y] of seeds) {
    const m = boxFrom(img, x, y, t, isInput);
    if (m && (!best || area(m.box) < area(best.box))) best = m;
  }
  return best;
}
const area = (r: Rect) => (r.x2 - r.x1) * (r.y2 - r.y1);

export type Ink = { box: Rect; color: string; colors: string[]; density: number };

/**
 * The "ink" of a text: the tight box around its glyph pixels, their colour, and how much of that
 * box is filled (heavier fonts fill more). Measured the same way on both images.
 */
export function ink(img: Raw, r: Rect, exclude?: Rect): Ink | null {
  const x1 = Math.max(0, Math.round(r.x1) - 2);
  const y1 = Math.max(0, Math.round(r.y1) - 2);
  const x2 = Math.min(img.width - 1, Math.round(r.x2) + 2);
  const y2 = Math.min(img.height - 1, Math.round(r.y2) + 2);
  if (x2 - x1 < 4 || y2 - y1 < 4) return null;
  // background = most common colour on the rectangle's border
  const counts = new Map<number, number>();
  const key = (c: number[]) => ((c[0] >> 3) << 10) | ((c[1] >> 3) << 5) | (c[2] >> 3);
  for (let x = x1; x <= x2; x++) for (const y of [y1, y2]) counts.set(key(px(img, x, y)), (counts.get(key(px(img, x, y))) ?? 0) + 1);
  for (let y = y1; y <= y2; y++) for (const x of [x1, x2]) counts.set(key(px(img, x, y)), (counts.get(key(px(img, x, y))) ?? 0) + 1);
  const bgKey = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
  const bg = [((bgKey >> 10) & 31) << 3, ((bgKey >> 5) & 31) << 3, (bgKey & 31) << 3];
  let bx1 = Infinity, by1 = Infinity, bx2 = -1, by2 = -1, n = 0;
  const strong: number[][] = [];
  for (let y = y1; y <= y2; y++) {
    for (let x = x1; x <= x2; x++) {
      if (exclude && x >= exclude.x1 && x <= exclude.x2 && y >= exclude.y1 && y <= exclude.y2) continue;
      const c = px(img, x, y);
      const dd = dist(c, bg);
      if (dd < 60) continue;
      n++;
      if (x < bx1) bx1 = x;
      if (x > bx2) bx2 = x;
      if (y < by1) by1 = y;
      if (y > by2) by2 = y;
      if (dd > 90) strong.push(c);
    }
  }
  if (n < 6 || bx2 < 0 || !strong.length) return null;
  // glyph colour: the most common colour among clearly-inked pixels (skips anti-aliased edges)
  const cc = new Map<number, { n: number; c: number[] }>();
  for (const c of strong) {
    const k = key(c);
    const e = cc.get(k);
    if (e) e.n++;
    else cc.set(k, { n: 1, c });
  }
  const ranked = [...cc.values()].sort((a, b) => b.n - a.n);
  const color = ranked[0].c;
  // a second, clearly different colour used for a good share of the text ("Forgot" purple + "Password" dark)
  // Edge pixels of a glyph are a blend of the text colour and the background; those are not a second colour.
  const isBlend = (c: number[]) => {
    const v = [color[0] - bg[0], color[1] - bg[1], color[2] - bg[2]];
    const w = [c[0] - bg[0], c[1] - bg[1], c[2] - bg[2]];
    const len = v[0] * v[0] + v[1] * v[1] + v[2] * v[2] || 1;
    const t = Math.max(0, Math.min(1, (v[0] * w[0] + v[1] * w[1] + v[2] * w[2]) / len));
    return dist(c, [bg[0] + v[0] * t, bg[1] + v[1] * t, bg[2] + v[2] * t]) < 24;
  };
  const second = ranked.find((e) => dist(e.c, color) > 60 && e.n >= ranked[0].n * 0.25 && !isBlend(e.c));
  const box = { x1: bx1, y1: by1, x2: bx2 + 1, y2: by2 + 1 };
  return { box, color: hex(color), colors: second ? [hex(color), hex(second.c)] : [hex(color)], density: n / area(box) };
}

/** Where the top image/header ends: first big dark-to-light change down the middle column. */
function headerEdge(img: Raw, xFrac: number): number | null {
  const x = Math.round(img.width * xFrac);
  const lum = (c: number[]) => 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2];
  // The sheet is a long solid light run; white line-art, logos and titles are short.
  const run = Math.round(img.height * 0.03);
  for (let y = Math.round(img.height * 0.08); y < img.height * 0.6; y++) {
    if (lum(px(img, x, y - 3)) >= 140) continue;
    let ok = true;
    for (let k = 0; k < run && ok; k += 2) ok = lum(px(img, x, y + k)) > 215;
    if (ok) return y;
  }
  return null;
}

/**
 * Compare anchors (texts found on both screens). `scale` converts shared pixels to design units
 * (Figma px), so numbers in the report match what the designer sees in Figma.
 */
export function compareElements(fig: Raw, app: Raw, anchors: Anchor[], scale: number) {
  const d = (v: number) => Math.round(v / scale);
  const elements: ElementDiff[] = [];
  type Placed = { label: string; fig: Rect; app: Rect; boxed: boolean };
  const placed: Placed[] = [];
  // Fields are named by the design label right above them ("Password"), not their placeholder.
  const nameOf = (a: Anchor, box: Rect) => {
    if (!a.isInput) return a.label;
    const above = anchors.find(
      (o) => !o.isInput && o.figText.y2 <= box.y1 + 2 && box.y1 - o.figText.y2 < 40 * scale && o.figText.x1 < box.x2 && o.figText.x2 > box.x1,
    );
    return above ? `${above.label} field` : `${a.label} field`;
  };

  for (const a of anchors) {
    const fm = measure(fig, a.figText, a.isInput);
    const am = measure(app, a.appText, a.isInput);
    const rows: ElementDiff["rows"] = [];
    let score = 0;

    if (fm && am) {
      const [fw, fh, aw, ah] = [fm.box.x2 - fm.box.x1, fm.box.y2 - fm.box.y1, am.box.x2 - am.box.x1, am.box.y2 - am.box.y1];
      if (Math.abs(d(ah) - d(fh)) >= 4 && Math.abs(ah - fh) / fh >= 0.08) {
        rows.push({ property: "Height", design: `${d(fh)}`, app: `${d(ah)}` });
        score += Math.abs(ah - fh) / fh;
      }
      if (Math.abs(d(aw) - d(fw)) >= 6 && Math.abs(aw - fw) / fw >= 0.025) {
        rows.push({ property: "Width", design: `${d(fw)}`, app: `${d(aw)}` });
        score += Math.abs(aw - fw) / fw;
      }
      if (Math.abs(d(am.box.x1) - d(fm.box.x1)) >= 6) {
        rows.push({ property: "Left margin", design: `${d(fm.box.x1)}`, app: `${d(am.box.x1)}` });
        score += 0.1;
      }
      const cd = dist(parse(fm.fill), parse(am.fill));
      if (cd > 20) {
        rows.push({ property: "Background colour", design: fm.fill, app: am.fill });
        score += cd / 200;
      }
      placed.push({ label: nameOf(a, fm.box), fig: fm.box, app: am.box, boxed: true });
    }
    // one side boxed and the other not: the two rectangles mean different things, so no gap check

    // text: colour, size and weight from the glyph pixels (placeholders inside inputs included)
    const fi = ink(fig, a.figText);
    const ai = ink(app, a.appText);
    if (fi && ai) {
      // every design colour must have a close match in the app text (and the other way round)
      const near = (c: string, list: string[]) => Math.min(...list.map((o) => dist(parse(c), parse(o))));
      const worst = Math.max(...fi.colors.map((c) => near(c, ai.colors)), ...ai.colors.map((c) => near(c, fi.colors)));
      if (worst > 45) {
        rows.push({ property: a.isInput ? "Placeholder colour" : "Text colour", design: fi.colors.join(" + "), app: ai.colors.join(" + ") });
        score += worst / 300;
      }
      if (a.sameText && a.singleLine) {
        const fw = fi.box.x2 - fi.box.x1;
        const aw = ai.box.x2 - ai.box.x1;
        const r = aw / fw;
        if (Math.abs(r - 1) >= 0.08 && Math.abs(d(aw) - d(fw)) >= 4) {
          const est = a.size ? Math.round(a.size * r * 2) / 2 : null;
          rows.push({
            property: a.isInput ? "Placeholder size" : "Text size",
            design: a.size ? `${a.size}` : `${d(fw)} wide`,
            app: est ? `≈${est}` : `${d(aw)} wide`,
          });
          score += Math.abs(r - 1);
        }
        const dr = ai.density / fi.density;
        if (dr >= 1.4 || dr <= 0.7) {
          rows.push({ property: "Font weight", design: "as Figma", app: dr > 1 ? "bolder" : "lighter" });
          score += 0.1;
        }
      }
      if (!fm && !am && !a.isInput) {
        // plain text: place it by its glyphs, which are comparable on both sides
        placed.push({ label: `"${a.label}"`, fig: fi.box, app: ai.box, boxed: false });
      }
    }

    // icons inside a box (eye icon, chevrons): ink in the box outside the text
    if (fm && am) {
      const pad = (r: Rect, p: number) => ({ x1: r.x1 - p, y1: r.y1 - p, x2: r.x2 + p, y2: r.y2 + p });
      const inner = (b: Rect) => ({ x1: b.x1 + 6, y1: b.y1 + 6, x2: b.x2 - 6, y2: b.y2 - 6 });
      const fIcon = ink(fig, inner(fm.box), pad(fi?.box ?? a.figText, 8));
      const aIcon = ink(app, inner(am.box), pad(ai?.box ?? a.appText, 8));
      if (fIcon && aIcon) {
        const [fw, fh] = [fIcon.box.x2 - fIcon.box.x1, fIcon.box.y2 - fIcon.box.y1];
        const [aw, ah] = [aIcon.box.x2 - aIcon.box.x1, aIcon.box.y2 - aIcon.box.y1];
        if (Math.abs(d(aw) - d(fw)) >= 3 && Math.abs(aw - fw) / fw >= 0.15) {
          rows.push({ property: "Icon size", design: `${d(fw)}×${d(fh)}`, app: `${d(aw)}×${d(ah)}` });
          score += Math.abs(aw - fw) / fw;
        }
      }
    }

    if (rows.length) {
      elements.push({
        label: nameOf(a, fm?.box ?? a.figText),
        kind: a.isInput ? "field" : fm && am ? "button/box" : "text",
        rows,
        figRect: fm?.box ?? a.figText,
        appRect: am?.box ?? a.appText,
        score,
      });
    }
  }

  // vertical gaps between neighbouring elements, in design order
  const gaps: GapDiff[] = [];
  const sorted = placed.sort((p, q) => p.fig.y1 - q.fig.y1);
  for (let i = 1; i < sorted.length; i++) {
    const [p, q] = [sorted[i - 1], sorted[i]];
    if (q.fig.y1 < p.fig.y2 || q.app.y1 < p.app.y2) continue; // side by side or overlapping
    const fg = q.fig.y1 - p.fig.y2;
    // Elements pinned to the bottom move down on a taller phone; remove that from the gap.
    const low = (r: Rect, img: Raw) => r.y1 > img.height * 0.7;
    // only when the lower element is pinned and the upper one is not (both pinned move together)
    const pinned = low(q.fig, fig) && low(q.app, app) && !(low(p.fig, fig) && low(p.app, app));
    const ag = q.app.y1 - p.app.y2 - (pinned ? app.height - fig.height : 0);
    if (Math.abs(d(ag) - d(fg)) >= 6 && Math.abs(ag - fg) / Math.max(fg, 1) >= 0.2) {
      gaps.push({
        above: p.label,
        below: q.label,
        design: d(fg),
        app: d(ag),
        figRect: { x1: Math.min(p.fig.x1, q.fig.x1), y1: p.fig.y2, x2: Math.max(p.fig.x2, q.fig.x2), y2: q.fig.y1 },
        appRect: { x1: Math.min(p.app.x1, q.app.x1), y1: p.app.y2, x2: Math.max(p.app.x2, q.app.x2), y2: q.app.y1 },
      });
    }
  }
  // screen level: header height, the shape of its bottom edge, space under the last element
  const screen: ElementDiff[] = [];
  const fh = headerEdge(fig, 0.5);
  const ah = headerEdge(app, 0.5);
  if (fh && ah) {
    const full = (y: number, img: Raw) => ({ x1: 0, y1: 0, x2: img.width - 1, y2: y });
    if (Math.abs(d(ah) - d(fh)) >= 8) {
      screen.push({ label: "Top header/image area", kind: "button/box", rows: [{ property: "Height", design: `${d(fh)}`, app: `${d(ah)}` }], figRect: full(fh, fig), appRect: full(ah, app), score: 0.3 });
    }
  }
  const last = [...placed].sort((p, q) => q.fig.y2 - p.fig.y2)[0];
  if (last && last.fig.y2 > fig.height * 0.8 && last.app.y2 > app.height * 0.8) {
    const fb = fig.height - last.fig.y2;
    const ab = app.height - last.app.y2;
    if (Math.abs(d(ab) - d(fb)) >= 8 && Math.abs(ab - fb) / Math.max(fb, 1) >= 0.2) {
      gaps.push({
        above: last.label,
        below: "screen bottom",
        design: d(fb),
        app: d(ab),
        figRect: { x1: last.fig.x1, y1: last.fig.y2, x2: last.fig.x2, y2: fig.height - 1 },
        appRect: { x1: last.app.x1, y1: last.app.y2, x2: last.app.x2, y2: app.height - 1 },
      });
    }
  }
  return { elements: [...screen, ...elements.sort((a, b) => b.score - a.score)], gaps };
}

const parse = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
