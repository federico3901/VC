import { NextResponse } from "next/server";
import { SCHEMA_SQL } from "@/lib/schema-sql";
import { mcpResource, publicOrigin } from "@/lib/server/origin";
import { schemaStatus } from "@/lib/server/schema";
import { requireSession } from "@/lib/server/session";
import { supabaseInfo } from "@/lib/supabase";

export const dynamic = "force-dynamic";

// GET: where the data lives (Supabase project links, no keys), which tables exist, the setup SQL,
// and the connector URL for AI apps.
export async function GET(req: Request) {
  const s = await requireSession({ allowPending: true });
  if (s instanceof NextResponse) return s;
  const schema = await schemaStatus(new URL(req.url).searchParams.has("recheck"));
  const origin = publicOrigin(req);
  return NextResponse.json({
    supabase: supabaseInfo(),
    schema,
    sql: SCHEMA_SQL,
    app: { origin, mcpUrl: mcpResource(origin) },
  });
}
