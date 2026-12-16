import { db } from "@/lib/db";
import { cachedFrames } from "@/lib/figma-cache";
import { figmaStubBasePath, parseFramePathId, renderFrameHtml, renderStubIndex } from "@/lib/figma-stub";

function html(body: string, status = 200) {
  return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

export async function GET(req: Request, ctx: RouteContext<"/api/figma-stub/[moduleId]/[[...page]]">) {
  const { moduleId, page: parts = [] } = await ctx.params;
  const mod = await db.module.findUnique({ where: { id: moduleId }, select: { id: true, name: true, figmaUrl: true } });
  if (!mod) return html("<h1>Module not found</h1>", 404);
  if (!mod.figmaUrl.trim()) {
    return html(
      `<h1>No Figma link</h1><p>Add a Figma file or frame link in Setup → App &amp; design for <b>${mod.name}</b>.</p>`,
      400,
    );
  }

  let frames;
  try {
    ({ frames } = await cachedFrames(mod.figmaUrl, "web"));
  } catch (err) {
    return html(`<h1>Could not read Figma</h1><p>${(err as Error).message}</p>`, 502);
  }

  const path = parts.join("/");
  if (!path) return html(renderStubIndex(mod.id, frames, `${mod.name} · Figma stub`));

  const m = path.match(/^f\/([^/]+)$/);
  if (!m) return html(`<h1>Not found</h1><p><a href="${figmaStubBasePath(mod.id)}">Back to frames</a></p>`, 404);

  const frameId = parseFramePathId(m[1]);
  const frame = frames.find((f) => f.id === frameId || f.id === m[1]);
  if (!frame) return html(`<h1>Frame not found</h1><p><a href="${figmaStubBasePath(mod.id)}">Back to frames</a></p>`, 404);

  const siblings = frames.map((f) => ({ id: f.id, name: f.name }));
  const origin = new URL(req.url).origin;
  return html(renderFrameHtml(frame, { moduleId: mod.id, siblings, portalOrigin: origin }));
}
