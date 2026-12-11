import "server-only";

/** The app's public origin, e.g. https://vc-five-puce.vercel.app (APP_URL overrides the request's host). */
export function appOrigin(req: Request): string {
  const env = process.env.APP_URL?.trim().replace(/\/+$/, "");
  if (env) return env;
  const url = new URL(req.url);
  const host = req.headers.get("x-forwarded-host")?.split(",")[0].trim() || req.headers.get("host") || url.host;
  const proto = req.headers.get("x-forwarded-proto")?.split(",")[0].trim() || url.protocol.replace(":", "");
  return `${proto}://${host}`;
}

export const mcpResource = (origin: string) => `${origin}/api/mcp`;

/**
 * The address to give people and AI apps: APP_URL, else the production domain on Vercel. Links of a
 * single deployment (vc-abc123-team.vercel.app) change on every deploy and sit behind Vercel's login.
 */
export function publicOrigin(req: Request): string {
  if (process.env.APP_URL?.trim()) return appOrigin(req);
  const prod = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
  return prod && /^[a-z0-9.-]+(:\d+)?$/i.test(prod) ? `https://${prod}` : appOrigin(req);
}

/** Accepts the MCP URL as people paste it (with or without a trailing slash). */
export function isOurResource(resource: string | null | undefined, origin: string): boolean {
  if (!resource) return true;
  const r = resource.trim().replace(/\/+$/, "");
  return r === mcpResource(origin) || r === origin;
}

// Tiny per-instance rate limiter for the public OAuth endpoints (registration, token).
const hits = new Map<string, number[]>();
export function rateLimited(req: Request, bucket: string, max: number, windowMs = 60_000): boolean {
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0].trim() || req.headers.get("x-real-ip") || "?";
  const key = `${bucket}:${ip}`;
  const now = Date.now();
  const list = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  list.push(now);
  hits.set(key, list);
  if (hits.size > 5000) hits.delete(hits.keys().next().value as string);
  return list.length > max;
}

export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, MCP-Protocol-Version",
};
