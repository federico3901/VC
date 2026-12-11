import { NextResponse } from "next/server";
import { actorOf, logEvent } from "@/lib/server/audit";
import { readJson } from "@/lib/server/http";
import { getClient, isClientDocError, isMetadataClientId, issueCode, listConnections, redirectAllowed, upsertConnection, type AiClient, type Scope } from "@/lib/server/oauth";
import { appOrigin, isOurResource, mcpResource } from "@/lib/server/origin";
import { schemaStatus } from "@/lib/server/schema";
import { requireSession, sameOrigin } from "@/lib/server/session";

export const dynamic = "force-dynamic";

interface Valid {
  client: AiClient;
  redirectUri: string;
  codeChallenge: string;
  state: string | null;
  resource: string;
}

/** Checks an authorization request (the query string Claude opened /oauth/authorize with). */
async function validate(p: URLSearchParams, origin: string): Promise<Valid | { error: string }> {
  let client: AiClient | null;
  try {
    client = await getClient(p.get("client_id") ?? "");
  } catch (e) {
    if (isClientDocError(e)) return { error: `This app cannot be verified: ${e.message}` };
    throw e;
  }
  if (!client) return { error: "This app is not registered. Remove the connector in Claude and add it again." };
  const requested = p.get("redirect_uri");
  const redirectUri = requested ?? (client.redirect_uris.length === 1 ? client.redirect_uris[0] : "");
  if (!redirectUri || !redirectAllowed(client.redirect_uris, redirectUri)) return { error: "The return address does not match the one this app registered." };
  if (p.get("response_type") !== "code") return { error: "Unsupported response_type (only \"code\")." };
  const codeChallenge = p.get("code_challenge") ?? "";
  if (!/^[A-Za-z0-9_-]{43}$/.test(codeChallenge) || p.get("code_challenge_method") !== "S256")
    return { error: "The app must use PKCE with S256." };
  if (!isOurResource(p.get("resource"), origin)) return { error: "The app asked for access to a different server." };
  return { client, redirectUri, codeChallenge, state: p.get("state"), resource: mcpResource(origin) };
}

function withParams(uri: string, params: Record<string, string | null>) {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, v);
  return u.toString();
}

// GET ?<authorization request>: what the consent page shows.
export async function GET(req: Request) {
  const s = await requireSession();
  if (s instanceof NextResponse) return s;
  if (!(await schemaStatus()).v2 || s.kind !== "user")
    return NextResponse.json({ error: "Personal accounts are not set up yet. An admin can do it in Settings → Team, then try connecting again." }, { status: 409 });
  const origin = appOrigin(req);
  const v = await validate(new URL(req.url).searchParams, origin);
  if ("error" in v) return NextResponse.json({ error: v.error }, { status: 400 });
  const existing = (await listConnections(s.user.id)).find((c) => c.client_id === v.client.client_id);
  return NextResponse.json({
    client: {
      name: v.client.client_name,
      redirectHost: new URL(v.redirectUri).host,
      // Apps identified by a web address: the name comes from that site, shown so it can be checked.
      verifiedHost: isMetadataClientId(v.client.client_id) ? new URL(v.client.client_id).hostname : null,
    },
    user: { name: s.name, username: s.user.username },
    app: origin,
    existingScope: existing?.scope ?? null,
  });
}

// POST { query, decision: "allow" | "deny", scope }: records the decision and returns where to go next.
export async function POST(req: Request) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "Bad origin" }, { status: 403 });
  const s = await requireSession({ fresh: true });
  if (s instanceof NextResponse) return s;
  if (s.kind !== "user") return NextResponse.json({ error: "Sign in with your personal account." }, { status: 409 });
  const body = await readJson<{ query: string; decision: string; scope: string }>(req);
  const origin = appOrigin(req);
  const v = await validate(new URLSearchParams(typeof body.query === "string" ? body.query : ""), origin);
  if ("error" in v) return NextResponse.json({ error: v.error }, { status: 400 });

  if (body.decision !== "allow") {
    return NextResponse.json({
      redirect: withParams(v.redirectUri, { error: "access_denied", error_description: "The request was declined.", state: v.state, iss: origin }),
    });
  }
  const scope: Scope = body.scope === "write" ? "write" : "read";
  const connection = await upsertConnection(v.client, s.user.id, scope);
  const code = await issueCode(connection.id, {
    client_id: v.client.client_id,
    redirect_uri: v.redirectUri,
    code_challenge: v.codeChallenge,
    resource: v.resource,
    sv: String(s.user.session_version), // a sign-out everywhere after this makes the code useless
  });
  await logEvent({
    ...actorOf(s),
    via: "",
    action: "connection.approve",
    summary: `Connected ${v.client.client_name} (${scope === "write" ? "read and change" : "read only"})`,
  });
  return NextResponse.json({ redirect: withParams(v.redirectUri, { code, state: v.state, iss: origin }) });
}
