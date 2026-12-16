/**
 * Throwaway HTML pages built from Figma frame text/layout so web design compare
 * works for any project without a checked-in copy map (e.g. cwc-web/src/copy.js).
 */
import type { FigmaFrame, FigmaText } from "./figma";

export function framePathId(id: string) {
  return id.replace(/:/g, "-");
}

export function parseFramePathId(id: string) {
  return id.replace(/-/g, ":");
}

export function isFigmaStubUrl(url: string) {
  return /\/api\/figma-stub\//i.test(url);
}

export function figmaStubBasePath(moduleId: string) {
  return `/api/figma-stub/${moduleId}`;
}

function esc(s: string) {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function textStyle(t: FigmaText) {
  const parts = [
    `position:absolute`,
    `left:${Math.round(t.box.x)}px`,
    `top:${Math.round(t.box.y)}px`,
    `width:${Math.max(1, Math.round(t.box.w))}px`,
    `font-family:${JSON.stringify(t.font || "sans-serif")}`,
    `font-size:${t.size || 14}px`,
    `font-weight:${t.weight || 400}`,
    `line-height:${t.lineHeight || Math.round((t.size || 14) * 1.2)}px`,
    `color:${t.color || "#111"}`,
    `white-space:pre-wrap`,
    `word-break:break-word`,
  ];
  return parts.join(";");
}

function containerHtml(t: FigmaText) {
  const c = t.container;
  if (!c) return "";
  const fill = c.fill || "transparent";
  const stroke = c.stroke ? `border:1px solid ${c.stroke};` : "";
  return `<div aria-hidden="true" style="position:absolute;left:${Math.round(c.box.x)}px;top:${Math.round(c.box.y)}px;width:${Math.round(c.box.w)}px;height:${Math.round(c.box.h)}px;background:${fill};border-radius:${c.radius || 0}px;${stroke}"></div>`;
}

/** One frame as a positioned page (Figma units). Optional nav links to sibling frames. */
export function renderFrameHtml(
  frame: FigmaFrame,
  opts: { moduleId?: string; siblings?: { id: string; name: string }[]; portalOrigin?: string } = {},
) {
  const base = opts.moduleId ? figmaStubBasePath(opts.moduleId) : "";
  const boxes = new Map<string, FigmaText>();
  for (const t of frame.texts) {
    if (!t.container) continue;
    const key = `${t.container.box.x}|${t.container.box.y}|${t.container.box.w}|${t.container.box.h}`;
    if (!boxes.has(key)) boxes.set(key, t);
  }
  const layers = [
    ...[...boxes.values()].map(containerHtml),
    ...frame.texts
      .filter((t) => t.text.trim().length > 0)
      .map((t) => `<div style="${textStyle(t)}">${esc(t.text)}</div>`),
  ].join("\n");

  const nav =
    opts.siblings && opts.siblings.length > 1
      ? `<nav style="position:sticky;top:0;z-index:2;display:flex;flex-wrap:wrap;gap:8px;padding:8px 12px;background:#fff;border-bottom:1px solid #e5e7eb;font:13px/1.3 system-ui,sans-serif">
          <a href="${base}" style="color:#334155">All frames</a>
          ${opts.siblings
            .map(
              (s) =>
                `<a href="${base}/f/${framePathId(s.id)}" style="color:${s.id === frame.id ? "#0f172a;font-weight:600" : "#64748b"}">${esc(s.name || s.id)}</a>`,
            )
            .join("")}
        </nav>`
      : "";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(frame.name)} · Figma stub</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; background: #f8fafc; color: #0f172a; }
    .stage { position: relative; margin: 0 auto; background: #fff; overflow: hidden;
      width: ${Math.round(frame.width)}px; height: ${Math.round(frame.height)}px;
      box-shadow: 0 1px 3px rgb(15 23 42 / 12%); }
  </style>
</head>
<body data-figma-frame="${esc(frame.id)}" data-figma-name="${esc(frame.name)}">
  ${nav}
  <main class="stage">${layers}</main>
</body>
</html>`;
}

/** Index of all desktop frames for a module stub. */
export function renderStubIndex(moduleId: string, frames: FigmaFrame[], projectLabel = "Figma stub") {
  const base = figmaStubBasePath(moduleId);
  const links = frames
    .map(
      (f) =>
        `<li style="margin:8px 0"><a href="${base}/f/${framePathId(f.id)}" style="color:#0f172a;font-size:16px">${esc(f.name || f.id)}</a>
         <span style="color:#64748b;font-size:13px"> · ${Math.round(f.width)}×${Math.round(f.height)} · ${f.texts.length} texts</span></li>`,
    )
    .join("");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(projectLabel)}</title>
  <style>
    body { margin: 0; font: 15px/1.5 system-ui, sans-serif; color: #0f172a; background: #f8fafc; }
    main { max-width: 720px; margin: 48px auto; padding: 0 24px; }
    h1 { font-size: 24px; margin: 0 0 8px; }
    p { color: #64748b; margin: 0 0 24px; }
    ul { padding-left: 18px; }
  </style>
</head>
<body>
  <main>
    <h1>${esc(projectLabel)}</h1>
    <p>Throwaway pages built from this module&rsquo;s Figma desktop frames. The web agent and design compare use these so any project can pair without a checked-in copy file.</p>
    <ul>${links || "<li>No desktop frames found under the Figma link.</li>"}</ul>
  </main>
</body>
</html>`;
}
