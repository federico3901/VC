// OAuth 2.1 for AI connections (MCP authorization spec): Claude (or another AI app) registers
// itself, a team member signs in and approves it with a permission (read only / read and change),
// and the app issues short-lived access tokens plus rotating refresh tokens. Only hashes of codes
// and tokens are stored. A "connection" is one approved (app, person) pair: Settings shows it with
// its permission, last use and a Revoke button; changing the permission applies immediately.
import "server-only";
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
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

const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];

/** https anywhere, or http only on this machine (CLI tools such as Claude Code listen on localhost). */
export function validRedirectUri(uri: unknown): uri is string {
  if (typeof uri !== "string" || uri.length > 2000) return false;
  try {
    const u = new URL(uri);
    if (u.hash) return false;
    if (u.protocol === "https:") return true;
    return u.protocol === "http:" && LOOPBACK.includes(u.hostname);
  } catch {
    return false;
  }
}

/**
 * Whether `requested` is one of the app's return addresses. Exact match, except that an app on this
 * computer (http://localhost) may use any port, as it picks a free one each time (RFC 8252 §7.3).
 */
export function redirectAllowed(registered: string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  let r: URL;
  try {
    r = new URL(requested);
  } catch {
    return false;
  }
  if (r.protocol !== "http:" || !LOOPBACK.includes(r.hostname)) return false;
  return registered.some((uri) => {
    try {
      const u = new URL(uri);
      return u.protocol === "http:" && u.hostname === r.hostname && u.pathname === r.pathname && u.search === r.search;
    } catch {
      return false;
    }
  });
}

/** An app's self-chosen name, as shown on the consent page: no control, invisible or direction characters. */
export function cleanClientName(name: string): string {
  return name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").replace(/\s+/g, " ").trim().slice(0, 100);
}

// ---- clients (dynamic client registration, RFC 7591) ----

export async function registerClient(input: { name: string; redirectUris: string[]; confidential: boolean }) {
  const secret = input.confidential ? randomToken() : null;
  const row = {
    client_id: `tic_${randomToken(18)}`,
    client_name: cleanClientName(input.name) || "AI app",
    redirect_uris: input.redirectUris,
    secret_hash: secret ? sha256(secret) : null,
  };
  const res = await pg("ai_clients?select=*", { method: "POST", prefer: "return=representation", body: JSON.stringify(row) });
  return { client: ((await res.json()) as AiClient[])[0], secret };
}

/** A registered app (tic_…), or an app identified by its metadata document URL (see below). */
export async function getClient(clientId: string): Promise<AiClient | null> {
  if (isMetadataClientId(clientId)) return metadataClient(clientId);
  if (typeof clientId !== "string" || !/^tic_[A-Za-z0-9_-]{10,64}$/.test(clientId)) return null;
  const res = await pg(`ai_clients?client_id=eq.${enc(clientId)}&select=*`);
  return ((await res.json()) as AiClient[])[0] ?? null;
}

/**
 * The client at the token endpoint. An app identified by a metadata document is public (no secret)
 * and its codes and refresh tokens are bound to its client_id, so the document is not fetched again
 * there: an anonymous caller cannot make this server fetch URLs.
 */
export async function getTokenClient(clientId: string): Promise<AiClient | null> {
  if (!isMetadataClientId(clientId)) return getClient(clientId);
  return { client_id: clientId, client_name: "", redirect_uris: [], secret_hash: null, created_at: "" };
}

// ---- clients identified by a metadata document (CIMD: MCP authorization spec 2025-11-25,
// draft-ietf-oauth-client-id-metadata-document) ----
// Claude's own OAuth client: its client_id is an https URL serving a JSON document with its name and
// return addresses (https://claude.ai/oauth/mcp-oauth-client-metadata). Nothing is stored: the
// document is fetched when someone approves the app, and cached briefly.

/** An https URL with a path, in canonical form, on the default port, without credentials or fragment. */
export function isMetadataClientId(id: unknown): id is string {
  if (typeof id !== "string" || id.length > 500 || !id.startsWith("https://")) return false;
  try {
    const u = new URL(id);
    return u.href === id && u.pathname.length > 1 && !u.hash && !u.username && !u.password && !u.port && !!u.hostname;
  } catch {
    return false;
  }
}

/** Private, loopback, link-local and other non-public addresses: never fetched. */
function privateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  if (v === 6) {
    const x = ip.toLowerCase();
    if (x === "::" || x === "::1") return true;
    const mapped = x.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return privateAddress(mapped[1]);
    return /^(fc|fd|fe[89ab]|ff)/.test(x) || x.startsWith("64:ff9b:") || x.startsWith("2001:db8:");
  }
  return true;
}

const MAX_DOC = 5 * 1024;
const docCache = new Map<string, { until: number; client: AiClient | null; error?: string }>();

class ClientDocError extends Error {}

async function fetchClientDocument(id: string): Promise<{ doc: unknown; maxAge: number }> {
  const host = new URL(id).hostname;
  if (isIP(host.replace(/^\[|\]$/g, "")) || host === "localhost" || !host.includes(".") || /\.(local|internal|localhost)$/.test(host))
    throw new ClientDocError("The app's address is not a public web address.");
  const addrs = await lookup(host, { all: true }).catch(() => []);
  if (!addrs.length || addrs.some((a) => privateAddress(a.address))) throw new ClientDocError("The app's address is not a public web address.");
  const res = await fetch(id, {
    headers: { Accept: "application/json" },
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(5000),
  }).catch(() => null);
  if (!res || !res.ok || !res.body) throw new ClientDocError("The app's description could not be downloaded.");
  // Read at most MAX_DOC bytes.
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_DOC) {
      void reader.cancel().catch(() => {});
      throw new ClientDocError("The app's description is too large.");
    }
    chunks.push(value);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ClientDocError("The app's description is not valid JSON.");
  }
  const m = /max-age=(\d+)/.exec(res.headers.get("cache-control") ?? "");
  return { doc, maxAge: m ? Number(m[1]) : 3600 };
}

/** Checks the document and turns it into a client. Only public clients ("none") are supported. */
export function clientFromDocument(id: string, doc: unknown): AiClient {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new ClientDocError("The app's description is not a JSON object.");
  const d = doc as Record<string, unknown>;
  if (d.client_id !== id) throw new ClientDocError("The app's description does not match its address.");
  const uris = d.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every(validRedirectUri))
    throw new ClientDocError("The app's description has no valid return address.");
  const method = d.token_endpoint_auth_method ?? "none";
  if (method !== "none") throw new ClientDocError(`The app signs in with "${String(method)}", which this server does not support.`);
  if (d.response_types !== undefined && !(Array.isArray(d.response_types) && d.response_types.includes("code")))
    throw new ClientDocError("The app does not use authorization codes.");
  const host = new URL(id).hostname;
  const name = typeof d.client_name === "string" ? cleanClientName(d.client_name) : "";
  return { client_id: id, client_name: name || host, redirect_uris: uris as string[], secret_hash: null, created_at: "" };
}

async function metadataClient(id: string): Promise<AiClient | null> {
  const hit = docCache.get(id);
  if (hit && hit.until > Date.now()) {
    if (hit.error) throw new ClientDocError(hit.error);
    return hit.client;
  }
  try {
    const { doc, maxAge } = await fetchClientDocument(id);
    const client = clientFromDocument(id, doc);
    docCache.set(id, { until: Date.now() + Math.min(Math.max(maxAge, 60), 86_400) * 1000, client });
    if (docCache.size > 100) docCache.delete(docCache.keys().next().value as string);
    return client;
  } catch (e) {
    const error = e instanceof ClientDocError ? e.message : "The app's description could not be read.";
    docCache.set(id, { until: Date.now() + 30_000, client: null, error });
    throw new ClientDocError(error);
  }
}

export const isClientDocError = (e: unknown): e is Error => e instanceof ClientDocError;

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

export function issueCode(connectionId: string, data: { client_id: string; redirect_uri: string; code_challenge: string; resource: string; sv: string }) {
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
