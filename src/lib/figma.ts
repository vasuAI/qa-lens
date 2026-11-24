/** Minimal Figma REST client: reads phone-sized frames, their text layers and rendered images. */

const API = "https://api.figma.com/v1";

export type FigmaText = {
  text: string;
  font: string;
  size: number; // px in the frame (≈ dp/pt)
  weight: number;
  lineHeight: number;
  color: string | null; // #rrggbb
  box: { x: number; y: number; w: number; h: number }; // relative to the frame
  // Nearest enclosing layer that draws something (button, field, card), when there is one
  container?: { box: { x: number; y: number; w: number; h: number }; fill: string | null; stroke: string | null; radius: number } | null;
};
export type FrameKind = "phone" | "web";
export type FigmaFrame = { id: string; name: string; width: number; height: number; texts: FigmaText[] };

export function parseFigmaUrl(url: string) {
  const m = url.match(/figma\.com\/(?:design|file|proto)\/([a-zA-Z0-9]+)/);
  if (!m) throw new Error("Not a Figma file link.");
  const node = new URL(url).searchParams.get("node-id");
  return { fileKey: m[1], nodeId: node ? node.replace(/-/g, ":") : null };
}

export const frameLink = (fileKey: string, id: string) => `https://www.figma.com/design/${fileKey}/?node-id=${id.replace(/:/g, "-")}`;

function token() {
  const t = process.env.FIGMA_TOKEN;
  if (!t) throw new Error("FIGMA_TOKEN is not set in .env (Figma > Settings > Security > Personal access tokens).");
  return t;
}

async function get<T>(path: string): Promise<T> {
  const res = await fetch(`${API}${path}`, { headers: { "X-Figma-Token": token() }, signal: AbortSignal.timeout(120_000) });
  if (res.status === 403) throw new Error("Figma refused the token (403). Check the token and that it can read this file.");
  if (res.status === 404) throw new Error("Figma file or frame not found (404). Check the link.");
  if (res.status === 429) throw new Error("Figma rate limit hit (429). Try again in a minute.");
  if (!res.ok) throw new Error(`Figma API error ${res.status}`);
  return (await res.json()) as T;
}

type Node = {
  id: string;
  name: string;
  type: string;
  visible?: boolean;
  characters?: string;
  style?: { fontFamily?: string; fontSize?: number; fontWeight?: number; lineHeightPx?: number };
  fills?: { type: string; visible?: boolean; opacity?: number; color?: { r: number; g: number; b: number; a?: number } }[];
  strokes?: { type: string; visible?: boolean; color?: { r: number; g: number; b: number; a?: number } }[];
  strokeWeight?: number;
  cornerRadius?: number;
  rectangleCornerRadii?: number[];
  absoluteBoundingBox?: { x: number; y: number; width: number; height: number } | null;
  children?: Node[];
};

const isScreenFrame = (n: Node, kind: FrameKind) => {
  if (!["FRAME", "COMPONENT", "INSTANCE"].includes(n.type) || !n.absoluteBoundingBox) return false;
  const { width, height } = n.absoluteBoundingBox;
  return kind === "phone" ? width >= 320 && width <= 480 && height >= 560 : width >= 1024 && width <= 2560 && height >= 600;
};

/** All screen frames of one kind under the linked node (or the whole file when the link has no node-id). */
export async function fetchFrames(url: string, kind: FrameKind = "phone"): Promise<{ fileKey: string; frames: FigmaFrame[] }> {
  const { fileKey, nodeId } = parseFigmaUrl(url);
  let roots: Node[];
  if (nodeId) {
    const data = await get<{ nodes: Record<string, { document: Node } | null> }>(`/files/${fileKey}/nodes?ids=${encodeURIComponent(nodeId)}`);
    const doc = data.nodes[nodeId]?.document;
    if (!doc) throw new Error("Figma frame from the link was not found.");
    roots = [doc];
  } else {
    const data = await get<{ document: Node }>(`/files/${fileKey}`);
    roots = data.document.children ?? [];
  }

  const frames: FigmaFrame[] = [];
  const walk = (n: Node) => {
    if (n.visible === false) return;
    if (isScreenFrame(n, kind)) {
      frames.push(toFrame(n));
      return; // do not look for frames inside a screen
    }
    n.children?.forEach(walk);
  };
  roots.forEach(walk);
  return { fileKey, frames };
}

function toFrame(f: Node): FigmaFrame {
  const fb = f.absoluteBoundingBox!;
  const rel = (b: { x: number; y: number; width: number; height: number }) => ({ x: b.x - fb.x, y: b.y - fb.y, w: b.width, h: b.height });
  const texts: FigmaText[] = [];
  const walk = (n: Node, boxes: Node[]) => {
    if (n.visible === false) return;
    if (n.type === "TEXT" && n.characters?.trim() && n.absoluteBoundingBox) {
      const b = n.absoluteBoundingBox;
      const fill = solid(n.fills);
      const c = boxes.at(-1);
      texts.push({
        text: n.characters.trim(),
        font: n.style?.fontFamily ?? "",
        size: n.style?.fontSize ?? 0,
        weight: n.style?.fontWeight ?? 400,
        lineHeight: n.style?.lineHeightPx ?? (n.style?.fontSize ?? 0) * 1.2,
        color: fill,
        box: rel(b),
        container: c
          ? {
              box: rel(c.absoluteBoundingBox!),
              fill: solid(c.fills),
              stroke: c.strokeWeight ? solid(c.strokes) : null,
              radius: c.cornerRadius ?? c.rectangleCornerRadii?.[0] ?? 0,
            }
          : null,
      });
      return;
    }
    // A layer that draws a fill or border and is smaller than a page section is the text's box.
    const ab = n.absoluteBoundingBox;
    const draws = !!ab && (!!solid(n.fills) || (!!n.strokeWeight && !!solid(n.strokes)));
    const small = !!ab && ab.width < fb.width * 0.9 && ab.height < fb.height * 0.5;
    const next = draws && small && n.type !== "VECTOR" ? [...boxes, n] : boxes;
    // Shapes drawn behind a text are siblings, not parents: a RECTANGLE under the same group
    // that covers the text also counts as its box.
    const shapes = (n.children ?? []).filter((ch) => ch.type === "RECTANGLE" && ch.visible !== false && ch.absoluteBoundingBox && (solid(ch.fills) || (ch.strokeWeight && solid(ch.strokes))));
    for (const ch of n.children ?? []) {
      const tb = ch.absoluteBoundingBox;
      const behind = tb && ch.type === "TEXT" ? shapes.find((r) => covers(r.absoluteBoundingBox!, tb) && r.absoluteBoundingBox!.width < fb.width * 0.9) : undefined;
      walk(ch, behind ? [...next, behind] : next);
    }
  };
  f.children?.forEach((c) => walk(c, []));
  return { id: f.id, name: f.name, width: fb.width, height: fb.height, texts };
}

type Box = { x: number; y: number; width: number; height: number };
const covers = (a: Box, b: Box) => a.x <= b.x + 1 && a.y <= b.y + 1 && a.x + a.width >= b.x + b.width - 1 && a.y + a.height >= b.y + b.height - 1;
const solid = (paints?: Node["fills"]) => {
  const p = paints?.find((x) => x.type === "SOLID" && x.visible !== false && (x.opacity ?? 1) > 0.05 && (x.color?.a ?? 1) > 0.05);
  return p?.color ? hex(p.color) : null;
};

const hex = (c: { r: number; g: number; b: number }) =>
  `#${[c.r, c.g, c.b].map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("")}`;

/** Renders frames to PNG at `scale` and downloads them. */
export async function fetchFrameImages(fileKey: string, ids: string[], scale: number): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>();
  for (let i = 0; i < ids.length; i += 20) {
    const batch = ids.slice(i, i + 20);
    const data = await get<{ images: Record<string, string | null>; err?: string }>(
      `/images/${fileKey}?ids=${encodeURIComponent(batch.join(","))}&format=png&scale=${Math.min(4, Math.max(0.5, scale)).toFixed(2)}`,
    );
    for (const [id, link] of Object.entries(data.images)) {
      if (!link) continue;
      // Figma's image CDN sometimes drops connections; retry, then skip that one frame.
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const res = await fetch(link, { signal: AbortSignal.timeout(120_000) });
          if (res.ok) out.set(id, Buffer.from(await res.arrayBuffer()));
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 1500 * attempt));
        }
      }
    }
  }
  return out;
}
