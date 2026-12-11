import { preflight, protectedResourceMetadata } from "@/lib/server/oauth-metadata";

export const dynamic = "force-dynamic";
export const GET = protectedResourceMetadata;
export const OPTIONS = preflight;
