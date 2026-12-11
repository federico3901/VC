// Save receipts. The browser gives each dossier save an id (header X-Save-Id); once the save has been
// applied, the id is recorded here. A page that closed while a save was on its way never saw the
// answer: at its next load it asks which of those saves went through, so the work it kept is replayed
// on top of the right copy (lib/store.tsx). A receipt is proof that a save was applied; its absence
// is not proof of the contrary (it is written after the save, and may fail). Stored in the
// activity-log table, hidden from Activity, and kept for 35 days (the browser drops unsaved work
// after 30).
import "server-only";
import { pg } from "@/lib/supabase";
import { actorOf, logEvent } from "./audit";
import { schemaStatus } from "./schema";
import type { Session } from "./session";

export const RECEIPT = "dossier.save_receipt";
const KEEP_MS = 35 * 86_400_000;
const ID = /^[A-Za-z0-9_-]{16,64}$/;

export const validSaveId = (v: unknown): v is string => typeof v === "string" && ID.test(v);

/** Records that save `saveId` was applied. Never throws: without a receipt a later replay treats the save as uncertain. */
export async function recordSave(saveId: string | null | undefined, dossierId: string, rev: number | null, s: Session) {
  if (!validSaveId(saveId)) return;
  try {
    if (!(await schemaStatus()).v2) return;
  } catch {
    return;
  }
  await logEvent({ ...actorOf(s), via: "", action: RECEIPT, dossier_id: dossierId, summary: saveId, changes: { rev } });
  if (Math.random() < 0.02) {
    try {
      const before = new Date(Date.now() - KEEP_MS).toISOString();
      await pg(`audit_log?action=eq.${RECEIPT}&at=lt.${encodeURIComponent(before)}`, { method: "DELETE", prefer: "return=minimal" });
    } catch {}
  }
}

/** Which of these saves were applied; null when that cannot be told (no activity-log table, database error). */
export async function landedSaves(ids: string[]): Promise<string[] | null> {
  const wanted = [...new Set(ids.filter(validSaveId))].slice(0, 100);
  if (!wanted.length) return [];
  try {
    if (!(await schemaStatus()).v2) return null;
    const res = await pg(`audit_log?select=summary&action=eq.${RECEIPT}&summary=in.(${wanted.join(",")})`);
    const rows = (await res.json()) as { summary?: unknown }[];
    return rows.map((r) => r.summary).filter((x): x is string => typeof x === "string");
  } catch {
    return null;
  }
}
