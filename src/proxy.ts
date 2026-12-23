import { NextResponse, type NextRequest } from "next/server";

// Fast, optimistic check only: no session cookie → sign-in page (or 401 for API calls).
// The real check (valid, unexpired session and role) happens in every page, action and route handler.
// /api/ci checks its own token (QA_LENS_CI_TOKEN); CI has no session cookie.
const PUBLIC = [/^\/login$/, /^\/setup$/, /^\/api\/demo(\/|$)/, /^\/api\/figma-stub(\/|$)/, /^\/api\/ci\/load-runs(\/[^/]+)?$/];

export function proxy(req: NextRequest) {
  const { pathname, search } = req.nextUrl;
  if (PUBLIC.some((r) => r.test(pathname)) || req.cookies.has("qa_session")) return NextResponse.next();
  if (pathname.startsWith("/api/")) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  const url = new URL("/login", req.url);
  if (pathname !== "/") url.searchParams.set("next", pathname + search);
  return NextResponse.redirect(url);
}

export const config = {
  // Next's own requests (/_next/: assets and the dev hot-reload socket) never need a session.
  // Build uploads (APK, iOS zip) skip the proxy: a proxy buffers request bodies (10 MB by default), which
  // would cut large builds short. Those routes check the session and role themselves (apiUser("QA")).
  matcher: ["/((?!_next/|favicon.ico|api/modules/[^/]+/(?:apk|ios)$).*)"],
};
