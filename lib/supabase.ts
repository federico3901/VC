// Server-only access to Supabase through its REST API (PostgREST): the `dossiers` table and the
// generic `pg()` helper the other tables use. The secret key never reaches the browser.
import "server-only";

/**
 * Accepts the project URL in the forms people usually paste: "https://<ref>.supabase.co",
 * with a trailing "/rest/v1", or the dashboard link "https://supabase.com/dashboard/project/<ref>".
 */
export function normalizeSupabaseUrl(raw: string): string {
  let url = raw.trim().replace(/^["']|["']$/g, "").replace(/\/+$/, "");
  const dash = url.match(/supabase\.com\/dashboard\/project\/([a-z0-9]+)/i);
  if (dash) return `https://${dash[1]}.supabase.co`;
  if (!/^https?:\/\//.test(url)) url = `https://${url}`;
  // Only the origin matters: drop any path such as "/rest/v1/" (the cause of PostgREST error PGRST125).
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

/** Reads the role out of a legacy JWT key ("anon" / "service_role"); null for other key formats. */
function jwtRole(key: string): string | null {
  try {
    return JSON.parse(Buffer.from(key.split(".")[1], "base64url").toString()).role ?? null;
  } catch {
    return null;
  }
}

export function supabaseConfig() {
  const rawUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)?.trim().replace(/^["']|["']$/g, "");
  return rawUrl?.trim() && key ? { url: normalizeSupabaseUrl(rawUrl), key } : null;
}

/** Links to the Supabase project (no keys): shown in Settings → Connections. */
export function supabaseInfo() {
  const cfg = supabaseConfig();
  if (!cfg) return { configured: false as const };
  const ref = cfg.url.match(/^https:\/\/([a-z0-9-]+)\.supabase\.(co|in)$/i)?.[1] ?? null;
  return {
    configured: true as const,
    url: cfg.url,
    ref,
    dashboardUrl: ref ? `https://supabase.com/dashboard/project/${ref}` : null,
    sqlEditorUrl: ref ? `https://supabase.com/dashboard/project/${ref}/sql/new` : null,
    tableUrl: ref ? `https://supabase.com/dashboard/project/${ref}/editor` : null,
  };
}

/** Problems that can be spotted from the configuration alone, before calling Supabase. */
function configProblem(cfg: { url: string; key: string }): string | null {
  if (cfg.key.startsWith("sb_publishable_") || jwtRole(cfg.key) === "anon")
    return "SUPABASE_SECRET_KEY holds the public (publishable/anon) key. Use the secret key (sb_secret_…) or the legacy service_role key.";
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.(co|in)$/i.test(cfg.url) && !/^http:\/\/(localhost|127\.0\.0\.1)/.test(cfg.url))
    return `SUPABASE_URL "${cfg.url}" does not look like a project URL (https://<project>.supabase.co).`;
  return null;
}

export interface DossierRow {
  id: string;
  data: unknown;
  updated_at?: string;
  rev?: number;
}

/** A PostgREST error, with Postgres' error code when there is one (e.g. 23505 duplicate key). */
export class PgError extends Error {
  constructor(message: string, public status: number, public code?: string) {
    super(message);
  }
}

/** Calls Supabase's REST API (PostgREST) with the secret key. Throws PgError with a readable message. */
export async function pg(path: string, init: RequestInit & { prefer?: string } = {}) {
  const cfg = supabaseConfig();
  if (!cfg) throw new PgError("Supabase not configured", 400);
  const headers: Record<string, string> = { apikey: cfg.key, "Content-Type": "application/json" };
  // Legacy service_role keys are JWTs and also go in Authorization; new sb_secret_ keys only in apikey.
  if (cfg.key.startsWith("eyJ")) headers.Authorization = `Bearer ${cfg.key}`;
  if (init.prefer) headers.Prefer = init.prefer;
  const problem = configProblem(cfg);
  if (problem) throw new PgError(problem, 400);
  let res: Response;
  try {
    const { prefer: _prefer, ...rest } = init;
    res = await fetch(`${cfg.url}/rest/v1/${path}`, { ...rest, headers, cache: "no-store" });
  } catch {
    throw new PgError(`Cannot reach ${cfg.url}. Check SUPABASE_URL (Project Settings → Data API → Project URL) and that the project is not paused.`, 502);
  }
  if (!res.ok) {
    const body = await res.text();
    let code: string | undefined;
    try {
      code = JSON.parse(body).code;
    } catch {}
    const table = path.split(/[?/]/)[0];
    if (res.status === 404 && (code === "PGRST205" || /PGRST205/.test(body)))
      throw new PgError(`The \`${table}\` table does not exist yet: run supabase/schema.sql in Supabase → SQL Editor.`, 404, "PGRST205");
    if (res.status === 401 || /Invalid API key|No API key/i.test(body))
      throw new PgError("Supabase rejected the key. Copy the secret key (sb_secret_…) from Project Settings → API Keys into SUPABASE_SECRET_KEY, then redeploy.", 401);
    if (/42501|row-level security|permission denied/i.test(body))
      throw new PgError("Permission denied: the key in SUPABASE_SECRET_KEY is not the secret/service_role key.", 403, "42501");
    throw new PgError(`Supabase ${res.status}: ${body.slice(0, 300)}`, res.status, code);
  }
  return res;
}
const rest = pg;

// Supabase cuts every response at its "max rows" setting (1000 by default, possibly less) without
// an error, so whole-table reads go page by page: each page starts after the last id of the previous
// one (rows added or removed meanwhile cannot shift others), until a page comes back empty.
const PAGE = 1000;
async function allRows<T extends { id: string }>(path: string): Promise<T[]> {
  const out: T[] = [];
  const seen = new Set<string>();
  let after: string | null = null;
  for (let i = 0; i < 1000; i++) {
    const from: string = after == null ? "" : `&id=gt.${encodeURIComponent(after)}`;
    const res = await rest(`${path}${from}&order=id.asc&limit=${PAGE}`);
    const rows = (await res.json()) as T[];
    if (!rows.length) break;
    for (const r of rows) if (!seen.has(r.id)) (seen.add(r.id), out.push(r));
    after = rows[rows.length - 1].id;
  }
  return out;
}

/** Every dossier, most recently updated first. */
export async function listDossiers(withRev = false): Promise<DossierRow[]> {
  const rows = await allRows<DossierRow>(`dossiers?select=id,data,updated_at${withRev ? ",rev" : ""}`);
  return rows.sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? ""));
}

/** Just the id and revision of every dossier: cheap enough to poll. */
export async function listRevs(): Promise<{ id: string; rev: number }[]> {
  return allRows<{ id: string; rev: number }>("dossiers?select=id,rev");
}

export async function getDossiers(ids: string[]): Promise<DossierRow[]> {
  if (!ids.length) return [];
  const list = ids.map((id) => `"${id}"`).join(",");
  const res = await rest(`dossiers?select=id,data,updated_at,rev&id=in.(${encodeURIComponent(list)})`);
  return res.json();
}

export async function getDossier(id: string): Promise<DossierRow | null> {
  const res = await rest(`dossiers?select=id,data,updated_at,rev&id=eq.${encodeURIComponent(id)}`);
  const rows = (await res.json()) as DossierRow[];
  return rows[0] ?? null;
}

/**
 * Saves `data` only if the stored dossier is still at revision `rev` (compare-and-swap).
 * Returns the new revision, or null when someone saved in between (or the row is gone).
 */
export async function updateDossierIf(id: string, data: unknown, rev: number): Promise<number | null> {
  const res = await rest(`dossiers?id=eq.${encodeURIComponent(id)}&rev=eq.${rev}&select=rev`, {
    method: "PATCH",
    prefer: "return=representation",
    body: JSON.stringify({ data }),
  });
  const rows = (await res.json()) as { rev: number }[];
  return rows[0]?.rev ?? null;
}

/** Creates a dossier; returns its revision, or null if the id is already taken (never overwrites). */
export async function insertDossier(id: string, data: unknown): Promise<number | null> {
  try {
    const res = await rest("dossiers?select=rev", {
      method: "POST",
      prefer: "return=representation",
      body: JSON.stringify({ id, data, updated_at: new Date().toISOString() }),
    });
    const rows = (await res.json()) as { rev?: number }[];
    return rows[0]?.rev ?? 0;
  } catch (e) {
    if (e instanceof PgError && (e.code === "23505" || e.status === 409)) return null;
    throw e;
  }
}

export async function upsertDossiers(rows: DossierRow[]) {
  if (!rows.length) return;
  const now = new Date().toISOString();
  await rest("dossiers?on_conflict=id", {
    method: "POST",
    prefer: "resolution=merge-duplicates,return=minimal",
    body: JSON.stringify(rows.map((r) => ({ id: r.id, data: r.data, updated_at: now }))),
  });
}

/** Adds dossiers whose id is not taken yet; existing ones are left exactly as they are. */
export async function insertMissingDossiers(rows: DossierRow[]) {
  if (!rows.length) return;
  const now = new Date().toISOString();
  await rest("dossiers?on_conflict=id", {
    method: "POST",
    prefer: "resolution=ignore-duplicates,return=minimal",
    body: JSON.stringify(rows.map((r) => ({ id: r.id, data: r.data, updated_at: now }))),
  });
}

/** Unconditional save of one dossier (clients that do not send a revision); returns the new revision. */
export async function upsertDossierRev(id: string, data: unknown): Promise<number | null> {
  const res = await rest("dossiers?on_conflict=id&select=rev", {
    method: "POST",
    prefer: "resolution=merge-duplicates,return=representation",
    body: JSON.stringify([{ id, data, updated_at: new Date().toISOString() }]),
  });
  const rows = (await res.json()) as { rev?: number }[];
  return rows[0]?.rev ?? null;
}

export async function deleteDossier(id: string) {
  await rest(`dossiers?id=eq.${encodeURIComponent(id)}`, { method: "DELETE", prefer: "return=minimal" });
}

export const validId = (id: unknown): id is string => typeof id === "string" && /^[a-z0-9-]{1,120}$/i.test(id);
