import { NextResponse } from "next/server";
import { describeDatabase, envNotionConfig, notionConfig, parseDatabaseId } from "@/lib/notion";
import { actorOf, logEvent } from "@/lib/server/audit";
import { readJson } from "@/lib/server/http";
import { schemaStatus } from "@/lib/server/schema";
import { requireSession, sameOrigin } from "@/lib/server/session";
import { clearNotionSetting, getNotionSetting, notionTokenOf, saveNotionSetting } from "@/lib/server/settings";

export const dynamic = "force-dynamic";

const dbUrl = (db: string) => `https://www.notion.so/${db}`;

// GET: which Notion database the app reads, where that setting comes from, and whether it works.
export async function GET() {
  const s = await requireSession();
  if (s instanceof NextResponse) return s;
  const saved = await getNotionSetting();
  let env = null;
  let envError: string | null = null;
  try {
    env = envNotionConfig();
  } catch (e) {
    envError = (e as Error).message;
  }
  let cfg = null;
  try {
    cfg = await notionConfig();
  } catch {}
  let check: { ok: boolean; title?: string; url?: string; error?: string } | null = null;
  if (cfg) {
    try {
      const d = await describeDatabase(cfg.token, cfg.db);
      check = { ok: true, title: d.title, url: d.url };
    } catch (e) {
      check = { ok: false, error: (e as Error).message };
    }
  }
  return NextResponse.json({
    source: cfg?.source ?? "none",
    db: cfg?.db ?? null,
    dbUrl: cfg ? dbUrl(cfg.db) : null,
    check,
    saved: saved
      ? { db: saved.db, title: saved.db_title ?? null, tokenHint: saved.token_hint, updatedBy: saved.updated_by, updatedAt: saved.updated_at, readable: !!notionTokenOf(saved) }
      : null,
    env: env ? { db: env.db, dbUrl: dbUrl(env.db), tokenHint: env.token.slice(-4) } : null,
    envError,
    canSave: (await schemaStatus()).v2,
  });
}

async function resolveInput(body: { token?: unknown; database?: unknown }) {
  const saved = await getNotionSetting();
  // An empty field keeps the token in use: the one saved here if it can still be read, else Vercel's.
  let envToken: string | undefined;
  try {
    envToken = envNotionConfig()?.token;
  } catch {}
  const typed = typeof body.token === "string" && body.token.trim() ? body.token.trim() : null;
  const token = typed ?? ((saved && notionTokenOf(saved)) || envToken);
  const db = parseDatabaseId(typeof body.database === "string" ? body.database : undefined) ?? saved?.db ?? null;
  return { token: token ?? null, db };
}

// POST { token?, database }: tests a token + database without saving.
export async function POST(req: Request) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "Bad origin" }, { status: 403 });
  const s = await requireSession({ admin: true, fresh: true });
  if (s instanceof NextResponse) return s;
  const { token, db } = await resolveInput(await readJson(req));
  if (!token) return NextResponse.json({ ok: false, error: "Paste the Notion token (it starts with ntn_ or secret_)." }, { status: 400 });
  if (!db) return NextResponse.json({ ok: false, error: "Paste the database link or its 32-character ID." }, { status: 400 });
  try {
    const d = await describeDatabase(token, db);
    return NextResponse.json({ ok: true, title: d.title, url: d.url, db });
  } catch (e) {
    return NextResponse.json({ ok: false, error: friendly((e as Error).message) }, { status: 400 });
  }
}

// PUT { token?, database }: tests and saves. The token is stored encrypted; leave it empty to keep the saved one.
export async function PUT(req: Request) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "Bad origin" }, { status: 403 });
  const s = await requireSession({ admin: true, fresh: true });
  if (s instanceof NextResponse) return s;
  if (!(await schemaStatus()).v2) return NextResponse.json({ error: "Run the setup SQL first (Settings → Team)." }, { status: 409 });
  const { token, db } = await resolveInput(await readJson(req));
  if (!token || !db) return NextResponse.json({ error: "Both the token and the database are needed." }, { status: 400 });
  try {
    const d = await describeDatabase(token, db);
    await saveNotionSetting(token, db, d.title, s.name);
    await logEvent({ ...actorOf(s), via: "", action: "notion.connect", summary: `Connected Notion database "${d.title}"` });
    return NextResponse.json({ ok: true, title: d.title, url: d.url, db });
  } catch (e) {
    return NextResponse.json({ error: friendly((e as Error).message) }, { status: 400 });
  }
}

// DELETE: forget the connection saved here; the app goes back to the Vercel variables (if any).
export async function DELETE(req: Request) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "Bad origin" }, { status: 403 });
  const s = await requireSession({ admin: true, fresh: true });
  if (s instanceof NextResponse) return s;
  await clearNotionSetting();
  await logEvent({ ...actorOf(s), via: "", action: "notion.disconnect", summary: "Removed the Notion connection saved in Settings" });
  return NextResponse.json({ ok: true });
}

function friendly(msg: string) {
  if (/401|unauthorized|API token is invalid/i.test(msg)) return "Notion rejected the token. Copy it again from notion.so/profile/integrations.";
  if (/404|object_not_found|Could not find database/i.test(msg))
    return "Notion cannot see this database with that token. Open the database in Notion → ••• → Connections → add your integration, or check the link.";
  return msg;
}
