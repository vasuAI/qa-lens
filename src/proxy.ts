import { NextResponse, type NextRequest } from "next/server";

// Fast, optimistic check only: no session cookie → sign-in page (or 401 for API calls).
// The real check (valid, unexpired session and role) happens in every page, action and route handler.
const PUBLIC = [/^\/login$/, /^\/setup$/, /^\/api\/demo(\/|$)/];

export function proxy(req: NextRequest) {
  const { pathname, search } = req.nextUrl;
  if (PUBLIC.some((r) => r.test(pathname)) || req.cookies.has("qa_session")) return NextResponse.next();
  if (pathname.startsWith("/api/")) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  const url = new URL("/login", req.url);
  if (pathname !== "/") url.searchParams.set("next", pathname + search);
  return NextResponse.redirect(url);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
