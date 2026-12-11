// Team accounts stored in Supabase (`app_users`). Admins manage members; everyone manages their profile.
import "server-only";
import { randomUUID } from "node:crypto";
import { appPassword } from "@/lib/auth";
import { pg, PgError } from "@/lib/supabase";
import { hashPassword } from "./crypto";
import { schemaStatus } from "./schema";

export type Role = "admin" | "member";

export interface AppUser {
  id: string;
  username: string;
  display_name: string;
  email: string;
  role: Role;
  password_hash: string;
  session_version: number;
  must_change_password: boolean;
  disabled: boolean;
  created_at: string;
  updated_at: string;
}

/** What the browser may see about an account. */
export type PublicUser = Omit<AppUser, "password_hash" | "session_version">;
export const publicUser = ({ password_hash: _h, session_version: _v, ...u }: AppUser): PublicUser => u;

export const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/;
export const normUsername = (u: unknown) => (typeof u === "string" ? u.trim().toLowerCase() : "");
export const MIN_PASSWORD = 10;

export function passwordProblem(pw: unknown): string | null {
  if (typeof pw !== "string" || pw.length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters.`;
  if (pw.length > 200) return "That password is too long.";
  return null;
}

// Short cache so every API call does not hit Supabase twice; cleared by every write in this instance.
const byId = new Map<string, { at: number; user: AppUser | null }>();
let adminCache: { at: number; value: boolean } | null = null;
const TTL = 15_000;

export function clearAccountCache() {
  byId.clear();
  adminCache = null;
}

/** An account by id. `fresh` skips the short cache: use it before changing security fields. */
export async function getUser(id: string, fresh = false): Promise<AppUser | null> {
  const hit = byId.get(id);
  if (!fresh && hit && Date.now() - hit.at < TTL) return hit.user;
  const res = await pg(`app_users?id=eq.${encodeURIComponent(id)}&select=*`);
  const user = ((await res.json()) as AppUser[])[0] ?? null;
  byId.set(id, { at: Date.now(), user });
  return user;
}

export async function getUserByUsername(username: string): Promise<AppUser | null> {
  const res = await pg(`app_users?username=eq.${encodeURIComponent(normUsername(username))}&select=*`);
  return ((await res.json()) as AppUser[])[0] ?? null;
}

export async function listUsers(): Promise<AppUser[]> {
  const res = await pg("app_users?select=*&order=created_at.asc");
  return res.json();
}

// Set once this server instance has seen accounts in use (an active admin, or a valid personal
// sign-in). From then on even a configuration error fails closed.
let accountsSeen = false;
export function noteAccountsInUse() {
  accountsSeen = true;
}

/**
 * Accounts are "on" once at least one active admin exists. Until then (and again if every admin is
 * removed, as a recovery path) the shared team password is what signs people in.
 *
 * If the database cannot be checked the answer is unknown, and callers answer 503 (fail closed): the
 * old team password must not come back during an outage. One exception keeps the team able to sign
 * in while Supabase is misconfigured (wrong URL or key, before accounts were ever seen here):
 * personal accounts cannot work then either. Settings asks admins to delete APP_PASSWORD once
 * accounts exist, which closes that too.
 */
export async function accountsEnabled(): Promise<boolean> {
  if (adminCache && Date.now() - adminCache.at < TTL) return adminCache.value;
  const schema = await schemaStatus();
  if (schema.error) {
    const config = schema.errorStatus === 400 || schema.errorStatus === 401 || schema.errorStatus === 403;
    if (config && !accountsSeen && appPassword()) return false; // not cached: checked again next time
    throw new PgError(`Cannot check accounts: ${schema.error}`, 503);
  }
  // Accounts were in use here and their tables now look missing: something is wrong, not "no accounts".
  if (!schema.v2 && accountsSeen) throw new PgError("Cannot check accounts: the account tables are not reachable.", 503);
  let value = false;
  if (schema.v2) {
    const res = await pg("app_users?role=eq.admin&disabled=eq.false&select=id&limit=1");
    value = ((await res.json()) as unknown[]).length > 0;
  }
  if (value) accountsSeen = true;
  adminCache = { at: Date.now(), value };
  return value;
}

export async function activeAdminCount(): Promise<number> {
  const res = await pg("app_users?role=eq.admin&disabled=eq.false&select=id");
  return ((await res.json()) as unknown[]).length;
}

export async function createUser(input: {
  username: string;
  displayName: string;
  email?: string;
  role: Role;
  password: string;
  mustChange: boolean;
}): Promise<AppUser> {
  const username = normUsername(input.username);
  if (!USERNAME_RE.test(username)) throw new PgError("Usernames use 2–32 lowercase letters, digits, dots, dashes or underscores.", 400);
  const row = {
    id: randomUUID(),
    username,
    display_name: input.displayName.trim().slice(0, 80) || username,
    email: (input.email ?? "").trim().slice(0, 200),
    role: input.role,
    password_hash: await hashPassword(input.password),
    must_change_password: input.mustChange,
  };
  try {
    const res = await pg("app_users?select=*", { method: "POST", prefer: "return=representation", body: JSON.stringify(row) });
    clearAccountCache();
    return ((await res.json()) as AppUser[])[0];
  } catch (e) {
    if (e instanceof PgError && (e.code === "23505" || e.status === 409)) throw new PgError(`The username "${username}" is already taken.`, 409);
    throw e;
  }
}

/**
 * Updates an account. With `ifSessionVersion`, only if its session_version is still that value
 * (returns null otherwise), so two sign-outs or password changes at once cannot reuse a version.
 */
export async function updateUser(
  id: string,
  patch: Partial<Omit<AppUser, "id" | "created_at">>,
  opts: { ifSessionVersion?: number } = {},
): Promise<AppUser | null> {
  if (patch.username !== undefined) {
    patch.username = normUsername(patch.username);
    if (!USERNAME_RE.test(patch.username)) throw new PgError("Usernames use 2–32 lowercase letters, digits, dots, dashes or underscores.", 400);
  }
  try {
    const cond = opts.ifSessionVersion !== undefined ? `&session_version=eq.${Math.floor(opts.ifSessionVersion)}` : "";
    const res = await pg(`app_users?id=eq.${encodeURIComponent(id)}${cond}&select=*`, {
      method: "PATCH",
      prefer: "return=representation",
      body: JSON.stringify({ ...patch, updated_at: new Date().toISOString() }),
    });
    clearAccountCache();
    return ((await res.json()) as AppUser[])[0] ?? null;
  } catch (e) {
    lastAdminError(e);
    if (e instanceof PgError && (e.code === "23505" || e.status === 409)) throw new PgError(`The username "${patch.username}" is already taken.`, 409);
    throw e;
  }
}

export async function deleteUser(id: string) {
  try {
    await pg(`app_users?id=eq.${encodeURIComponent(id)}`, { method: "DELETE", prefer: "return=minimal" });
  } catch (e) {
    lastAdminError(e);
    throw e;
  }
  clearAccountCache();
}

/** The database refused to remove the last active admin (supabase/schema.sql, app_users_keep_admin). */
function lastAdminError(e: unknown) {
  if (e instanceof PgError && e.code === "P0001" && /last active admin/.test(e.message)) {
    clearAccountCache();
    throw new PgError("This is the last active admin. Make someone else admin first.", 409);
  }
}
