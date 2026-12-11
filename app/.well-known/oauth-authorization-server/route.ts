import { authorizationServerMetadata, preflight } from "@/lib/server/oauth-metadata";

export const dynamic = "force-dynamic";
export const GET = authorizationServerMetadata;
export const OPTIONS = preflight;
