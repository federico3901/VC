// Activity log (Settings → Activity): changes made through AI connections, plus account and
// connection changes. Writing it never blocks the change itself.
import "server-only";
import { pg } from "@/lib/supabase";
import type { Session } from "./session";

export interface AuditEntry {
  id?: number;
  at?: string;
  actor_type: "user" | "ai" | "team";
  actor_id: string;
  actor_name: string;
  via: string; // e.g. "Claude" for AI connections, "" for the app itself
  action: string; // e.g. "update_company_fields", "user.create"
  dossier_id?: string | null;
  summary: string;
  changes?: unknown;
}

export async function logEvent(e: AuditEntry) {
  try {
    await pg("audit_log", { method: "POST", prefer: "return=minimal", body: JSON.stringify(e) });
  } catch (err) {
    console.error("audit log write failed", (err as Error).message);
  }
}

export const actorOf = (s: Session): Pick<AuditEntry, "actor_type" | "actor_id" | "actor_name"> =>
  s.kind === "user"
    ? { actor_type: "user", actor_id: s.user.id, actor_name: s.name }
    : { actor_type: "team", actor_id: "", actor_name: "Team password" };

export async function listEvents(opts: { limit?: number; before?: number; dossierId?: string; actorId?: string } = {}) {
  // Save receipts (lib/server/receipts.ts) share the table but are not activity.
  const q = ["select=*", "action=neq.dossier.save_receipt", "order=id.desc", `limit=${Math.min(Math.max(opts.limit ?? 50, 1), 200)}`];
  if (opts.before) q.push(`id=lt.${Math.floor(opts.before)}`);
  if (opts.dossierId) q.push(`dossier_id=eq.${encodeURIComponent(opts.dossierId)}`);
  if (opts.actorId) q.push(`actor_id=eq.${encodeURIComponent(opts.actorId)}`);
  const res = await pg(`audit_log?${q.join("&")}`);
  return (await res.json()) as AuditEntry[];
}
