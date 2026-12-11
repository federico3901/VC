import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { NextResponse } from "next/server";
import { buildMcpServer } from "@/lib/mcp/server";
import { touchConnection, verifyAccessToken } from "@/lib/server/oauth";
import { appOrigin } from "@/lib/server/origin";
import { schemaStatus } from "@/lib/server/schema";

// The MCP endpoint (Streamable HTTP, stateless): the URL to add as a connector in Claude.
// Not behind the app's cookie: it checks the OAuth access token of the connection itself.
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID",
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
};

function unauthorized(req: Request, invalid: boolean) {
  const meta = `${appOrigin(req)}/.well-known/oauth-protected-resource/api/mcp`;
  return NextResponse.json(
    { error: invalid ? "invalid_token" : "unauthorized", error_description: "Connect this app from Claude: it will ask you to sign in to Topline Intake." },
    {
      status: 401,
      headers: { ...CORS, "WWW-Authenticate": `Bearer resource_metadata="${meta}"${invalid ? ', error="invalid_token"' : ""}` },
    },
  );
}

export async function POST(req: Request) {
  const header = req.headers.get("authorization") ?? "";
  const token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  if (!token) return unauthorized(req, false);
  if (!(await schemaStatus()).v2)
    return NextResponse.json({ error: "AI connections are not set up on this app yet (Settings → Team)." }, { status: 503, headers: CORS });

  let auth;
  try {
    auth = await verifyAccessToken(token);
  } catch (e) {
    return NextResponse.json({ error: `Cannot check the token: ${(e as Error).message}` }, { status: 503, headers: CORS });
  }
  if (!auth) return unauthorized(req, true);
  void touchConnection(auth.connection.id);

  const server = buildMcpServer(auth);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    const res = await transport.handleRequest(req, {
      authInfo: { token, clientId: auth.connection.client_id, scopes: [auth.connection.scope], extra: { userId: auth.user.id } },
    });
    const headers = new Headers(res.headers);
    for (const [k, v] of Object.entries(CORS)) headers.set(k, v);
    return new Response(res.body, { status: res.status, headers });
  } finally {
    // Stateless: one server per request. The JSON response is complete once handleRequest returns.
    void server.close().catch(() => {});
  }
}

// No server-initiated streams or sessions in stateless mode. Without a token the answer is still
// "sign in" (401 + where to sign in), so an AI app probing the URL with GET finds the OAuth setup.
async function notAllowed(req: Request) {
  const header = req.headers.get("authorization") ?? "";
  const token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  let ok = false;
  if (token) {
    try {
      ok = !!(await verifyAccessToken(token));
    } catch (e) {
      return NextResponse.json({ error: `Cannot check the token: ${(e as Error).message}` }, { status: 503, headers: CORS });
    }
  }
  if (!ok) return unauthorized(req, !!token);
  return new NextResponse(null, { status: 405, headers: { ...CORS, Allow: "POST, OPTIONS" } });
}
export const GET = notAllowed;
export const DELETE = notAllowed;
export const OPTIONS = () => new NextResponse(null, { status: 204, headers: CORS });
