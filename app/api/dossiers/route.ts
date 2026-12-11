import { NextResponse } from "next/server";
import { landedSaves } from "@/lib/server/receipts";
import { requireSession, sameOrigin } from "@/lib/server/session";
import { getDossiers, insertMissingDossiers, listDossiers, listRevs, PgError, supabaseConfig, validId } from "@/lib/supabase";

export const dynamic = "force-dynamic";

// GET: all dossiers from Supabase. `configured: false` means the app keeps using browser storage.
//   ?revs=1     → only { id: revision } (cheap: the browser polls it to pick up others' changes)
//   ?ids=a,b    → just those dossiers
//   ?saves=x,y  → also `landed`: those of these saves (X-Save-Id) known to have been applied (null:
//                 cannot tell). A save missing from it may still have been applied.
// `revs` is present once the database has revision numbers (supabase/schema.sql).
// `you` identifies the account (or the team password), so unsaved work is replayed only for its author.
export async function GET(req: Request) {
  const s = await requireSession();
  if (s instanceof NextResponse) return s;
  if (!supabaseConfig()) return NextResponse.json({ configured: false, dossiers: [] });
  const noRevColumn = (e: unknown) => e instanceof PgError && e.code === "42703"; // setup SQL not run yet
  try {
    const params = new URL(req.url).searchParams;
    if (params.get("revs")) {
      try {
        const rows = await listRevs();
        return NextResponse.json({ configured: true, revs: Object.fromEntries(rows.map((r) => [r.id, r.rev])) });
      } catch (e) {
        if (noRevColumn(e)) return NextResponse.json({ configured: true });
        throw e;
      }
    }
    const ids = params.get("ids")?.split(",").filter(validId);
    // Receipts are read first: one is written only after its save, so the dossiers read next include it.
    const saveIds = params.get("saves")?.split(",");
    const landed = saveIds ? await landedSaves(saveIds) : undefined;
    let hasRev = true;
    let rows;
    try {
      rows = ids ? await getDossiers(ids.slice(0, 200)) : await listDossiers(true);
    } catch (e) {
      if (!noRevColumn(e)) throw e;
      hasRev = false;
      rows = await listDossiers(false);
    }
    return NextResponse.json({
      configured: true,
      // Who is signed in: the browser keeps unsaved work per account (lib/store.tsx).
      you: s.kind === "user" ? `u:${s.user.id}` : "team",
      dossiers: rows.map((r) => r.data),
      ...(hasRev ? { revs: Object.fromEntries(rows.map((r) => [r.id, r.rev ?? 0])) } : {}),
      ...(landed !== undefined ? { landed } : {}),
    });
  } catch (e) {
    return NextResponse.json({ configured: true, error: (e as Error).message, dossiers: [] }, { status: 502 });
  }
}

// POST: bulk upload, used once to send what was saved in the browser before Supabase. Companies the
// server already has are skipped, never overwritten.
export async function POST(req: Request) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "Bad origin" }, { status: 403 });
  const s = await requireSession();
  if (s instanceof NextResponse) return s;
  if (!supabaseConfig()) return NextResponse.json({ error: "Supabase not configured" }, { status: 400 });
  const body = (await req.json().catch(() => null)) as { dossiers?: { id?: unknown }[] } | null;
  const list = Array.isArray(body?.dossiers) ? body!.dossiers : null;
  if (!list || !list.every((d) => validId(d?.id))) return NextResponse.json({ error: "Invalid dossiers" }, { status: 400 });
  try {
    await insertMissingDossiers(list.map((d) => ({ id: d.id as string, data: d })));
    return NextResponse.json({ ok: true, count: list.length });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 502 });
  }
}
