// OAuth 2.1 for AI connections (MCP authorization spec): Claude (or another AI app) registers
// itself, a team member signs in and approves it with a permission (read only / read and change),
// and the app issues short-lived access tokens plus rotating refresh tokens. Only hashes of codes
// and tokens are stored. A "connection" is one approved (app, person) pair: Settings shows it with
// its permission, last use and a Revoke button; changing the permission applies immediately.
import "server-only";
import { randomUUID } from "node:crypto";
import { pg } from "@/lib/supabase";
import { getUser, type AppUser } from "./accounts";
import { randomToken, sha256 } from "./crypto";

export type Scope = "read" | "write";
export const SCOPES: Scope[] = ["read", "write"];

export interface AiClient {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  secret_hash: string | null;
  created_at: string;
}

export interface AiConnection {
  id: string;
  client_id: string;
  client_name: string;
  user_id: string;
  scope: Scope;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

interface TokenRow {
  token_hash: string;
  kind: "code" | "access" | "refresh";
  connection_id: string;
  expires_at: string;
  used_at: string | null;
  data: Record<string, string>;
}

export const ACCESS_TTL = 60 * 60; // 1 hour
const REFRESH_TTL = 60 * 60 * 24 * 90; // 90 days, rotated on every use
const CODE_TTL = 10 * 60;

const enc = encodeURIComponent;
const isoIn = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();

/** https anywhere, or http only on this machine (CLI tools such as Claude Code listen on localhost). */
export function validRedirectUri(uri: unknown): uri is string {
  if (typeof uri !== "string" || uri.length > 2000) return false;
  try {
    const u = new URL(uri);
    if (u.hash) return false;
    if (u.protocol === "https:") return true;
    return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  } catch {
    return false;
  }
}

// ---- clients (dynamic client registration, RFC 7591) ----

export async function registerClient(input: { name: string; redirectUris: string[]; confidential: boolean }) {
  const secret = input.confidential ? randomToken() : null;
  const row = {
    client_id: `tic_${randomToken(18)}`,
    client_name: input.name.trim().slice(0, 100) || "AI app",
    redirect_uris: input.redirectUris,
    secret_hash: secret ? sha256(secret) : null,
  };
  const res = await pg("ai_clients?select=*", { method: "POST", prefer: "return=representation", body: JSON.stringify(row) });
  return { client: ((await res.json()) as AiClient[])[0], secret };
}

export async function getClient(clientId: string): Promise<AiClient | null> {
  if (typeof clientId !== "string" || !/^tic_[A-Za-z0-9_-]{10,64}$/.test(clientId)) return null;
  const res = await pg(`ai_clients?client_id=eq.${enc(clientId)}&select=*`);
  return ((await res.json()) as AiClient[])[0] ?? null;
}

// ---- connections ----

export async function getConnection(id: string): Promise<AiConnection | null> {
  const res = await pg(`ai_connections?id=eq.${enc(id)}&select=*`);
  return ((await res.json()) as AiConnection[])[0] ?? null;
}

/** One connection per (app, person): approving again updates its permission instead of adding one. */
export async function upsertConnection(client: AiClient, userId: string, scope: Scope): Promise<AiConnection> {
  const res = await pg(
    `ai_connections?client_id=eq.${enc(client.client_id)}&user_id=eq.${enc(userId)}&revoked_at=is.null&select=*&limit=1`,
  );
  const existing = ((await res.json()) as AiConnection[])[0];
  if (existing) {
    const upd = await pg(`ai_connections?id=eq.${enc(existing.id)}&select=*`, {
      method: "PATCH",
      prefer: "return=representation",
      body: JSON.stringify({ scope }),
    });
    clearTokenCache();
    return ((await upd.json()) as AiConnection[])[0];
  }
  const row = { id: randomUUID(), client_id: client.client_id, client_name: client.client_name, user_id: userId, scope };
  const ins = await pg("ai_connections?select=*", { method: "POST", prefer: "return=representation", body: JSON.stringify(row) });
  return ((await ins.json()) as AiConnection[])[0];
}

export async function listConnections(userId?: string): Promise<AiConnection[]> {
  const filter = userId ? `&user_id=eq.${enc(userId)}` : "";
  const res = await pg(`ai_connections?revoked_at=is.null${filter}&select=*&order=created_at.desc`);
  return res.json();
}

export async function setConnectionScope(id: string, scope: Scope) {
  await pg(`ai_connections?id=eq.${enc(id)}`, { method: "PATCH", prefer: "return=minimal", body: JSON.stringify({ scope }) });
  clearTokenCache();
}

export async function revokeConnection(id: string) {
  await pg(`ai_connections?id=eq.${enc(id)}`, {
    method: "PATCH",
    prefer: "return=minimal",
    body: JSON.stringify({ revoked_at: new Date().toISOString() }),
  });
  await pg(`ai_tokens?connection_id=eq.${enc(id)}`, { method: "DELETE", prefer: "return=minimal" });
  clearTokenCache();
}

export async function revokeUserConnections(userId: string) {
  for (const c of await listConnections(userId)) await revokeConnection(c.id);
}

const touched = new Map<string, number>();
/** Records "last used", at most every few minutes per connection. */
export async function touchConnection(id: string) {
  const last = touched.get(id) ?? 0;
  if (Date.now() - last < 5 * 60_000) return;
  touched.set(id, Date.now());
  try {
    await pg(`ai_connections?id=eq.${enc(id)}`, {
      method: "PATCH",
      prefer: "return=minimal",
      body: JSON.stringify({ last_used_at: new Date().toISOString() }),
    });
  } catch {}
}

// ---- codes and tokens ----

async function storeToken(kind: TokenRow["kind"], connectionId: string, ttl: number, data: Record<string, string>) {
  const token = randomToken();
  await pg("ai_tokens", {
    method: "POST",
    prefer: "return=minimal",
    body: JSON.stringify({ token_hash: sha256(token), kind, connection_id: connectionId, expires_at: isoIn(ttl), data }),
  });
  return token;
}

export function issueCode(connectionId: string, data: { client_id: string; redirect_uri: string; code_challenge: string; resource: string }) {
  return storeToken("code", connectionId, CODE_TTL, data);
}

/** Marks a code or refresh token used, exactly once; returns its row, or null if unknown, used or expired. */
async function consume(token: string, kind: "code" | "refresh"): Promise<TokenRow | null> {
  if (typeof token !== "string" || token.length < 20 || token.length > 200) return null;
  const res = await pg(`ai_tokens?token_hash=eq.${enc(sha256(token))}&kind=eq.${kind}&used_at=is.null&select=*`, {
    method: "PATCH",
    prefer: "return=representation",
    body: JSON.stringify({ used_at: new Date().toISOString() }),
  });
  const row = ((await res.json()) as TokenRow[])[0];
  if (!row) {
    await detectReplay(token, kind);
    return null;
  }
  if (new Date(row.expires_at).getTime() < Date.now()) return null;
  return row;
}

/**
 * A code or refresh token presented again well after its first use may have been stolen: end every
 * token of that connection (the person simply connects again). A short grace period lets a client
 * retry a request whose answer it lost without being disconnected.
 */
async function detectReplay(token: string, kind: "code" | "refresh") {
  try {
    const res = await pg(`ai_tokens?token_hash=eq.${enc(sha256(token))}&kind=eq.${kind}&select=connection_id,used_at`);
    const seen = ((await res.json()) as { connection_id: string; used_at: string | null }[])[0];
    if (seen?.used_at && Date.now() - new Date(seen.used_at).getTime() > 60_000) {
      await pg(`ai_tokens?connection_id=eq.${enc(seen.connection_id)}`, { method: "DELETE", prefer: "return=minimal" });
      clearTokenCache();
    }
  } catch {}
}

export const consumeCode = (code: string) => consume(code, "code");
export const consumeRefresh = (token: string) => consume(token, "refresh");

export async function issueTokens(connectionId: string, clientId: string) {
  // Housekeeping: drop this connection's expired codes and tokens.
  try {
    await pg(`ai_tokens?connection_id=eq.${enc(connectionId)}&expires_at=lt.${enc(new Date().toISOString())}`, {
      method: "DELETE",
      prefer: "return=minimal",
    });
  } catch {}
  const access = await storeToken("access", connectionId, ACCESS_TTL, { client_id: clientId });
  const refresh = await storeToken("refresh", connectionId, REFRESH_TTL, { client_id: clientId });
  return { access, refresh, expiresIn: ACCESS_TTL };
}

export interface AiAuth {
  connection: AiConnection;
  user: AppUser;
}

// Access tokens are checked on every MCP request; a short cache keeps that cheap. Revoking or
// changing a permission in this instance clears it; other instances follow within seconds.
const tokenCache = new Map<string, { at: number; auth: AiAuth | null }>();
function clearTokenCache() {
  tokenCache.clear();
}

export async function verifyAccessToken(token: string): Promise<AiAuth | null> {
  if (typeof token !== "string" || token.length < 20 || token.length > 200) return null;
  const hash = sha256(token);
  const hit = tokenCache.get(hash);
  if (hit && Date.now() - hit.at < 10_000) return hit.auth;
  const res = await pg(`ai_tokens?token_hash=eq.${enc(hash)}&kind=eq.access&select=*`);
  const row = ((await res.json()) as TokenRow[])[0];
  let auth: AiAuth | null = null;
  if (row && new Date(row.expires_at).getTime() > Date.now()) {
    const connection = await getConnection(row.connection_id);
    const user = connection && !connection.revoked_at ? await getUser(connection.user_id) : null;
    if (connection && user && !user.disabled) auth = { connection, user };
  }
  tokenCache.set(hash, { at: Date.now(), auth });
  if (tokenCache.size > 500) tokenCache.delete(tokenCache.keys().next().value as string);
  return auth;
}
