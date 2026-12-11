// Which parts of supabase/schema.sql the connected Supabase project already has.
// Accounts, AI connections and safe concurrent saves need the full schema ("v2"); until the
// SQL is run the app keeps working exactly as before (shared password, plain saves).
import "server-only";
import { pg, PgError, supabaseConfig } from "@/lib/supabase";

export const V2_TABLES = ["app_users", "app_settings", "ai_clients", "ai_connections", "ai_tokens", "audit_log"] as const;
/** Version of supabase/schema.sql (its topline_schema_version function); run it again when this grows. */
export const SCHEMA_VERSION = 3;

export interface SchemaStatus {
  configured: boolean; // SUPABASE_URL + key present
  dossiers: boolean;
  rev: boolean; // dossiers.rev column
  v2: boolean; // everything in schema.sql
  missing: string[];
  /** The schema.sql version that was run (0: before versions were recorded; null: could not tell). */
  version: number | null;
  /** v2 and the latest schema.sql was run (new safeguards such as the last-admin rule); null: could not tell. */
  upToDate: boolean | null;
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
    // Only "no such table/column" means missing; any other answer (even a bare 404) is an error.
    if (e instanceof PgError && (e.code === "PGRST205" || e.code === "42703" || e.code === "42P01")) return false;
    return e instanceof PgError ? e : new PgError((e as Error).message, 502);
  }
}

async function schemaVersion(): Promise<number | null> {
  try {
    const v = await (await pg("rpc/topline_schema_version")).json();
    return typeof v === "number" ? v : 0;
  } catch (e) {
    return e instanceof PgError && (e.code === "PGRST202" || e.code === "42883") ? 0 : null;
  }
}

export async function schemaStatus(force = false): Promise<SchemaStatus> {
  // Once complete it stays complete (tables are never dropped by the app); otherwise re-check often.
  // While a newer schema.sql has not been run, only its version is re-read, once a minute.
  if (!force && cached?.status.v2) {
    if (cached.status.upToDate !== true && Date.now() - cached.at > 60_000) {
      const version = await schemaVersion();
      const status = { ...cached.status, version, upToDate: version == null ? null : version >= SCHEMA_VERSION };
      cached = { at: Date.now(), status };
    }
    return cached.status;
  }
  if (!force && cached && Date.now() - cached.at < 15_000) return cached.status;
  if (!supabaseConfig()) {
    const status = { configured: false, dossiers: false, rev: false, v2: false, missing: ["dossiers", "dossiers.rev", ...V2_TABLES], version: 0, upToDate: false };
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
  const version = missing.length ? 0 : await schemaVersion();
  const status: SchemaStatus = {
    configured: true,
    dossiers: checks[0] === true,
    rev: checks[1] === true,
    v2: missing.length === 0,
    missing,
    version,
    upToDate: missing.length ? false : version == null ? null : version >= SCHEMA_VERSION,
    ...(failure ? { error, errorStatus: failure.status } : {}),
  };
  // An error (network, Supabase down) is not an answer: check again on the next request.
  cached = error ? null : { at: Date.now(), status };
  return status;
}
