import { NextResponse } from "next/server";
import { registerClient, validRedirectUri } from "@/lib/server/oauth";
import { preflight } from "@/lib/server/oauth-metadata";
import { CORS, rateLimited } from "@/lib/server/origin";
import { schemaStatus } from "@/lib/server/schema";
import { pg } from "@/lib/supabase";

export const dynamic = "force-dynamic";
export const OPTIONS = preflight;

const fail = (description: string, error = "invalid_client_metadata", status = 400) =>
  NextResponse.json({ error, error_description: description }, { status, headers: CORS });

// Dynamic client registration (RFC 7591): an AI app such as Claude registers itself before the
// first sign-in. Registering grants nothing: a team member still has to sign in and approve it.
export async function POST(req: Request) {
  if (rateLimited(req, "register", 20)) return fail("Too many registrations, try again in a minute.", "slow_down", 429);
  if (!(await schemaStatus()).v2) return fail("AI connections are not set up yet on this app (Settings → Team).", "invalid_request", 503);
  const text = await req.text();
  if (text.length > 20_000) return fail("Request too large");
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text);
  } catch {
    return fail("Body must be JSON");
  }
  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every(validRedirectUri))
    return fail("redirect_uris must be 1–10 https URLs (or http://localhost for apps on this computer).", "invalid_redirect_uri");
  const method = typeof body.token_endpoint_auth_method === "string" ? body.token_endpoint_auth_method : "client_secret_basic";
  if (!["none", "client_secret_post", "client_secret_basic"].includes(method)) return fail(`Unsupported token_endpoint_auth_method ${method}`);
  const grants = Array.isArray(body.grant_types) ? (body.grant_types as unknown[]) : ["authorization_code"];
  if (!grants.every((g) => g === "authorization_code" || g === "refresh_token")) return fail("Only authorization_code and refresh_token are supported");
  const responses = Array.isArray(body.response_types) ? (body.response_types as unknown[]) : ["code"];
  if (!responses.every((r) => r === "code")) return fail("Only response_type code is supported");

  try {
    // Registration is open by design (that is how Claude connects), so keep the table bounded.
    const many = await pg("ai_clients?select=client_id&order=created_at.desc&limit=1&offset=2000");
    if (((await many.json()) as unknown[]).length) return fail("Too many apps are registered on this app. An admin can clean up the ai_clients table in Supabase.", "invalid_request", 503);
    const { client, secret } = await registerClient({
      name: typeof body.client_name === "string" ? body.client_name : "AI app",
      redirectUris: uris as string[],
      confidential: method !== "none",
    });
    return NextResponse.json(
      {
        client_id: client.client_id,
        client_id_issued_at: Math.floor(new Date(client.created_at).getTime() / 1000),
        client_name: client.client_name,
        redirect_uris: client.redirect_uris,
        token_endpoint_auth_method: method,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
      },
      { status: 201, headers: { ...CORS, "Cache-Control": "no-store" } },
    );
  } catch (e) {
    return fail((e as Error).message, "server_error", 500);
  }
}
