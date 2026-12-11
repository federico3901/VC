import { NextResponse } from "next/server";
import { recordSave } from "@/lib/server/receipts";
import { schemaStatus } from "@/lib/server/schema";
import { requireSession, sameOrigin } from "@/lib/server/session";
import {
  deleteDossier, getDossier, insertDossier, PgError, supabaseConfig, updateDossierIf, upsertDossierRev, upsertDossiers, validId,
} from "@/lib/supabase";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

// PUT: save one dossier. With `If-Match: "<revision>"` the save only happens if nobody saved since
// that revision, and with `If-None-Match: *` only if the company does not exist yet; otherwise 409
// returns the current version so the browser can merge both changes. `X-Save-Id` (optional): an id
// for this save, recorded once it is applied (lib/server/receipts.ts).
export async function PUT(req: Request, { params }: Ctx) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "Bad origin" }, { status: 403 });
  const s = await requireSession();
  if (s instanceof NextResponse) return s;
  const { id } = await params;
  if (!supabaseConfig()) return NextResponse.json({ error: "Supabase not configured" }, { status: 400 });
  const data = (await req.json().catch(() => null)) as { id?: unknown } | null;
  if (!validId(id) || !data || data.id !== id) return NextResponse.json({ error: "Invalid dossier" }, { status: 400 });
  const saveId = req.headers.get("x-save-id");
  const saved = async (rev: number | null) => {
    await recordSave(saveId, id, rev, s);
    return NextResponse.json(rev == null ? { ok: true } : { ok: true, rev });
  };
  try {
    const ifMatch = req.headers.get("if-match")?.match(/^"?(\d+)"?$/);
    const ifNoneMatch = req.headers.get("if-none-match")?.trim() === "*";
    // Old clients (no revision headers): plain save, as before.
    if (!ifMatch && !ifNoneMatch) {
      const schema = await schemaStatus();
      if (schema.error) return NextResponse.json({ error: schema.error }, { status: 503 });
      if (!schema.rev) {
        await upsertDossiers([{ id, data }]);
        return saved(null);
      }
      return saved(await upsertDossierRev(id, data));
    }
    try {
      // If-None-Match: * = a company this browser created: never overwrite one created elsewhere.
      const rev = ifNoneMatch ? await insertDossier(id, data) : await updateDossierIf(id, data, Number(ifMatch![1]));
      if (rev != null) return saved(rev);
    } catch (e) {
      // The database has no revision column (setup SQL not run): plain save, as before.
      if (e instanceof PgError && e.code === "42703") {
        await upsertDossiers([{ id, data }]);
        return saved(null);
      }
      throw e;
    }
    const current = await getDossier(id);
    if (current) return NextResponse.json({ conflict: true, data: current.data, rev: current.rev ?? 0 }, { status: 409 });
    // Deleted meanwhile (e.g. by a teammate) while this browser was editing it: keep the edits.
    const created = await insertDossier(id, data);
    if (created != null) return saved(created);
    const again = await getDossier(id);
    return NextResponse.json({ conflict: true, data: again?.data ?? null, rev: again?.rev ?? 0 }, { status: 409 });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 502 });
  }
}

export async function DELETE(req: Request, { params }: Ctx) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "Bad origin" }, { status: 403 });
  const s = await requireSession();
  if (s instanceof NextResponse) return s;
  const { id } = await params;
  if (!supabaseConfig()) return NextResponse.json({ error: "Supabase not configured" }, { status: 400 });
  if (!validId(id)) return NextResponse.json({ error: "Invalid id" }, { status: 400 });
  try {
    await deleteDossier(id);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 502 });
  }
}
