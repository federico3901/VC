import { NextResponse, type NextRequest } from "next/server";
import { appPassword, readSessionCookie, SESSION_COOKIE, sessionSecret } from "@/lib/auth";

// Every page and API route requires a signed-in session (team password or personal account),
// except the login page and the endpoints AI clients such as Claude call with their own
// credentials: OAuth discovery/registration/token and the MCP endpoint, which checks its bearer
// token itself. With no APP_PASSWORD set: open in development; in production only personal
// accounts can sign in (so the team password can be removed once accounts are set up).
// The cookie signature is checked here; whether the account is still active is checked by each
// API route (lib/server/session.ts).
const PUBLIC = new Set([
  "/login",
  "/api/login",
  "/api/mcp",
  "/oauth/register",
  "/oauth/token",
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/api/mcp",
  "/.well-known/oauth-authorization-server",
]);

export async function middleware(req: NextRequest) {
  const { pathname, search } = req.nextUrl;
  if (PUBLIC.has(pathname)) return NextResponse.next();

  if (!appPassword()) {
    if (process.env.NODE_ENV !== "production") return NextResponse.next();
    // Without a team password only personal accounts can sign in, which needs a server secret.
    if (!sessionSecret()) return new NextResponse("APP_PASSWORD is not set. Add it to the environment variables and redeploy.", { status: 503 });
  }

  if (await readSessionCookie(req.cookies.get(SESSION_COOKIE)?.value)) return NextResponse.next();

  if (pathname.startsWith("/api/")) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const url = req.nextUrl.clone();
  url.pathname = "/login";
  url.search = `?next=${encodeURIComponent(pathname + search)}`;
  return NextResponse.redirect(url);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
