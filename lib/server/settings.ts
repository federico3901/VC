// Settings stored in Supabase (`app_settings`), edited from Settings → Connections.
// The Notion connection set here wins over the NOTION_TOKEN / NOTION_DEALFLOW_DB variables on
// Vercel, which stay as the fallback. Secrets are stored encrypted.
import "server-only";
import { pg } from "@/lib/supabase";
import { decryptSecret, encryptSecret } from "./crypto";
import { schemaStatus } from "./schema";

export interface NotionSetting {
  token_enc: string;
  token_hint: string; // last 4 characters, to recognise it
  db: string;
  db_title?: string;
  updated_by: string;
  updated_at: string;
}

async function getSetting<T>(key: string): Promise<T | null> {
  const res = await pg(`app_settings?key=eq.${encodeURIComponent(key)}&select=value`);
  return (((await res.json()) as { value: T }[])[0]?.value ?? null) as T | null;
}

async function putSetting(key: string, value: unknown) {
  await pg("app_settings?on_conflict=key", {
    method: "POST",
    prefer: "resolution=merge-duplicates,return=minimal",
    body: JSON.stringify([{ key, value, updated_at: new Date().toISOString() }]),
  });
}

async function deleteSetting(key: string) {
  await pg(`app_settings?key=eq.${encodeURIComponent(key)}`, { method: "DELETE", prefer: "return=minimal" });
}

let notionCache: { at: number; value: NotionSetting | null } | null = null;

export async function getNotionSetting(): Promise<NotionSetting | null> {
  if (notionCache && Date.now() - notionCache.at < 30_000) return notionCache.value;
  let value: NotionSetting | null = null;
  try {
    if ((await schemaStatus()).v2) value = await getSetting<NotionSetting>("notion");
  } catch {
    value = null; // database unreachable: fall back to the environment variables
  }
  notionCache = { at: Date.now(), value };
  return value;
}

export async function saveNotionSetting(token: string, db: string, dbTitle: string, by: string) {
  const value: NotionSetting = {
    token_enc: encryptSecret(token),
    token_hint: token.slice(-4),
    db,
    db_title: dbTitle,
    updated_by: by,
    updated_at: new Date().toISOString(),
  };
  await putSetting("notion", value);
  notionCache = null;
}

export async function clearNotionSetting() {
  await deleteSetting("notion");
  notionCache = null;
}

/** The saved token in clear, or null if none / unreadable (e.g. the server secret changed). */
export const notionTokenOf = (s: NotionSetting) => decryptSecret(s.token_enc);
