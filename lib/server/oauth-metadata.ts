import "server-only";
import { NextResponse } from "next/server";
import { appOrigin, CORS, mcpResource } from "./origin";

/** RFC 9728: tells AI clients which authorization server protects the MCP endpoint. */
export function protectedResourceMetadata(req: Request) {
  const origin = appOrigin(req);
  return NextResponse.json(
    {
      resource: mcpResource(origin),
      authorization_servers: [origin],
      scopes_supported: ["read", "write"],
      bearer_methods_supported: ["header"],
      resource_name: "Topline Intake",
    },
    { headers: { ...CORS, "Cache-Control": "public, max-age=300" } },
  );
}

/** RFC 8414: where to register, sign in and get tokens. */
export function authorizationServerMetadata(req: Request) {
  const origin = appOrigin(req);
  return NextResponse.json(
    {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      // Claude's own OAuth client (an https client_id URL) works as well as registering.
      client_id_metadata_document_supported: true,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      scopes_supported: ["read", "write"],
      authorization_response_iss_parameter_supported: true,
    },
    { headers: { ...CORS, "Cache-Control": "public, max-age=300" } },
  );
}

export const preflight = () => new NextResponse(null, { status: 204, headers: CORS });
