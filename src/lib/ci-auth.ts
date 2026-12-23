import { timingSafeEqual } from "node:crypto";

/**
 * CI calls carry `Authorization: Bearer <QA_LENS_CI_TOKEN>`. Without that env variable CI access is off.
 * Returns a Response to send back when the call is not allowed, else null.
 */
export function ciDenied(req: Request): Response | null {
  const token = process.env.QA_LENS_CI_TOKEN ?? "";
  if (token.length < 24) return Response.json({ error: "CI access is off: set QA_LENS_CI_TOKEN (24 characters or more) on the QA Lens server." }, { status: 403 });
  const sent = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const a = Buffer.from(sent);
  const b = Buffer.from(token);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return Response.json({ error: "Wrong or missing CI token." }, { status: 401 });
  return null;
}
