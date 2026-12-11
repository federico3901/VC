import { NextResponse } from "next/server";
import { getUser } from "@/lib/server/accounts";
import { pkceMatches, sha256 } from "@/lib/server/crypto";
import { consumeCode, consumeRefresh, getConnection, getTokenClient, issueTokens, type AiClient } from "@/lib/server/oauth";
import { preflight } from "@/lib/server/oauth-metadata";
import { appOrigin, CORS, isOurResource, rateLimited } from "@/lib/server/origin";
import { safeEqual } from "@/lib/auth";

export const dynamic = "force-dynamic";
export const OPTIONS = preflight;

const HEADERS = { ...CORS, "Cache-Control": "no-store", Pragma: "no-cache" };
const fail = (error: string, description: string, status = 400) =>
  NextResponse.json({ error, error_description: description }, { status, headers: HEADERS });

async function readParams(req: Request): Promise<URLSearchParams> {
  const type = req.headers.get("content-type") ?? "";
  const text = (await req.text()).slice(0, 20_000);
  if (type.includes("application/json")) {
    try {
      const obj = JSON.parse(text) as Record<string, unknown>;
      return new URLSearchParams(Object.entries(obj).filter(([, v]) => typeof v === "string") as [string, string][]);
    } catch {
      return new URLSearchParams();
    }
  }
  return new URLSearchParams(text);
}

/** Client authentication: HTTP Basic or client_id (+ client_secret) in the body. */
async function authenticate(req: Request, p: URLSearchParams): Promise<AiClient | NextResponse> {
  let id = p.get("client_id") ?? "";
  let secret = p.get("client_secret");
  const basic = req.headers.get("authorization");
  if (basic?.toLowerCase().startsWith("basic ")) {
    try {
      const [u, s] = Buffer.from(basic.slice(6), "base64").toString().split(":");
      id = decodeURIComponent(u);
      secret = decodeURIComponent(s ?? "");
    } catch {
      return fail("invalid_client", "Malformed Basic credentials", 401);
    }
  }
  const client = await getTokenClient(id);
  if (!client) return fail("invalid_client", "Unknown client", 401);
  if (client.secret_hash && !(secret && safeEqual(sha256(secret), client.secret_hash)))
    return fail("invalid_client", "Wrong client secret", 401);
  return client;
}

// Token endpoint: exchanges an authorization code (with PKCE) or a refresh token for new tokens.
export async function POST(req: Request) {
  if (rateLimited(req, "token", 60)) return fail("slow_down", "Too many requests", 429);
  try {
    const p = await readParams(req);
    const client = await authenticate(req, p);
    if (client instanceof NextResponse) return client;
    const grant = p.get("grant_type");

    let connectionId: string;
    if (grant === "authorization_code") {
      const row = await consumeCode(p.get("code") ?? "");
      if (!row || row.data.client_id !== client.client_id) return fail("invalid_grant", "The code is invalid, expired or already used.");
      if ((p.get("redirect_uri") ?? row.data.redirect_uri) !== row.data.redirect_uri) return fail("invalid_grant", "redirect_uri does not match.");
      if (!pkceMatches(p.get("code_verifier") ?? "", row.data.code_challenge)) return fail("invalid_grant", "PKCE verification failed.");
      if (!isOurResource(p.get("resource"), appOrigin(req))) return fail("invalid_target", "Unknown resource.");
      if (row.data.sv) {
        // Approved from a session that has since been signed out everywhere: refused.
        const c = await getConnection(row.connection_id);
        const approver = c ? await getUser(c.user_id, true) : null;
        if (!approver || String(approver.session_version) !== row.data.sv)
          return fail("invalid_grant", "The sign-in that approved this app has ended. Connect again.");
      }
      connectionId = row.connection_id;
    } else if (grant === "refresh_token") {
      const row = await consumeRefresh(p.get("refresh_token") ?? "");
      if (!row || row.data.client_id !== client.client_id) return fail("invalid_grant", "The refresh token is invalid, expired or already used.");
      connectionId = row.connection_id;
    } else {
      return fail("unsupported_grant_type", "Use authorization_code or refresh_token.");
    }

    const connection = await getConnection(connectionId);
    const user = connection && !connection.revoked_at ? await getUser(connection.user_id) : null;
    if (!connection || connection.revoked_at || !user || user.disabled) return fail("invalid_grant", "This connection was revoked in Settings.");

    const t = await issueTokens(connection.id, client.client_id);
    return NextResponse.json(
      { access_token: t.access, token_type: "Bearer", expires_in: t.expiresIn, refresh_token: t.refresh, scope: connection.scope },
      { headers: HEADERS },
    );
  } catch (e) {
    return fail("server_error", (e as Error).message, 500);
  }
}
