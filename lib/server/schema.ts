// Which parts of supabase/schema.sql the connected Supabase project already has.
// Accounts, AI connections and safe concurrent saves need the full schema ("v2"); until the
// SQL is run the app keeps working exactly as before (shared password, plain saves).
import "server-only";
import { pg, PgError, supabaseConfig } from "@/lib/supabase";

export const V2_TABLES = ["app_users", "app_settings", "ai_clients", "ai_connections", "ai_tokens", "audit_log"] as const;

export interface SchemaStatus {
  configured: boolean; // SUPABASE_URL + key present
  dossiers: boolean;
  rev: boolean; // dossiers.rev column
  v2: boolean; // everything in schema.sql
  missing: string[];
  error?: string;
  /** HTTP status of that error: 400/401/403 = configuration (wrong URL or key), else the database is unreachable. */
  errorStatus?: number;
}

let cached: { at: number; status: SchemaStatus } | null = null;

async function exists(path: string): Promise<boolean | PgError> {
  try {
    await pg(path);
    return true;
  } catch (e) {
    if (e instanceof PgError && (e.code === "PGRST205" || e.code === "42703" || e.code === "42P01" || e.status === 404)) return false;
    return e instanceof PgError ? e : new PgError((e as Error).message, 502);
  }
}

export async function schemaStatus(force = false): Promise<SchemaStatus> {
  // Once complete it stays complete (tables are never dropped by the app); otherwise re-check often.
  if (!force && cached && (cached.status.v2 || Date.now() - cached.at < 15_000)) return cached.status;
  if (!supabaseConfig()) {
    const status = { configured: false, dossiers: false, rev: false, v2: false, missing: ["dossiers", "dossiers.rev", ...V2_TABLES] };
    cached = { at: Date.now(), status };
    return status;
  }
  const checks = await Promise.all([
    exists("dossiers?select=id&limit=1"),
    exists("dossiers?select=rev&limit=1"),
    ...V2_TABLES.map((t) => exists(`${t}?select=*&limit=1`)),
  ]);
  const failure = checks.find((c): c is PgError => c instanceof PgError);
  const error = failure?.message;
  const names = ["dossiers", "dossiers.rev", ...V2_TABLES];
  const missing = names.filter((_, i) => checks[i] !== true);
  const status: SchemaStatus = {
    configured: true,
    dossiers: checks[0] === true,
    rev: checks[1] === true,
    v2: missing.length === 0,
    missing,
    ...(failure ? { error, errorStatus: failure.status } : {}),
  };
  // An error (network, Supabase down) is not an answer: check again on the next request.
  cached = error ? null : { at: Date.now(), status };
  return status;
}
