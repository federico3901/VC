"use client";

// Dossier store.
// - With Supabase configured (see README) dossiers live in the shared `dossiers` table: each change is
//   saved to the server, and changes made elsewhere (teammates, Claude) are picked up when the window
//   regains focus and every few seconds while it is visible. Saves carry the revision they started
//   from: if someone saved in between, both changes are merged (lib/merge.ts) instead of one
//   silently overwriting the other. The browser keeps a local copy as a cache, and a journal of the
//   work the server has not confirmed yet, so nothing is lost on reload, sign-out or an outage.
// - Without Supabase everything stays in this browser's localStorage, as before.
// Tabs of the same browser follow each other's changes instead of overwriting them.
import { usePathname } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { changedPaths, merge3, ownBase, same } from "./merge";
import { emptyStartup, normalizeStartup } from "./model";
import { canon, withRowIds } from "./rowid";
import { withStageHistory } from "./process";
import { sampleStartups } from "./sample";
import type { Startup } from "./types";

export const KEY = "topline.intake.v1";
const SYNCED = `${KEY}.cloud-synced`; // set once this browser's local data has been uploaded

export type Backend = "loading" | "local" | "supabase";
export type SyncState = "idle" | "saving" | "error";

interface Store {
  ready: boolean;
  startups: Startup[];
  backend: Backend;
  sync: SyncState;
  syncError: string | null;
  get: (id: string) => Startup | undefined;
  /** `basedOn`: the copy `s` was built from, if it may be older than the current one (keeps changes made meanwhile). */
  save: (s: Startup, basedOn?: Startup) => void;
  update: (id: string, fn: (s: Startup) => Startup) => void;
  remove: (id: string) => void;
  removeMany: (ids: string[]) => void;
  reset: () => void;
}

const Ctx = createContext<Store | null>(null);

function readLocal(raw: string | null): Startup[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    // Older saves are upgraded to the current shape; nothing is dropped.
    return Array.isArray(parsed) ? parsed.map(normalizeStartup) : null;
  } catch {
    // Never let unreadable data be replaced silently: keep a copy aside.
    try {
      localStorage.setItem(`${KEY}.unreadable-${Date.now()}`, raw);
    } catch {}
    return null;
  }
}

/** The session ended (401), or a temporary password must be changed first (403): saves cannot go through. */
class SignedOut extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

function failure(res: Response, json: { error?: string; mustChangePassword?: boolean }) {
  if (res.status === 401) return new SignedOut(401, "Signed out. Sign in again to save your changes.");
  if (res.status === 403 && json.mustChangePassword) return new SignedOut(403, json.error ?? "Choose your own password first.");
  return new Error(json.error ?? `HTTP ${res.status}`);
}

async function api(path: string, init?: RequestInit) {
  const res = await fetch(path, { ...init, headers: { "Content-Type": "application/json" }, cache: "no-store" });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw failure(res, json);
  return json;
}

// ---- journal of work the server has not confirmed yet ----
// Every edit or deletion is written here until the server acknowledges it, so a reload, a closed tab,
// an ended session or an outage at page load never throws it away: the next successful load merges
// it into the server copy and saves it. Each tab replaces only its own entries.
const PENDING = `${KEY}.pending`;
const LEGACY_UNSAVED = `${KEY}.unsaved`; // the previous format (edits kept after a sign-out)

export interface PendingEntry {
  tab: string;
  who?: string | null; // the account that made it (null: unknown, e.g. the cloud was unreachable)
  at?: string; // when it was last edited
  id: string;
  kind: "save" | "delete";
  data?: Startup;
  base?: Startup | null; // the copy the edit started from (null: created here)
  rev?: number | null; // its server revision (null: unknown, e.g. created here or made offline)
  // Saves of this company that may have gone through without this page seeing the answer (on their
  // way when this was written, or failed with no answer), oldest first: the save's id (the server keeps
  // a receipt of applied saves), the revision it was based on, and the copy it carried: `data` with the
  // top-level fields `set` (as indexes into `vals`, which holds each different value once) and
  // without those in `unset`.
  attempts?: AttemptRecord[];
  vals?: unknown[];
  // The same for versions before `attempts` (still written for them: whole copies, fewer of them).
  tries?: SaveTry[];
  // Earlier formats: one save on its way (exactly `data`, or `sentData`).
  sent?: boolean;
  sentId?: string;
  sentRev?: number | null;
  sentData?: Startup;
  // A deletion made while the server could not be reached: the journal's work the view showed on the
  // company deleted (those entries, by tab, id and time), deleted with it wherever it belongs; other
  // work on that company in the journal was not seen and is kept (see toApply). Empty: none was shown.
  covers?: { tab: string; id: string; at?: string }[];
  // A save: when its tab last changed each part of the company (by hand, or the work it took over;
  // parts never changed are not listed), by path (see pathKey). Without it, all count as changed at `at`.
  fieldAt?: Record<string, string>;
  // A save holding the journal work a load took over (that load's save got no answer): those entries
  // (tab, id, time, and what they took over in turn). A deletion that covers all of them covers it.
  took?: Took[];
}

export interface Took {
  tab: string;
  id: string;
  at?: string;
  took?: Took[];
}

export interface SaveTry {
  id?: string;
  ids?: string[]; // other saves that carried the same copy
  rev: number | null;
  data?: Startup; // the copy it carried, if not the entry's `data`
  set?: Record<string, unknown>; // or (format of one earlier version): `data` with these top-level fields…
  unset?: string[]; // …and without these
  gone?: Gone;
}

export interface AttemptRecord {
  id: string;
  ids?: string[];
  rev: number | null;
  set?: Record<string, number>;
  unset?: string[];
  gone?: Gone;
}

/**
 * Saves with no answer that were no longer kept (too many): digests of the copies they carried, and
 * of each of their top-level field values. A server copy, or field value, with one of these digests
 * came from one of our saves. `vals`: those top-level values themselves (each once, the latest up to
 * GONE_VALS characters), so that a row or sub-field one of them carried is still known to be ours
 * when someone else changed another part of the same field.
 */
export interface Gone {
  whole: string[];
  fields: Record<string, string[]>;
  vals?: [string, unknown][];
}
const GONE_VALS = 400_000;
const digest = (v: unknown) => fingerprint(JSON.stringify(canon(v)));
function addGone(into: { gone?: Gone }, copy: Record<string, unknown>, withValues: boolean) {
  const g = (into.gone ??= { whole: [], fields: {} });
  const add = (list: string[], d: string) => (list.includes(d) ? list : [...list, d].slice(-50));
  g.whole = add(g.whole, digest(copy));
  for (const [k, v] of Object.entries(copy)) g.fields[k] = add(g.fields[k] ?? [], digest(v));
  if (!withValues) return;
  const vals = [...(g.vals ?? [])];
  const seen = new Set(vals.map(([k, v]) => `${k}\u0000${JSON.stringify(v)}`));
  for (const [k, v] of Object.entries(copy)) {
    const key = `${k}\u0000${JSON.stringify(v)}`;
    if (!seen.has(key)) (seen.add(key), vals.push([k, v]));
  }
  let size = vals.reduce((n, [k, v]) => n + k.length + JSON.stringify(v ?? null).length, 0);
  while (size > GONE_VALS && vals.length) {
    const [k, v] = vals.shift()!;
    size -= k.length + JSON.stringify(v ?? null).length;
  }
  g.vals = vals;
}
/** A copy of `g` (its lists not shared), without the values unless `withValues`. */
const copyGone = (g: Gone, withValues: boolean): Gone => ({
  whole: [...g.whole],
  fields: { ...g.fields },
  ...(withValues && g.vals ? { vals: [...g.vals] } : {}),
});
/**
 * What saves no longer kept carried, as partial copies (see ownBase): the values of `theirs` with one
 * of their digests, and each value kept.
 */
function goneCopies(g: Gone | undefined, theirs: Startup): Record<string, unknown>[] {
  if (!g || typeof g !== "object") return [];
  const out: Record<string, unknown>[] = [];
  const part: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(theirs)) if (g.fields?.[k]?.includes(digest(v))) part[k] = v;
  if (Object.keys(part).length) out.push(part);
  for (const kv of Array.isArray(g.vals) ? g.vals : [])
    if (Array.isArray(kv) && typeof kv[0] === "string" && kv[1] !== undefined) out.push({ [kv[0]]: kv[1] });
  return out;
}

const idsOf = (t: SaveTry) => [t.id, ...(Array.isArray(t.ids) ? t.ids : [])].filter((x): x is string => typeof x === "string");
const triesOf = (e: PendingEntry): SaveTry[] => {
  if (Array.isArray(e.attempts) && e.data) {
    const vals = Array.isArray(e.vals) ? e.vals : [];
    return e.attempts
      .filter((a) => !!a && typeof a === "object")
      .map((a) => {
        const data: Record<string, unknown> = { ...e.data };
        for (const [k, i] of Object.entries(a.set ?? {})) data[k] = vals[i];
        for (const k of a.unset ?? []) delete data[k];
        return { id: a.id, ids: a.ids, rev: a.rev ?? null, data: data as unknown as Startup, gone: a.gone };
      });
  }
  if (!Array.isArray(e.tries)) return e.sent || e.sentId ? [{ id: e.sentId, rev: e.sentRev ?? null, data: e.sentData }] : [];
  return e.tries
    .filter((t) => !!t && typeof t === "object")
    .map((t) => {
      if ((!t.set && !t.unset) || !e.data) return t;
      const data: Record<string, unknown> = { ...e.data, ...(t.set ?? {}) };
      for (const k of t.unset ?? []) delete data[k];
      return { ...t, data: data as unknown as Startup };
    });
};

// Replayed later than this, an edit only fills fields nobody else changed meanwhile: on fields both
// sides changed, the server's (newer) value stays, and a company deleted meanwhile stays deleted.
// Older than KEEP_DAYS, it is dropped.
const FRESH_MS = 60 * 60_000;
const KEEP_DAYS = 30;

let tabId: string | null = null;
const thisTab = () => (tabId ??= `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);

// Open tabs say they are alive every 20 s (hidden tabs may run timers only once a minute). A tab's
// journal entries are replayed by another tab only once it is gone: while it is open it saves them
// itself, and replaying a snapshot of them elsewhere could overwrite what it saves next.
const TABS = `${KEY}.tabs`;
const ALIVE_MS = 150_000;
function readTabs(): Record<string, number> {
  try {
    const j = JSON.parse(localStorage.getItem(TABS) || "{}");
    return j && typeof j === "object" && !Array.isArray(j) ? j : {};
  } catch {
    return {};
  }
}
function beat(alive = true) {
  try {
    const now = Date.now();
    const tabs = readTabs();
    for (const [k, v] of Object.entries(tabs)) if (typeof v !== "number" || now - v > ALIVE_MS) delete tabs[k];
    if (alive) tabs[thisTab()] = now;
    else delete tabs[thisTab()];
    if (Object.keys(tabs).length) localStorage.setItem(TABS, JSON.stringify(tabs));
    else localStorage.removeItem(TABS);
  } catch {}
}
function liveTabs(): Set<string> {
  const now = Date.now();
  return new Set(Object.entries(readTabs()).filter(([k, v]) => k !== thisTab() && typeof v === "number" && now - v < ALIVE_MS).map(([k]) => k));
}

// The account last signed in here, to label work done while the cloud could not be reached (cleared
// at every sign-in and sign-out), and the server revisions last seen, so that what is deleted or
// edited offline is applied later only to the copy that was seen.
export const YOU = `${KEY}.you`;
const REVS = `${KEY}.revs`;

// Each cached revision is stored with a fingerprint of the copy it belongs to, and used only while the
// cached list (written by whichever tab changed last) holds exactly that copy.
function fingerprint(str: string) {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
const prints = new WeakMap<object, string>();
const printOf = (s: Startup) => {
  let p = prints.get(s);
  if (p === undefined) {
    p = fingerprint(JSON.stringify(s));
    prints.set(s, p);
  }
  return p;
};

/** Remembers the server revision of each copy this tab has (see REVS). */
function cacheRevs(list: Startup[], revs: Map<string, number>) {
  try {
    const out: Record<string, [number, string]> = {};
    for (const s of list) {
      const rev = revs.get(s.id);
      if (rev != null) out[s.id] = [rev, printOf(s)];
    }
    localStorage.setItem(REVS, JSON.stringify(out));
  } catch {}
}

/** The cached revisions that belong to the copies in the cached list `raw`. */
function readCachedRevs(raw: string | null): Map<string, number> {
  const out = new Map<string, number>();
  try {
    const list = raw ? JSON.parse(raw) : null;
    const cached = JSON.parse(localStorage.getItem(REVS) || "{}") as Record<string, unknown>;
    if (!Array.isArray(list) || !cached || typeof cached !== "object") return out;
    for (const item of list) {
      const c = item && typeof item.id === "string" ? cached[item.id] : null;
      if (Array.isArray(c) && typeof c[0] === "number" && c[1] === fingerprint(JSON.stringify(item))) out.set(item.id, c[0]);
    }
  } catch {}
  return out;
}

// Journal entries a load replayed: "tab|id|kind" -> [the entry's time, when it was replayed, a digest
// of its copy, the same whatever its id (copyDigest), 1 once that load's save of it was confirmed].
// Kept KEEP_DAYS; versions before b0bb3b2 do not read it, those since read the first three (the third
// in the format they write; they drop the fifth when they write it, which only forgets a confirmation).
const TAKEN = `${KEY}.taken`;
const takenKey = (e: PendingEntry) => `${e.tab}|${e.id}|${e.kind}`;
// A copy of a company as a digest, whatever its id.
const copyDigest = (s: Startup | null | undefined) => digest(s ? { ...normalizeStartup(s), id: "" } : null);
type Taken = [string, number, string?, string?, 1?];
function readTaken(now: number): Record<string, Taken> {
  const out: Record<string, Taken> = {};
  try {
    const j = JSON.parse(localStorage.getItem(TAKEN) || "{}");
    if (j && typeof j === "object" && !Array.isArray(j))
      for (const [k, v] of Object.entries(j))
        if (Array.isArray(v) && typeof v[0] === "string" && typeof v[1] === "number" && now - v[1] < KEEP_DAYS * 86_400_000)
          out[k] =
            typeof v[2] === "string"
              ? typeof v[3] === "string"
                ? v[4] === 1
                  ? [v[0], v[1], v[2], v[3], 1]
                  : [v[0], v[1], v[2], v[3]]
                : [v[0], v[1], v[2]]
              : [v[0], v[1]];
  } catch {}
  return out;
}
// Did a load replay `w`, the copy this tab last wrote to the journal for the company `id`, and get
// its save confirmed (see TAKEN)? Only then is that copy on the server.
function rebased(id: string, w: { at: string; data: Startup }, taken: Record<string, Taken>) {
  const r = taken[`${thisTab()}|${id}|save`];
  return !!r && r[4] === 1 && r[0] >= w.at && r[2] === digest(w.data);
}
// The copy of the company `id` this tab wrote to the journal that a load replayed and saved (see
// rebased), once it was found to be (`to`): the work typed since is an edit of it.
function replayedCopy(id: string, written: Map<string, Written>, to: Map<string, Startup>, taken?: Record<string, Taken>) {
  const w = written.get(id);
  if (w && rebased(id, w, taken ?? readTaken(Date.now()))) to.set(id, w.to ?? w.data);
  return to.get(id);
}
// The copy of a company this tab last wrote to the journal (`data`, see rebased), when (`at`), and as
// which write (`n`). Once a copy of the server's was merged into the work since, `to` is that copy
// with it merged in too: should a load have replayed and saved `data`, the work is an edit of `to`.
type Written = { at: string; data: Startup; n?: number; to?: Startup };
function mergeIntoWritten(written: Map<string, Written>, id: string, merge: (d: Startup) => Startup) {
  const w = written.get(id);
  if (w) written.set(id, { ...w, to: normalizeStartup(merge(normalizeStartup(w.to ?? w.data))) });
}
// A load's save of the work it took over (`took`, see PendingEntry.took) was confirmed: so is each
// entry's replay recorded in TAKEN (that very one: not a later replay of a newer copy of it).
function confirmTaken(took: Took[] | undefined) {
  if (!took?.length) return;
  const taken = readTaken(Date.now());
  let changed = false;
  const walk = (t: Took, depth: number) => {
    if (!t || typeof t !== "object") return;
    const r = taken[`${t.tab}|${t.id}|save`];
    if (r && typeof r[2] === "string" && typeof r[3] === "string" && r[4] !== 1 && !!t.at && r[0] === t.at) {
      taken[`${t.tab}|${t.id}|save`] = [r[0], r[1], r[2], r[3], 1];
      changed = true;
    }
    if (depth < 8 && Array.isArray(t.took)) for (const u of t.took) walk(u, depth + 1);
  };
  for (const t of took) walk(t, 0);
  try {
    if (changed) localStorage.setItem(TAKEN, JSON.stringify(taken));
  } catch {}
}
function writeTaken(taken: Record<string, Taken>, replayed: PendingEntry[], now: number) {
  for (const e of replayed) {
    if (e.kind !== "save" || typeof e.at !== "string") continue;
    const r = taken[takenKey(e)];
    const d = digest(e.data ?? null);
    const c = copyDigest(e.data);
    if (!r || r[0] < e.at || r[2] !== d || r[3] !== c) taken[takenKey(e)] = [r && r[0] > e.at ? r[0] : e.at, now, d, c];
  }
  try {
    if (Object.keys(taken).length) localStorage.setItem(TAKEN, JSON.stringify(taken));
    else localStorage.removeItem(TAKEN);
  } catch {}
}

// The marks (notes only, see sameNote) of companies created in this browser and deleted while the
// server could not be reached: mark -> when recorded. Work another tab made on a copy of one, never
// sent and not shown by the deletion, re-creates it however late it comes back online (the server
// never had it: no teammate deleted it; see replayJournal). Kept KEEP_DAYS; earlier versions do not
// read it.
const GONE_MADE = `${KEY}.gonemade`;
function readGoneMade(now: number): Record<string, number> {
  const out: Record<string, number> = {};
  try {
    const j = JSON.parse(localStorage.getItem(GONE_MADE) || "{}");
    if (j && typeof j === "object" && !Array.isArray(j))
      for (const [k, v] of Object.entries(j)) if (typeof v === "number" && now - v < KEEP_DAYS * 86_400_000) out[k] = v;
  } catch {}
  return out;
}
// GONE_MADE marks dropped because the company reached the server after all (a confirmed save, or the
// server's copy): mark -> when dropped. Work never sent on a copy holding one was made on a company the
// server had: it no longer re-creates it once deleted (see replayJournal). Kept KEEP_DAYS; earlier
// versions do not read it.
const UP_MADE = `${KEY}.upmade`;
function readUpMade(now: number): Record<string, number> {
  const out: Record<string, number> = {};
  try {
    const j = JSON.parse(localStorage.getItem(UP_MADE) || "{}");
    if (j && typeof j === "object" && !Array.isArray(j))
      for (const [k, v] of Object.entries(j)) if (typeof v === "number" && now - v < KEEP_DAYS * 86_400_000) out[k] = v;
  } catch {}
  return out;
}
function noteGoneMade(m: string[], now: number, drop = false) {
  if (!m.length) return;
  const g = readGoneMade(now);
  if (drop && !m.some((x) => x in g)) return;
  const up = readUpMade(now);
  for (const x of m) {
    if (drop) {
      if (x in g) up[x] = now;
      delete g[x];
    } else {
      g[x] = now;
      delete up[x];
    }
  }
  try {
    if (Object.keys(g).length) localStorage.setItem(GONE_MADE, JSON.stringify(g));
    else localStorage.removeItem(GONE_MADE);
    if (Object.keys(up).length) localStorage.setItem(UP_MADE, JSON.stringify(up));
    else localStorage.removeItem(UP_MADE);
  } catch {}
}

/** `id` with the first free suffix (-1, -2, …) not in `taken` (which then holds it). */
function freshId(id: string, taken: Set<string>) {
  for (let n = 1; ; n++) {
    const c = `${id.slice(0, 120 - `-${n}`.length)}-${n}`;
    if (!taken.has(c)) {
      taken.add(c);
      return c;
    }
  }
}

// A note added by hand or by Claude, and the one a new company starts with, get a random id: two
// copies that share one (or the Notion page they were imported from) are copies of one company.
const RANDOM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function marks(s: Startup | null | undefined): string[] {
  if (!s || typeof s !== "object") return [];
  const out = Array.isArray(s.notes) ? s.notes.map((n) => n?.id).filter((x): x is string => typeof x === "string" && RANDOM_ID.test(x)) : [];
  if (typeof s.notionPageId === "string" && s.notionPageId) out.push(`notion:${s.notionPageId}`);
  return out;
}
function sameOrigin(a: Startup | null | undefined, b: Startup | null | undefined) {
  const m = new Set(marks(a));
  return marks(b).some((x) => m.has(x));
}
// A note only: two people may have imported the same Notion page, each adding their own work.
function sameNote(a: Startup | null | undefined, b: Startup | null | undefined) {
  const m = new Set(marks(a).filter((x) => !x.startsWith("notion:")));
  return marks(b).some((x) => !x.startsWith("notion:") && m.has(x));
}
/**
 * The marks of the companies `from` and of the copies of them the work in `es` leads to: work made on
 * a copy leaves another one (its "Dossier created" note deleted, a note added…), and work made on
 * that one is still on the same company. `notesOnly`: by notes alone (see sameNote).
 */
function family(from: (Startup | null | undefined)[], es: PendingEntry[], notesOnly = false): Set<string> {
  const mk = (s: Startup | null | undefined) => (notesOnly ? marks(s).filter((x) => !x.startsWith("notion:")) : marks(s));
  const f = new Set(from.flatMap((x) => mk(x)));
  for (let grew = f.size > 0; grew; ) {
    grew = false;
    for (const e of es) {
      if (e.kind !== "save") continue;
      const m = [...mk(e.base), ...mk(e.data)];
      if (m.some((x) => f.has(x)) && m.some((x) => !f.has(x))) {
        for (const x of m) f.add(x);
        grew = true;
      }
    }
  }
  return f;
}
const inFamily = (s: Startup | null | undefined, f: Set<string>) => marks(s).some((x) => f.has(x));

/**
 * Work too old to replay (see KEEP_DAYS), in `journal` at `now`: not the work on a company created
 * here that may never have left this browser (it is that company's only copy).
 */
function tooOld(journal: PendingEntry[], now: number) {
  const local = new Set(journal.filter((e) => e.kind === "save" && !e.base && e.rev == null).map((e) => e.id));
  return (e: PendingEntry) => !local.has(e.id) && now - (Date.parse(e.at ?? "") || now) >= KEEP_DAYS * 86_400_000;
}

/** The entry under the id `to` (its copies too). */
const rekey = (e: PendingEntry, to: string): PendingEntry => {
  const r = { ...e, id: to, ...(e.data ? { data: { ...e.data, id: to } } : {}), ...(e.base ? { base: { ...e.base, id: to } } : {}) };
  ORIG.set(r, origOf(e));
  return r;
};
// The journal's entry a moved one comes from.
const ORIG = new WeakMap<PendingEntry, PendingEntry>();
const origOf = (e: PendingEntry) => ORIG.get(e) ?? e;
// The order work is applied in: a company created here first (work made on copies of it follows it,
// whenever it was made; the creation carries its tab's latest edit time: where both changed a field,
// the later change wins all the same, see mergeTimed).
const madeFirst = (es: PendingEntry[]) => [...es.filter(madeHere), ...es.filter((e) => !madeHere(e))];
// Does the copy `s` already hold the work of the save `e` (applying it would change nothing there)?
function holds(s: Startup, e: PendingEntry) {
  if (e.kind !== "save" || !e.data) return false;
  const shown = normalizeStartup(s);
  const mine = normalizeStartup({ ...e.data, id: s.id });
  const from = e.base ? normalizeStartup({ ...e.base, id: s.id }) : normalizeStartup(emptyStartup(s.id, mine.name));
  return same(normalizeStartup(merge3(from, mine, shown)), shown);
}
// Does `s` hold the work of the save `e` but where work in `seen` (shown there too) changed it later?
function overridden(s: Startup, e: PendingEntry, seen: PendingEntry[]) {
  if (e.kind !== "save" || !e.data) return false;
  const times: FieldTimes = new Map();
  for (const c of seen) if (c.kind === "save" && c.data) noteTimes(times, c, normalizeStartup(c.data), c.base ? normalizeStartup(c.base) : undefined);
  if (!times.size) return false;
  const shown = normalizeStartup(s);
  const mine = normalizeStartup({ ...e.data, id: s.id });
  const from = e.base ? normalizeStartup({ ...e.base, id: s.id }) : normalizeStartup(emptyStartup(s.id, mine.name));
  const out = merge3(from, mine, shown, (path) => timeAt(times, pathKey(path)) > fieldTime(e, pathKey(path)));
  return same(normalizeStartup(out), shown);
}
// Is `e` (as the journal had it) among the work the deletion `d` was made on? Only a deletion that says
// what its view showed (covers) can tell. Work a load took over (see PendingEntry.took) is, when the
// deletion covers all of it and nothing was typed on it since.
const coversOne = (d: PendingEntry, x: Took, depth = 0): boolean =>
  (!!x.at && d.covers!.some((c) => c?.tab === x.tab && c.id === x.id && c.at === x.at)) ||
  (depth < 8 && Array.isArray(x.took) && x.took.length > 0 && x.at === latestAt(x.took) && x.took.every((t) => coversOne(d, t, depth + 1)));
const latestAt = (xs: { at?: string }[]) => xs.reduce((m, x) => ((x?.at ?? "") > m ? (x?.at ?? "") : m), "");
const covered = (d: PendingEntry, e: PendingEntry) => Array.isArray(d.covers) && coversOne(d, origOf(e));
// What a load that replays `e` keeps of it in what it took over.
const tookOf = (e: PendingEntry): Took => {
  const o = origOf(e);
  return { tab: o.tab, id: o.id, at: o.at, ...(Array.isArray(o.took) && o.took.length ? { took: o.took } : {}) };
};
/**
 * Of a company's entries (in the order made), the work to apply, in the order to apply it; null: its
 * deletion decides. A deletion takes the work before it that its view showed (covers; one without
 * covers, from earlier versions, all of it). Work no deletion took is concurrent with them: edits beat
 * deletions, and the company comes back with all its work (where values differ, the one typed last
 * stays, see mergeTimed). `keepWork`: all of it applies.
 */
function toApply(es: PendingEntry[], keepWork: boolean): { work: PendingEntry[]; coveredOnly?: Set<PendingEntry> } | null {
  if (keepWork) return { work: madeFirst(es) };
  const lastDel = es.map((x) => x.kind).lastIndexOf("delete");
  if (lastDel < 0) return { work: madeFirst(es) };
  let unseen: PendingEntry[] = [];
  let since = 0; // after the last deletion without covers
  es.slice(0, lastDel + 1).forEach((e, i) => {
    if (e.kind === "save") unseen.push(e);
    else if (e.kind === "delete") {
      if (Array.isArray(e.covers)) unseen = unseen.filter((x) => !covered(e, x));
      else {
        unseen = [];
        since = i + 1;
      }
    }
  });
  if (!unseen.length) return lastDel === es.length - 1 ? null : { work: madeFirst(es.slice(lastDel + 1)) };
  // Unseen work brings it back: with it comes the work the deletions took on that same company, so that
  // the edit times decide its values. That work does not bring it back by itself (coveredOnly: it only
  // goes into a company the server or the other work provides), nor goes onto another company.
  const live = new Set([...unseen, ...es.slice(lastDel + 1)]);
  const fam = family(unseen.flatMap((e) => (e.kind === "save" ? [e.base, e.data] : [])), es);
  const all = madeFirst(
    es.slice(since).filter((e) => e.kind === "save" && (live.has(e) || inFamily(e.base, fam) || inFamily(e.data, fam))),
  );
  const only = (e: PendingEntry) => !live.has(e) && !madeHere(e);
  return { work: [...all.filter((e) => !only(e)), ...all.filter(only)], coveredOnly: new Set(all.filter(only)) };
}
// A part of a company (see changedPaths) as a key of PendingEntry.fieldAt and of FieldTimes.
const SEP = "\u001f";
const pathKey = (path: string[]) => path.join(SEP);
// Whether the part `x`, or a part around it, is in `set`.
function upTo(x: string, set: Set<string>) {
  if (set.has(x)) return true;
  for (let i = x.lastIndexOf(SEP); i > 0; i = x.lastIndexOf(SEP, i - 1)) if (set.has(x.slice(0, i))) return true;
  return false;
}
// `v` with each filled-in value replaced (identities kept): changedPaths(skeletonOf(v), v) names the parts of `v` filled in.
const skeletonOf = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(skeletonOf)
    : v && typeof v === "object"
      ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, (k === "id" || k === "key" || k === "rid") && typeof x === "string" ? x : skeletonOf(x)]))
      : v === "" || v == null
        ? v
        : "\u0000blank";
type FieldTimes = Map<string, string>;
/** The latest time in `times` for the part `p` (its own, or that of a part within it or around it). */
function timeAt(times: FieldTimes | Record<string, string>, p: string): string {
  let t = "";
  for (const [k, v] of times instanceof Map ? times : Object.entries(times))
    if (typeof v === "string" && v > t && (k === p || k.startsWith(p + SEP) || p.startsWith(k + SEP))) t = v;
  return t;
}
// When the tab of `e` last changed the part `p` (see PendingEntry.fieldAt).
const fieldTime = (e: PendingEntry, p: string) => (e.fieldAt && typeof e.fieldAt === "object" ? timeAt(e.fieldAt, p) : (e.at ?? ""));
/** Notes in `times` when the work of `e` (its copy `mine`, made from `from`; none: a creation) changed its parts. */
function noteTimes(times: FieldTimes, e: PendingEntry, mine: Startup, from?: Startup) {
  const set = (k: string, t: string) => {
    if (t > (times.get(k) ?? "")) times.set(k, t);
  };
  const fa = e.fieldAt && typeof e.fieldAt === "object" ? Object.entries(e.fieldAt) : null;
  const changed = from
    ? changedPaths(from, mine).map(pathKey)
    : Object.keys(mine).filter((k) => k !== "id" && !fa); // with fieldAt: as typed (below)
  if (!fa) {
    for (const p of changed) if (p.split(SEP)[0] !== "id") set(p, e.at ?? "");
    return;
  }
  for (const [k, t] of fa) {
    if (typeof t !== "string") continue;
    if (!from || changed.some((p) => k === p || k.startsWith(p + SEP) || p.startsWith(k + SEP))) set(k, t);
  }
}
/**
 * `mine` (the copy of `e`, made from `from`) merged onto `cur`: where both changed a value, `mine`
 * wins unless the work `cur` has it from changed it later (`times`, kept up to date): the value typed
 * last stays, whatever order the work is applied in (see madeFirst).
 */
function mergeTimed(from: Startup, mine: Startup, cur: Startup, e: PendingEntry, times: FieldTimes): Startup {
  const out = merge3(from, mine, cur, times.size ? (path) => timeAt(times, pathKey(path)) > fieldTime(e, pathKey(path)) : undefined);
  noteTimes(times, e, mine, from);
  return out;
}

// Work with no known revision that was never sent: it never reached the server.
const unsent = (e: PendingEntry) => e.rev == null && !triesOf(e).length;
const madeHere = (e: PendingEntry) => e.kind === "save" && !e.base && !!e.data && unsent(e);

/**
 * The work on a company that belongs to another one than `srv`, the server's company with its id
 * (see replayJournal): a company created here that never left this browser, and the work done on
 * copies of it (as far as their notes tell, or made after it without a known revision). None when
 * `srv` is that company (saved after all, or a copy of it that already holds all of it: see fitsIn),
 * or when a save of it may have gone through.
 */
function otherCompany(es: PendingEntry[], srv: Startup): PendingEntry[] {
  const from = es.findIndex(madeHere);
  if (from < 0 || es.some((e) => e.rev == null && triesOf(e).length)) return [];
  const made = es.filter(madeHere).map((e) => e.data!);
  const fam = family(made, es);
  // Also when `srv` shares its origin with it (a copy of it reached the server some other way and
  // may have been changed since): with no base, merging it there would undo those changes.
  const moved = es.filter((e, i) => {
    if (!unsent(e)) return false;
    if (madeHere(e)) return true;
    // A deletion that says what its view showed goes with it only if it was made on it.
    if (e.kind === "delete" && Array.isArray(e.covers)) return es.some((x) => x.kind === "save" && (madeHere(x) || inFamily(x.base, fam)) && covered(e, x));
    const base = e.kind === "save" ? e.base : null;
    // A copy of only one of the two tells; otherwise, made after it.
    const ofSrv = sameOrigin(base, srv);
    const ofMade = inFamily(base, fam);
    return ofSrv !== ofMade ? ofMade : i >= from;
  });
  if (moved.some((e) => e.kind === "save" && e.data && same(normalizeStartup(e.data), srv))) return [];
  return made.every((d) => sameOrigin(d, srv) && fitsIn(normalizeStartup(d), srv)) ? [] : moved;
}

/**
 * A copy `srv` of the company `d` created here (they share a note, or the Notion page both were
 * imported from) that already holds all of `d`: merged in as a creation (from an empty company), `d`
 * changes nothing there (e.g. it was saved after all, and others only added to it since). Anything
 * else could be something removed there since (a note deleted, a field cleared), which the merge
 * would bring back: `d` is then another copy (see otherCompany).
 */
function fitsIn(d: Startup, srv: Startup) {
  const from = normalizeStartup(emptyStartup(srv.id, d.name));
  const a = merge3(from, srv, d);
  return same(merge3(from, d, srv), a) && same(normalizeStartup(a), srv);
}

/**
 * Where work never sent that was made on a copy of a company belongs, when the company under its id
 * is another one: the company in `all` that the copy shares its origin with (e.g. one created here
 * that an earlier load moved to a new id), or NEW_ID when there is none but the company under its id
 * is surely another one (it has notes of its own, none of the copy's): the company it was made on is
 * gone (deleted, or its notes were), and the work is a company of its own. Null: where it is (also
 * when `made`, the companies created here under its id, has the one it was made on).
 */
const NEW_ID = "\u0000new";
function homeOf(e: PendingEntry, all: Startup[], made: Set<string> = new Set(), view = false): string | null {
  if (e.kind !== "save" || !e.base || !unsent(e) || !marks(e.base).length) return null;
  const own = all.find((x) => x.id === e.id);
  if ((own && sameOrigin(e.base, own)) || inFamily(e.base, made)) return null;
  const other = all.find((x) => x.id !== e.id && sameOrigin(e.base, x));
  if (other) return other.id;
  if (!own || !marks(own).length) return null;
  // `view` (see withJournal): a cached copy that is the company created here stands in for the one the
  // work was made on, which is not gone but hidden behind it.
  return view && inFamily(own, made) ? null : NEW_ID;
}

/** Per id: the marks of the companies created here and never sent, and of their copies (see family). */
function madeById(entries: PendingEntry[]) {
  const out = new Map<string, Set<string>>();
  for (const id of new Set(entries.filter(madeHere).map((e) => e.id))) {
    const es = entries.filter((e) => e.id === id);
    out.set(id, family(es.filter(madeHere).map((e) => e.data!), es));
  }
  return out;
}

/**
 * `entries` (in the order they were made) per company they belong to (see homeOf); `homed`: those
 * moved there from the id they were made under. `all` gets the companies work became (NEW_ID).
 */
function homeAll(entries: PendingEntry[], all: Startup[], taken: Set<string>, kept: Set<string> = new Set(), view = false) {
  const made = madeById(entries);
  const byId = new Map<string, PendingEntry[]>();
  const homed = new Set<PendingEntry>();
  // Work a later deletion made without the server covers (it was shown on the company deleted): it
  // goes with that deletion, which then decides as the newest.
  // (Matched as the journal had it: the load may have moved both under an uploaded company's new id.)
  const coveredBy = (e: PendingEntry) =>
    e.kind === "save" ? entries.find((d) => d.kind === "delete" && (d.at ?? "") >= (e.at ?? "") && covered(d, e)) : undefined;
  for (const e0 of entries) {
    const d = coveredBy(e0);
    if (d) {
      const e = d.id === e0.id ? e0 : rekey(e0, d.id);
      byId.set(e.id, [...(byId.get(e.id) ?? []), e]);
      continue;
    }
    let to = kept.has(e0.id) ? null : homeOf(e0, all, made.get(e0.id), view);
    let e = e0;
    if (to === NEW_ID) {
      // Created there: later work made on a copy of it goes there too.
      to = freshId(e0.id, taken);
      e = { ...rekey(e0, to), base: null };
      ORIG.set(e, e0);
      all.push(normalizeStartup(e.data!));
    } else if (to) e = rekey(e0, to);
    if (to) homed.add(e);
    byId.set(e.id, [...(byId.get(e.id) ?? []), e]);
  }
  return { byId, homed };
}

/** The company in `all` (not `id`) that holds exactly one of the copies `es` made (saved there already). */
const savedAs = (es: PendingEntry[], all: Startup[], id: string) =>
  all.find((x) => x.id !== id && es.some((e) => e.kind === "save" && !!e.data && same(normalizeStartup({ ...e.data, id: x.id }), x)))?.id;

/**
 * Ids in use beyond the companies shown: those the server had when this browser last saw it, and
 * those with work not confirmed yet. A new company gets none of them (its list may be incomplete,
 * e.g. while the server cannot be reached).
 */
export function knownIds(): Set<string> {
  const out = new Set<string>();
  try {
    for (const id of Object.keys(JSON.parse(localStorage.getItem(REVS) || "{}") ?? {})) out.add(id);
  } catch {}
  for (const e of readJournal()) out.add(e.id);
  return out;
}

const newSaveId = () => {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}-${Math.random().toString(36).slice(2, 12)}`;
  }
};

function readJournal(): PendingEntry[] {
  const out: PendingEntry[] = [];
  try {
    const raw = localStorage.getItem(PENDING);
    const j = raw ? JSON.parse(raw) : null;
    if (j && Array.isArray(j.entries))
      for (const e of j.entries as PendingEntry[])
        if (e && typeof e.id === "string" && (e.kind === "delete" || (e.kind === "save" && e.data))) out.push(e);
  } catch {}
  try {
    const raw = localStorage.getItem(LEGACY_UNSAVED);
    const u = raw ? JSON.parse(raw) : null;
    const at = u && typeof u.at === "string" ? u.at : new Date(0).toISOString();
    if (u && Array.isArray(u.items))
      for (const it of u.items)
        if (it && typeof it.id === "string" && it.data) out.push({ tab: "legacy", at, id: it.id, kind: "save", data: it.data, base: it.base ?? null });
    if (u && Array.isArray(u.deleted)) for (const id of u.deleted) if (typeof id === "string") out.push({ tab: "legacy", at, id, kind: "delete" });
  } catch {}
  return out;
}

/**
 * How much of a company's saves with no answer the journal records: at most `keep` of them (the
 * others as digests); `legacy`: for earlier versions too, each of them whole as far as LEGACY allows
 * (for all companies together, the latest first; storage is shared with other tabs); `vals`: the
 * values of those no longer kept (see Gone).
 */
type Fit = { keep: number; legacy: boolean; vals: boolean };
// Characters of whole copies for earlier versions in a tab's journal, beyond each company's first save.
const LEGACY = 300_000;
const FITS: Fit[] = [
  { keep: 30, legacy: true, vals: true },
  { keep: 30, legacy: false, vals: true },
  { keep: 30, legacy: false, vals: false },
  { keep: 5, legacy: false, vals: false },
  { keep: 2, legacy: false, vals: false },
  { keep: 1, legacy: false, vals: false },
];

/**
 * Replaces this tab's entries and keeps other tabs'. `others`, when given, replaces the other tabs'
 * entries too (after this tab took them over at load). `mine(fit)` gives this tab's entries: if the
 * browser's storage is full, the cached company list is given up first when it is only a cache of the
 * server's copies (`cacheOnly`), then this tab's copies for earlier versions, then other tabs' ones,
 * then less is recorded (see FITS). False: not written.
 */
function writeJournal(mine: (fit: Fit) => PendingEntry[], others: PendingEntry[] | undefined, cacheOnly: boolean): boolean {
  try {
    if (others) localStorage.removeItem(LEGACY_UNSAVED);
    else {
      const raw = localStorage.getItem(PENDING);
      const j = raw ? JSON.parse(raw) : null;
      others = j && Array.isArray(j.entries) ? (j.entries as PendingEntry[]).filter((e) => e && e.tab !== thisTab()) : [];
    }
  } catch {
    others ??= [];
  }
  const write = (fit: Fit) => {
    try {
      const entries = [...others!, ...mine(fit)];
      if (entries.length) localStorage.setItem(PENDING, JSON.stringify({ v: 2, entries }));
      else localStorage.removeItem(PENDING);
      return true;
    } catch {
      return false;
    }
  };
  // The cached list is given up before less is recorded (copies for earlier versions are bounded by
  // LEGACY). Before this browser's companies were uploaded the list is the only copy of some of them:
  // it stays.
  if (write(FITS[0])) return true;
  if (cacheOnly) {
    try {
      localStorage.removeItem(KEY); // rewritten when there is room again
    } catch {}
    if (write(FITS[0])) return true;
  }
  if (write(FITS[1])) return true;
  // Then other tabs' whole copies for earlier versions, beyond each company's first save (removed
  // whole: earlier versions read a save recorded without a copy as carrying exactly `data`). This
  // version reads `attempts`, so only entries that have them lose any.
  let freed = false;
  others = others!.map((e) => {
    if (!e || !Array.isArray(e.attempts) || !Array.isArray(e.tries)) return e;
    const tries = e.tries.filter((t, i) => i === 0 || !t?.data);
    if (tries.length === e.tries.length) return e;
    freed = true;
    return { ...e, tries };
  });
  return (freed && write(FITS[1])) || FITS.slice(2).some(write);
}

/**
 * Applies work left in the journal to the list just loaded from the server. Per company, entries are
 * taken in the order they were made (a company created here first: see madeFirst), and the newest decides between saving and deleting (see toApply).
 * - The edit is merged into the server copy: it wins on fields both sides changed if nobody changed
 *   the company since, or if it is recent; else the server's values stay.
 * - A save the page never saw answered (`tries`) may have gone through. It did if the server has a
 *   receipt for it (`landed`: the save ids the server confirmed) or holds exactly its copy; it did
 *   not if the company is still at the revision it was based on. If it went through, only what was
 *   edited after it left is applied, on top of the copy it carried (so what others changed after it,
 *   reverts included, stays), and a company deleted after it stays deleted unless edited after it
 *   left, recently. If it did not, the edit is applied as above. If that cannot be told, the
 *   server's values stay on fields both sides changed, and an existing company deleted meanwhile
 *   stays deleted.
 * - A company that was deleted meanwhile is re-created only by recent work; a company created here
 *   always is (it may never have reached the server).
 * - A deletion is applied only if the company is still at the revision that was deleted.
 * - A company created here that never left this browser, under an id the server has, is another
 *   company with the same name (or a copy of it others may have changed since, unless merging it there
 *   only adds to that copy: see otherCompany): it goes, with the
 *   work done on it, to the company that holds exactly one of its copies if there is one, else to a
 *   new id (unique, also against `reserved`). Work never sent made on a copy of a company that is
 *   under another id now goes there too (see homeOf), even if that company was deleted meanwhile.
 *   `ours`: ids whose server copy came from this browser's list (see the first upload): their work
 *   is not moved elsewhere for being made on another copy.
 */
export function replayJournal(
  entries: PendingEntry[],
  start: Startup[],
  server: Startup[],
  revMap: Record<string, number> | undefined,
  now: number,
  landed?: Set<string> | null,
  reserved: Iterable<string> = [],
  ours: Iterable<string> = [],
  replayed?: Map<string, string>,
  goneMade?: Set<string>,
  upMade?: Set<string>,
) {
  let list = [...start];
  // Per company saved: the work's newest time, the entries it took over, and when each part was typed.
  const saves = new Map<string, { base: Startup | null; rev: number | null; at?: string; took: Took[]; times: FieldTimes }>();
  const deletes = new Map<string, number>();
  const age = (e: PendingEntry) => now - (Date.parse(e.at ?? "") || now);
  // (With the companies created here that this load brings back: work made on a copy of one goes there.)
  const made = entries.filter((e) => e.kind === "save" && !e.base && e.rev == null && !!e.data && !server.some((x) => x.id === e.id) && !list.some((x) => x.id === e.id));
  const known = [...server, ...list, ...made.map((e) => normalizeStartup(e.data))];
  const byAt = (a: PendingEntry, b: PendingEntry) => (a.at ?? "").localeCompare(b.at ?? "");
  const taken = new Set([...server.map((x) => x.id), ...list.map((x) => x.id), ...entries.map((e) => e.id), ...reserved]);
  const { byId, homed } = homeAll([...entries].sort(byAt), known, taken, new Set(ours));
  // Created here (no base) and never sent, while the server has a company with that id: made
  // elsewhere meanwhile, or missing from this browser's list when this one was created (e.g. offline,
  // without the cached list), or a copy of it that reached the server some other way and may have
  // been changed since. Merging would put this company's data on that one, or undo those changes: it
  // is moved, with the work that followed it here (see otherCompany), to the company that holds
  // exactly one of its copies (an earlier load moved it there) or to a new id. Not when the server
  // holds exactly one of its copies under its id (it was saved after all), nor when a save of it may
  // have gone.
  for (const id of [...byId.keys()]) {
    let es = byId.get(id) ?? [];
    const srv = server.find((x) => x.id === id);
    if (!srv) continue;
    // Created here, saved by an earlier load from this browser (`replayed`: the copy it saved, see
    // TAKEN), and still exactly that copy on the server: what its tab did since is an edit of it.
    const was = replayed?.size ? copyDigest(srv) : null;
    if (was && es.some((e) => madeHere(e) && replayed!.get(takenKey(e)) === was)) {
      es = es.map((e) => {
        if (!madeHere(e) || replayed!.get(takenKey(e)) !== was) return e;
        const r: PendingEntry = { ...e, base: srv };
        ORIG.set(r, origOf(e));
        if (homed.has(e)) homed.add(r);
        return r;
      });
      byId.set(id, es);
    }
    const moved = otherCompany(es, srv);
    if (!moved.length) continue;
    const to = savedAs(moved, known, id) ?? freshId(id, taken);
    const rest = es.filter((e) => !moved.includes(e));
    if (rest.length) byId.set(id, rest);
    else byId.delete(id);
    const there = moved.map((e) => {
      const r = rekey(e, to);
      if (homed.has(e)) homed.add(r);
      return r;
    });
    byId.set(to, [...(byId.get(to) ?? []), ...there].sort(byAt));
  }
  for (const [id, es] of byId) {
    const srv = server.find((x) => x.id === id);
    const srvRev = revMap?.[id];
    const last = es[es.length - 1];
    // Work made on a copy of this company while it was shown under another id beats its deletion:
    // the view that deleted it did not show that work on it.
    const keepWork = es.some((e) => homed.has(e));
    const apply = toApply(es, keepWork);
    if (!apply) {
      if (srv && last.rev != null && srvRev === last.rev) {
        list = list.filter((x) => x.id !== id);
        deletes.set(id, last.rev);
      }
      continue;
    }
    const times: FieldTimes = new Map(); // see mergeTimed
    let cur = list.find((x) => x.id === id);
    let at: string | undefined;
    let applied = false;
    const took: Took[] = [];
    // Work left out only because the company was gone (see below), with the copy its save that went
    // through carried; and the revision of the copy the work that re-created it started from.
    const skipped: PendingEntry[] = [];
    const wentFrom = new Map<PendingEntry, Startup>();
    let recRev: number | null = null;
    for (const e of apply.work) {
      if (e.kind !== "save" || !e.data) continue;
      const mine = normalizeStartup(e.data);
      if (mine.sample) continue;
      if (!cur && apply.coveredOnly?.has(e)) continue;
      const fresh = age(e) < FRESH_MS;
      // Did a save the page never saw answered go through (the newest that did)? null: none was sent,
      // or it cannot be told.
      const tries = triesOf(e);
      const wasSent = tries.length > 0;
      let sentCopy = mine;
      let went: boolean | null = null;
      for (const t of [...tries].reverse()) {
        const copy = t.data ? normalizeStartup(t.data) : mine;
        if ((srv && same(srv, copy)) || idsOf(t).some((x) => landed?.has(x))) {
          went = true;
          sentCopy = copy;
          break;
        }
      }
      // One of those no longer kept (only digests left) carried exactly the server copy.
      if (went === null && srv && tries[0]?.gone?.whole.includes(digest(srv))) {
        went = true;
        sentCopy = srv;
      }
      // Still at the revision every one of them was based on: none went through.
      if (went === null && wasSent && srv && tries.every((t) => t.rev != null && srvRev === t.rev)) went = false;
      if (went === true) {
        if (!cur) {
          // Deleted after it went through: stays deleted, unless edited after it left, recently.
          if (same(mine, sentCopy)) continue;
          if (!fresh) {
            skipped.push(e);
            wentFrom.set(e, sentCopy);
            continue;
          }
          cur = mine;
          recRev = e.rev ?? null;
          noteTimes(times, e, mine);
        } else {
          // Only what was edited after it left is still to apply.
          const mineWins = (srv != null && same(srv, sentCopy)) || fresh;
          cur = normalizeStartup(mineWins ? mergeTimed(sentCopy, mine, cur, e, times) : merge3(sentCopy, cur, mine));
        }
      } else if (!cur) {
        // Deleted meanwhile: re-created by recent work, or by a company created here; not by old work,
        // nor when a save of it may have gone through before the deletion. Old work never sent on a
        // copy of a company created here and deleted before it reached the server (goneMade) does,
        // unless that copy has a mark of one that reached it after all (upMade: see UP_MADE).
        const neverUp =
          !!e.base &&
          !!goneMade?.size &&
          unsent(e) &&
          marks(e.base).some((m) => goneMade.has(m)) &&
          !marks(e.base).some((m) => upMade?.has(m)) &&
          !server.some((x) => sameNote(e.base, x)) &&
          !es.some((x) => triesOf(x).some((t) => idsOf(t).some((i) => landed?.has(i))));
        if (e.base && !neverUp && (!fresh || (wasSent && went === null))) {
          skipped.push(e);
          continue;
        }
        cur = mine;
        recRev = e.rev ?? null;
        noteTimes(times, e, mine);
      } else {
        const unchanged = srv != null && e.rev != null && srvRev === e.rev;
        let from: unknown = e.base ? normalizeStartup(e.base) : normalizeStartup(emptyStartup(id, mine.name));
        // Cannot tell whether it went through: where both sides changed, the server's values stay,
        // except values it holds that one of these saves carried: those are ours (see ownBase).
        const unsure = wasSent && went === null && !!srv;
        if (unsure) from = ownBase(from, cur, [...tries.map((t) => (t.data ? normalizeStartup(t.data) : mine)), ...goneCopies(tries[0]?.gone, cur)]);
        const mineWins = !unsure && (unchanged || fresh || !srv);
        cur = normalizeStartup(mineWins ? mergeTimed(from as Startup, mine, cur, e, times) : merge3(from as Startup, cur, mine));
      }
      if (e.at && (!at || e.at > at)) at = e.at;
      took.push(tookOf(e));
      applied = true;
    }
    // Work left out above only because the company was gone, when later work of this load brought it
    // back (a copy with its notes): it goes there, as old or unsure work goes on a server copy. Where
    // both changed a part, the value there stays if typed later, or (not timed) if it comes from a copy
    // of a later revision than this work's (e.g. a teammate's change the work bringing it back showed).
    if (cur && skipped.length)
      for (const e of skipped) {
        const mine = normalizeStartup(e.data);
        const own = new Set([...marks(e.base), ...marks(mine)]);
        if (!marks(cur).some((m) => own.has(m))) continue;
        const tries = triesOf(e);
        const sent = wentFrom.get(e);
        let from: unknown = sent ?? normalizeStartup(e.base);
        if (tries.length && !sent) from = ownBase(from, cur, [...tries.map((t) => (t.data ? normalizeStartup(t.data) : mine)), ...goneCopies(tries[0]?.gone, cur)]);
        const newer = recRev != null && (e.rev == null || recRev > e.rev);
        const there = cur;
        const byRev: string[] = []; // parts where the value there stays for its later revision
        cur = normalizeStartup(
          merge3(from as Startup, mine, there, (path) => {
            const t = timeAt(times, pathKey(path));
            if (!t && newer) byRev.push(pathKey(path));
            return t ? t > fieldTime(e, pathKey(path)) : newer;
          }),
        );
        // Its times count where its values stayed, not where the value there won by revision (a later
        // entry's time must not beat that value either). A time on a whole part holding a value that gave
        // way (e.g. a metric set in one stroke) goes on the values within it this work changed and kept.
        const its: FieldTimes = new Map();
        noteTimes(its, e, mine, from as Startup);
        const nearRev = (k: string) => byRev.some((p) => k === p || k.startsWith(p + SEP) || p.startsWith(k + SEP));
        const put = (k: string, t: string) => {
          if (t > (times.get(k) ?? "")) times.set(k, t);
        };
        // The parts where the copy there differs from its copy, and the parts around them.
        const lost = changedPaths(cur, mine).map(pathKey);
        const lostAt = new Set(lost);
        const lostIn = new Set<string>();
        for (const q of lost) for (let i = q.indexOf(SEP); i > 0; i = q.indexOf(SEP, i + 1)) lostIn.add(q.slice(0, i));
        const gaveWay = (x: string) => upTo(x, lostAt) || lostIn.has(x);
        let kept: string[] | null = null;
        for (const [k, t] of its) {
          // Whole only where neither it nor any of its values gave way to the value there (by revision or by time).
          if (!nearRev(k) && !gaveWay(k)) put(k, t);
          // (Where it or a part around it gave way, nothing within it stayed.)
          else if (!upTo(k, lostAt) && !byRev.some((p) => k === p || k.startsWith(p + SEP))) {
            if (!kept) {
              // Its filled-in values and what it changed (a value it cleared too), where they stayed.
              const changed = new Set(changedPaths(from as Startup, mine).map(pathKey));
              kept = [...new Set([...changedPaths(skeletonOf(mine) as Startup, mine).map(pathKey), ...changed])].filter((x) => upTo(x, changed) && !gaveWay(x));
            }
            for (const x of kept) if (x.startsWith(k + SEP) && !nearRev(x)) put(x, t);
          }
        }
        if (e.at && (!at || e.at > at)) at = e.at;
        took.push(tookOf(e));
        applied = true;
      }
    if (!applied || !cur || (srv && same(cur, srv))) continue;
    const next = cur;
    list = list.some((x) => x.id === id) ? list.map((x) => (x.id === id ? next : x)) : [next, ...list];
    saves.set(id, { base: srv ?? null, rev: srvRev ?? null, at, took, times });
  }
  return { list, saves, deletes };
}

/**
 * The cached list `list` with the work in the journal on top (while the server cannot be reached:
 * the list may have been written by a tab that did not have it), as the next successful load will
 * apply it: `you`'s or anyone's, not expired, in the order it was made, on the company it belongs to
 * (see homeAll); per company the newest decides between saving and deleting. `revs`: the revisions of
 * the cached copies (a cached copy with one is the server's). Where both changed, the cached copy's
 * values stay unless the work started from that revision (the cached copy may be a teammate's later
 * change). A company the cached list does not have (`cached`: it is the cached list, not a stand-in)
 * was deleted as far as this browser knows: only a company created here brings it back. A company
 * created here under the id of another one (the server's, or one that shares no origin with it) is
 * another company (see replayJournal): it is shown instead of that one, without its revision, unless
 * the cached list has it under another id; where the cached copy is the one created here, only the
 * work on it is shown on it (the rest is the other company's).
 */
export function withJournal(list: Startup[], journal: PendingEntry[], you: string | null, now: number, revs: Map<string, number>, cached = true, placed?: Map<string, PendingEntry[]>): Startup[] {
  const byAt = (a: PendingEntry, b: PendingEntry) => (a.at ?? "").localeCompare(b.at ?? "");
  const old = tooOld(journal, now);
  const shown = [...journal].sort(byAt).filter((e) => !old(e) && !(e.who && e.who !== "team" && you && e.who !== you));
  const taken = new Set([...list.map((x) => x.id), ...journal.map((e) => e.id), ...revs.keys()]);
  const { byId, homed } = homeAll(shown, [...list], taken, new Set(), true);
  // The company `es` leave (from `start`, the cached copy), or null if deleted.
  const show = (id: string, es: PendingEntry[], start: Startup | undefined): Startup | null => {
    const keepWork = es.some((e) => homed.has(e)); // see replayJournal
    // Deleted here last: not shown (work its deletion did not see may bring it back at the next load,
    // see toApply; until then, the view stays as the user left it).
    if (!keepWork && es[es.length - 1].kind === "delete") return null;
    const work = madeFirst(es.slice(keepWork ? 0 : es.map((x) => x.kind).lastIndexOf("delete") + 1));
    const times: FieldTimes = new Map(); // see mergeTimed
    const cachedRev = revs.get(id);
    let cur = start;
    // A copy without a revision (the cached one, or the one built here when the list has none) whose
    // notes tell it is another company than the one work was made on (e.g. the one created here,
    // shown in place of the server's): that work is not shown on it.
    let fam = start ? family([start], es) : null;
    const elsewhere = (e: PendingEntry) => {
      if (!fam && cur) fam = family([cur], es);
      const ref = start ?? cur;
      return !!ref && !!fam && cachedRev == null && marks(ref).length > 0 && e.kind === "save" && marks(e.base).length > 0 && !inFamily(e.base, fam);
    };
    for (const e of work) {
      if (e.kind !== "save" || !e.data || elsewhere(e)) continue;
      const mine = normalizeStartup(e.data);
      if (mine.sample) continue;
      if (!cur) {
        if (e.base && cached) continue;
        cur = mine;
        noteTimes(times, e, mine);
      } else {
        const from = e.base ? normalizeStartup(e.base) : normalizeStartup(emptyStartup(id, mine.name));
        const mineWins = cachedRev == null || e.rev === cachedRev;
        cur = normalizeStartup(mineWins ? mergeTimed(from, mine, cur, e, times) : merge3(from, cur, mine));
      }
      // What the view shows on this company (see forget).
      placed?.set(id, [...(placed.get(id) ?? []), origOf(e)]);
    }
    return cur ?? null;
  };
  let out = [...list];
  const instead = new Map<string, Startup>(); // shown instead of the cached copy (another company)
  for (const id of [...byId.keys()]) {
    const es = byId.get(id) ?? [];
    const copy = list.find((x) => x.id === id);
    // The cached copy is the company created here (a tab that showed it wrote the list), or there is
    // none: only its own work on it. The rest is work on the server's company with this id, which the
    // next load keeps there; it is not shown, the company created here is in its place.
    const made = es.filter(madeHere).map((e) => e.data!);
    const fam = family(made, es);
    const stands = copy ? revs.get(id) == null && inFamily(copy, fam) : made.some((d) => marks(d).length);
    if (stands && !es.some((e) => e.rev == null && triesOf(e).length)) {
      const own = es.filter((e) => madeHere(e) || (e.kind === "save" && inFamily(e.base, fam)) || (unsent(e) && !(e.kind === "save" && marks(e.base).length)));
      if (own.length) byId.set(id, own);
      else byId.delete(id);
      continue;
    }
    if (!copy) continue;
    // The server's company (cached with its revision), or one its notes tell is not the one created here.
    if (revs.get(id) == null && !marks(copy).length) continue;
    const moved = otherCompany(es, copy);
    if (!moved.length) continue;
    const rest = es.filter((e) => !moved.includes(e));
    // Saved there already, or a copy of it is there (it shares a note with it): the work done on it
    // since is shown there (the company itself is: it may have been changed since).
    const home = savedAs(moved, list, id) ?? list.find((x) => x.id !== id && made.some((d) => sameNote(d, x)))?.id;
    if (home) {
      const there = [...(byId.get(home) ?? []), ...moved.filter((e) => !madeHere(e)).map((e) => rekey(e, home))].sort(byAt);
      if (there.length) byId.set(home, there);
    }
    else {
      // Shown without the cached copy's revision: work done on it here is that company's.
      const rev = revs.get(id);
      revs.delete(id);
      const mine = show(id, moved, undefined);
      if (mine) instead.set(id, mine);
      else if (rev != null) revs.set(id, rev); // deleted here: the cached copy stays
    }
    if (rest.length && !instead.has(id)) byId.set(id, rest);
    else byId.delete(id);
  }
  for (const [id, es] of byId) {
    const next = show(id, es, out.find((x) => x.id === id));
    if (!next) {
      if (es[es.length - 1].kind === "delete") out = out.filter((x) => x.id !== id);
      continue;
    }
    out = out.some((x) => x.id === id) ? out.map((x) => (x.id === id ? next : x)) : [next, ...out];
  }
  for (const [id, mine] of instead) out = out.map((x) => (x.id === id ? mine : x));
  return out;
}

function goToLogin() {
  window.location.href = `/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`;
}

const parse = (json: string | undefined): Startup | null => (json ? (JSON.parse(json) as Startup) : null);

/**
 * Saves of ours that got no answer, against the server copy `theirs` (read after them): `landed` is
 * the copy of the one that went through, known from its receipt (`receipts`: ids confirmed) or because
 * `theirs` is exactly that copy; `unsureOnly` when one may have gone through but that cannot be told
 * (then, where both sides changed a field, the server's value stays: it may be a teammate's later change).
 */
function settle(tries: Attempt[] | undefined, theirs: Startup, receipts?: Set<string> | null): { landed: Startup | null; unsureOnly: boolean } {
  if (!tries?.length) return { landed: null, unsureOnly: false };
  const newest = [...tries].reverse();
  const proven = newest.find((a) => attemptIds(a).some((x) => receipts?.has(x)));
  if (proven) return { landed: normalizeStartup(JSON.parse(proven.body)), unsureOnly: false };
  for (const a of newest) {
    const copy = normalizeStartup(JSON.parse(a.body));
    if (same(copy, theirs)) return { landed: copy, unsureOnly: false };
  }
  if (tries[0].gone?.whole.includes(digest(theirs))) return { landed: theirs, unsureOnly: false };
  return { landed: null, unsureOnly: true };
}

/** Which of these saves are known to have gone through (null: cannot tell). */
async function receiptsFor(id: string, tries: Attempt[] | undefined): Promise<Set<string> | null> {
  if (!tries?.length) return null;
  try {
    const json = await api(`/api/dossiers?ids=${encodeURIComponent(id)}&saves=${askIds(tries).join(",")}`);
    return Array.isArray(json.landed) ? new Set<string>(json.landed.filter((x: unknown) => typeof x === "string")) : null;
  } catch (e) {
    if (e instanceof SignedOut) throw e;
    return null;
  }
}

/**
 * Rows added by an edit get a random identity (lib/rowid.ts); a new company's rows (e.g. the default
 * DD checklist) one derived from their content, the same everywhere.
 */
const withIds = (prev: Startup | undefined, next: Startup) => withRowIds(next, prev ? "new" : "content");

// A save: its id, the revision it was based on, the copy it carried; `also`: later saves of the same
// copy (with no answer either); `keys`: that copy's top-level fields as JSON (for the journal).
// `gone` (on the first): saves no longer kept (see Gone).
type Attempt = { saveId: string; rev: number | null; body: string; also?: string[]; keys?: Record<string, string>; gone?: Gone };
const attemptIds = (a: Attempt) => [a.saveId, ...(a.also ?? [])];
/** The ids to ask receipts for, at most 100: each save's own id first (the server reads 100). */
const askIds = (tries: Attempt[]) => [...tries.map((a) => a.saveId), ...tries.flatMap((a) => a.also ?? [])].slice(0, 100);
/** The copies our saves with no answer carried, as far as known (see ownBase). */
function sentCopies(tries: Attempt[] | undefined, theirs: Startup): unknown[] {
  return [...(tries ?? []).map((a) => normalizeStartup(JSON.parse(a.body))), ...goneCopies(tries?.[0]?.gone, theirs)];
}

/** A save's copy as the top-level fields (as JSON) in which it differs from `data`, and those it lacks. */
function patchOf(a: Attempt, data: Record<string, unknown>, dataKeys: Record<string, string>) {
  a.keys ??= Object.fromEntries(Object.entries(JSON.parse(a.body) as Record<string, unknown>).map(([k, v]) => [k, JSON.stringify(v)]));
  const set = Object.entries(a.keys).filter(([k, v]) => dataKeys[k] !== v);
  const unset = Object.keys(data).filter((k) => !(k in a.keys!));
  return { set, unset };
}

/** The journal's record of a company's saves with no answer (see Fit). */
function recordAttempts(all: Attempt[], data: Startup, fit: Fit, room = { left: LEGACY }): Pick<PendingEntry, "attempts" | "vals" | "tries" | "sent" | "sentRev"> {
  if (!all.length) return {};
  const { keep } = fit;
  const json = JSON.stringify(data);
  const obj = data as unknown as Record<string, unknown>;
  const dataKeys = Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, JSON.stringify(v)]));
  // Fewer kept: the first, and the latest; the others as digests (and values) on the first.
  let list = all;
  if (all.length > keep || (!fit.vals && all[0].gone?.vals)) {
    const first: Attempt = { ...all[0], gone: all[0].gone && copyGone(all[0].gone, fit.vals) };
    for (const a of all.slice(1, Math.max(1, all.length - (keep - 1))))
      addGone(first, normalizeStartup(JSON.parse(a.body)) as unknown as Record<string, unknown>, fit.vals);
    list = all.length > keep ? [first, ...all.slice(all.length - (keep - 1))].slice(0, keep) : [first, ...all.slice(1)];
  }
  const vals: unknown[] = [];
  const index = new Map<string, number>();
  const attempts: AttemptRecord[] = list.map((a) => {
    const rec: AttemptRecord = { id: a.saveId, ...(a.also?.length ? { ids: a.also } : {}), rev: a.rev, ...(a.gone ? { gone: a.gone } : {}) };
    if (a.body === json) return rec;
    const { set, unset } = patchOf(a, obj, dataKeys);
    if (set.length)
      rec.set = Object.fromEntries(
        set.map(([k, v]) => {
          if (!index.has(v)) index.set(v, vals.push(JSON.parse(v)) - 1);
          return [k, index.get(v)!];
        }),
      );
    if (unset.length) rec.unset = unset;
    return rec;
  });
  // For earlier versions (which read a try without a copy as carrying exactly `data`, and do not read
  // `attempts`): the saves that carried exactly `data`, the first one whole and (`legacy`) the others
  // whole, the latest first, as far as LEGACY allows. One left out is "cannot tell" for them.
  const whole = new Set<number>([0]);
  if (fit.legacy) {
    for (let i = list.length - 1; i > 0; i--)
      if (list[i].body !== json && list[i].body.length <= room.left) {
        whole.add(i);
        room.left -= list[i].body.length;
      }
  }
  const tries: SaveTry[] = [];
  list.forEach((a, i) => {
    const ids = a.also?.length ? { ids: a.also } : {};
    if (a.body === json) tries.push({ id: a.saveId, ...ids, rev: a.rev });
    else if (whole.has(i)) tries.push({ id: a.saveId, ...ids, rev: a.rev, data: JSON.parse(a.body) as Startup });
  });
  const last = list[list.length - 1];
  return { attempts, vals, tries, ...(last.body === json ? { sent: true, sentRev: last.rev } : {}) };
}

export function StoreProvider({ children }: { children: ReactNode }) {
  const [startups, setStartups] = useState<Startup[]>([]);
  const [ready, setReady] = useState(false);
  const [backend, setBackend] = useState<Backend>("loading");
  const [sync, setSync] = useState<SyncState>("idle");
  const [syncError, setSyncError] = useState<string | null>(null);

  const latest = useRef<Startup[]>([]);
  latest.current = startups;
  const backendRef = useRef<Backend>("loading");
  backendRef.current = backend;
  const dirty = useRef(new Set<string>()); // ids to upsert
  const deleted = useRef(new Set<string>()); // ids to delete
  const saving = useRef(new Set<string>()); // ids with a save or delete on its way (one at a time per id)
  const inflight = useRef(new Map<string, Attempt>()); // the save on its way, per id
  const unsure = useRef(new Map<string, Attempt[]>()); // saves that failed with no answer: they may have gone through
  const settledTries = useRef(new WeakSet<Attempt>()); // saves on their way that a replayed copy settles (see rebased)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saves = useRef(0); // counts saves, so a refresh can tell its snapshot predates one
  const unloading = useRef(false); // the page is going away: send what is left with keepalive
  // Work the server has not confirmed yet (also in the journal): id → the copy the edit started from.
  const pending = useRef(new Map<string, Startup | null>());
  const pendingRev = useRef(new Map<string, number | null>()); // the server revision of that copy
  const pendingDel = useRef(new Set<string>());
  const delRev = useRef(new Map<string, number | null>()); // the revision that was deleted
  const delCovers = useRef(new Map<string, NonNullable<PendingEntry["covers"]>>()); // see PendingEntry.covers
  const shownWork = useRef(new Map<string, PendingEntry[]>()); // without the server: the journal's work shown, per company
  const editedAt = useRef(new Map<string, string>());
  const fieldAt = useRef(new Map<string, Record<string, string>>()); // see PendingEntry.fieldAt
  const tookOver = useRef(new Map<string, Took[]>()); // see PendingEntry.took
  const syncedAtLoad = useRef<string | null>(null); // SYNCED when this page loaded
  // The copy this tab last wrote to the journal per company (see rebased), and the companies this
  // page's load saves as new, with their GONE_MADE marks, dropped once that save is confirmed.
  const written = useRef(new Map<string, Written>());
  const rebasedTo = useRef(new Map<string, Startup>()); // see replayedCopy
  const dropMade = useRef(new Map<string, string[]>());
  // Counts the copies written to the journal (`n` in written); per save, the count when it was made
  // (a save made after a copy was written may carry more than it: see persist).
  const writes = useRef(0);
  const attemptAt = useRef(new WeakMap<Attempt, number>());
  // The saves of `tries` the copy `w` (a load replayed and saved it, see rebased) does not settle: made
  // after it was written (e.g. a retry carrying a merge with a teammate's copy) and carrying another copy.
  const notSettledBy = (w: { data: Startup; n?: number }, tries: Attempt[] | undefined) => {
    const json = JSON.stringify(w.data);
    return (tries ?? []).filter((a) => !((attemptAt.current.get(a) ?? Infinity) < (w.n ?? -Infinity) || a.body === json));
  };
  const madeAt = useRef(new Map<string, number>()); // companies created in this tab without the server: when
  const who = useRef<string | null>(null); // the signed-in account, from the initial load
  const journaling = useRef(false); // on with Supabase, also while it could not be reached at load
  const degraded = useRef(false); // Supabase is set up but could not be reached at page load
  const cloudDown = useRef<string | null>(null); // why (shown while degraded)
  const journalFull = useRef(false); // the journal could not be written last time
  const keyByOthers = useRef(false); // the cached list (and its revisions) was last written by another tab
  const revsTick = useRef(0); // counts updates of `revs`
  const keyChecked = useRef(-1); // `revsTick` when that list was last compared with this tab's (see freshenKey)
  const adopting = useRef(false); // server copies taken in, not rendered yet (the cache effect writes them)
  const flushRef = useRef<() => Promise<void>>(async () => {});
  const refreshRef = useRef<() => Promise<void>>(async () => {});
  const remote = backend === "supabase";
  // Server revision of each dossier, and the server copy it belongs to (the base for merges).
  const revs = useRef(new Map<string, number>());
  const bases = useRef(new Map<string, string>());
  const hasRevs = useRef(false);
  const remember = (list: Startup[], revMap: Record<string, number> | undefined) => {
    if (revMap) hasRevs.current = true;
    revsTick.current++;
    for (const d of list) {
      bases.current.set(d.id, JSON.stringify(d));
      if (revMap && typeof revMap[d.id] === "number") revs.current.set(d.id, revMap[d.id]);
    }
  };

  const persist = useCallback((others?: PendingEntry[]) => {
    if (!journaling.current) return;
    const tab = thisTab();
    const now = new Date().toISOString();
    const stamp = (id: string) => ({
      tab,
      who: who.current,
      at: editedAt.current.get(id) ?? now,
      id,
    });
    let taken: Record<string, Taken> | undefined;
    const entries = (fit: Fit) => {
      const out: PendingEntry[] = [];
      const room = { left: LEGACY }; // shared by all companies, the latest edited first
      const at = (id: string) => editedAt.current.get(id) ?? "";
      for (const id of [...pending.current.keys()].sort((a, b) => at(b).localeCompare(at(a)))) {
        const data = latest.current.find((x) => x.id === id);
        if (!data) continue;
        // A load replayed the copy this tab last wrote and saved it: what is typed from now on is an
        // edit of that copy, not of the older one this work started from.
        const w = written.current.get(id);
        if (w && rebased(id, w, (taken ??= readTaken(Date.now())))) {
          pending.current.set(id, w.to ?? w.data);
          rebasedTo.current.set(id, w.to ?? w.data);
          // Its saves with no answer so far, and the one on its way, made before that copy was written
          // carried no newer copy than that one: settled by it (see notSettledBy).
          const left = notSettledBy(w, unsure.current.get(id));
          if (left.length) unsure.current.set(id, left);
          else unsure.current.delete(id);
          const going = inflight.current.get(id);
          if (going && !notSettledBy(w, [going]).length) settledTries.current.add(going);
        }
        written.current.set(id, { at: editedAt.current.get(id) ?? now, data, n: ++writes.current });
        const base = pending.current.get(id) ?? null;
        // Saves that may go (or have gone) through without this page seeing the answer.
        const fl = inflight.current.get(id);
        const attempts = [...(unsure.current.get(id) ?? []), ...(fl && !settledTries.current.has(fl) ? [fl] : [])];
        const fa = fieldAt.current.get(id);
        const tk = tookOver.current.get(id);
        out.push({
          ...stamp(id),
          ...recordAttempts(attempts, data, fit, room),
          kind: "save",
          data,
          base,
          rev: pendingRev.current.get(id) ?? null,
          ...(fa ? { fieldAt: fa } : {}),
          ...(tk?.length ? { took: tk } : {}),
        });
      }
      for (const id of pendingDel.current) {
        const covers = delCovers.current.get(id);
        out.push({ ...stamp(id), kind: "delete", rev: delRev.current.get(id) ?? null, ...(covers ? { covers } : {}) });
      }
      return out;
    };
    // Once this browser's companies were uploaded, the cached list is only a copy of the server's (also
    // while the server cannot be reached: edits made meanwhile are in the journal).
    let cacheOnly = false;
    try {
      cacheOnly = !!localStorage.getItem(SYNCED);
    } catch {}
    if (!writeJournal(entries, others, cacheOnly)) {
      journalFull.current = true;
      // Without the server, nothing else keeps them: the change is not saved.
      if (degraded.current) setSync("error");
      setSyncError(
        degraded.current
          ? "This browser's storage is full and the server cannot be reached: copy your latest changes somewhere safe before closing this tab."
          : "This browser's storage is full: keep this tab open until your changes are saved.",
      );
    } else if (journalFull.current) {
      journalFull.current = false;
      if (degraded.current) {
        setSync("idle");
        setSyncError(cloudDown.current);
      }
    }
    // Revisions as confirmed so far (also after a save, which changes no company here): an offline
    // deletion later applies only to the copy that was seen. They go with the cached list: not while
    // it is another tab's (see freshenKey).
    if (backendRef.current === "supabase" && !keyByOthers.current) cacheRevs(latest.current, revs.current);
  }, []);

  // ---- initial load ----
  // Not on /login: before sign-in the API answers 401 and nothing should be written. The load starts
  // as soon as the user leaves that page (a full reload after sign-in, or a client-side link), once.
  const onLogin = usePathname() === "/login";
  const started = useRef(false);
  useEffect(() => {
    if (onLogin || started.current) return;
    started.current = true;
    try {
      syncedAtLoad.current = localStorage.getItem(SYNCED);
    } catch {}
    (async () => {
      let raw: string | null = null;
      try {
        raw = localStorage.getItem(KEY);
      } catch {}
      lastKey.current = raw;
      const local = readLocal(raw);
      const cachedRevs = readCachedRevs(raw);
      // Saves an earlier visit never saw answered: ask whether they went through.
      const asked = [
        ...new Set(
          [...readJournal().flatMap((e) => triesOf(e).map((t) => t.id)), ...readJournal().flatMap((e) => triesOf(e).flatMap((t) => idsOf(t).slice(1)))].filter(
            (x): x is string => typeof x === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(x),
          ),
        ),
      ].slice(0, 100);
      try {
        const json = await api(asked.length ? `/api/dossiers?saves=${asked.map(encodeURIComponent).join(",")}` : "/api/dossiers");
        if (json.configured) {
          const server: Startup[] = (json.dossiers as unknown[]).map(normalizeStartup);
          remember(server, json.revs);
          const ids = new Set(server.map((s) => s.id));
          // The first time a browser connects, what it had saved locally is uploaded (sample companies
          // excluded), so nothing is left behind. After that the server is the source of truth: a
          // company deleted on another device must not come back from this browser's old copy.
          let firstTime = true;
          try {
            firstTime = !localStorage.getItem(SYNCED);
          } catch {}
          // One whose id the server already has is another company with the same name: it goes under a
          // new id, unless it is that very copy, a copy of it (they share a note: see sameNote; not just
          // a Notion page, which two people may have imported each with their own work), or this
          // browser saw that company on the server before (its copy here is then a cached one). One the
          // server already has under another id (an earlier upload whose answer never came) is not
          // uploaded again.
          // `renamed`: the id each of them has on the server, for this browser's work on it.
          const onlyLocal: Startup[] = [];
          const renamed = new Map<string, string>();
          if (firstTime) {
            const seen = new Set<string>();
            try {
              for (const id of Object.keys(JSON.parse(localStorage.getItem(REVS) || "{}") ?? {})) seen.add(id);
            } catch {}
            const work = readJournal();
            const taken = new Set([...ids, ...(local ?? []).map((s) => s.id), ...seen, ...work.map((e) => e.id)]);
            for (const s of local ?? []) {
              if (s.sample) continue;
              const srv = server.find((x) => x.id === s.id);
              if (srv && (seen.has(s.id) || sameNote(s, srv))) continue;
              // Its copies: this one, and those this browser's work on it (never sent) started from and made.
              const ofIt = (e: PendingEntry) => e.id === s.id && unsent(e) && !(srv && sameNote(e.base ?? e.data, srv));
              const copies = [s, ...work.filter(ofIt).flatMap((e) => [e.base, e.data]).filter((c): c is Startup => !!c).map(normalizeStartup)];
              // The server's copy is one of them (an earlier upload whose answer never came, then edited
              // here): this browser's work on it is replayed onto it.
              if (srv && copies.some((c) => same(c, srv))) continue;
              const twin = server.find((x) => x.id !== s.id && copies.some((c) => sameNote(c, x) || same({ ...c, id: x.id }, x)));
              if (twin) renamed.set(s.id, twin.id);
              else if (!srv) onlyLocal.push(s);
              else {
                const to = freshId(s.id, taken);
                renamed.set(s.id, to);
                onlyLocal.push({ ...s, id: to });
              }
            }
          }
          if (onlyLocal.length) await api("/api/dossiers", { method: "POST", body: JSON.stringify({ dossiers: onlyLocal }) });
          const markSynced = () => {
            try {
              localStorage.setItem(SYNCED, new Date().toISOString());
              return true;
            } catch {
              return false;
            }
          };
          if (!markSynced() && firstTime) {
            // No room for the mark. This browser's list is on the server now, so the cached list makes
            // room (it is written again when there is room): without the mark, the next visit would
            // upload it again.
            try {
              localStorage.removeItem(KEY);
            } catch {}
            if (!markSynced())
              setSyncError("This browser's storage is full or blocked, so it cannot remember that its companies were uploaded: free some space, or a later visit may upload copies of them again.");
          }
          let list = [...server, ...onlyLocal];
          // Work an earlier visit left unconfirmed (closed tab, ended session, outage): merge it into
          // the current server copy and save it. Only the same account's work is replayed; another
          // account's stays in the journal for when that person signs in here again.
          who.current = typeof json.you === "string" ? json.you : null;
          try {
            if (who.current) localStorage.setItem(YOU, who.current);
          } catch {}
          const journal = readJournal();
          const now = Date.now();
          const expired = tooOld(journal, now);
          // Team-password work (or work whose author is unknown) is anyone's; a person's is only theirs.
          const mineToReplay = (e: PendingEntry) =>
            !e.who || e.who === "team" || !who.current || e.who === who.current;
          const alive = liveTabs();
          // Work on a company created in a tab still open waits for it: without it, it has nothing to go on.
          const waits = new Set(journal.filter((e) => alive.has(e.tab) && e.kind === "save" && !e.base && e.rev == null).map((e) => e.id));
          const ofLiveTab = (e: PendingEntry) => alive.has(e.tab) || (waits.has(e.id) && unsent(e));
          // Work a load already replayed (its tab looked gone: e.g. frozen in the background) that the tab
          // wrote back unchanged when it woke is not replayed again (see TAKEN).
          const taken = readTaken(now);
          // (The same copy: a clock set back must not make a later edit look like the one replayed.)
          const again = (e: PendingEntry) => {
            const r = taken[takenKey(e)];
            return e.kind === "save" && !!r && r[0] >= (e.at ?? "\uffff") && (r[2] === undefined || r[2] === digest(e.data ?? null));
          };
          const replay = journal.filter((e) => !ofLiveTab(e) && !expired(e) && mineToReplay(e) && !again(e));
          const keep = journal.filter((e) => ofLiveTab(e) || (!expired(e) && !mineToReplay(e) && !again(e)));
          // Only a receipt is proof: a save without one is "cannot tell" (receipts are written after the save).
          const landed = Array.isArray(json.landed) ? new Set<string>(json.landed.filter((x: unknown) => typeof x === "string")) : null;
          // This browser's work on a local company uploaded under another id goes with it (not work that
          // started from the server's company with the old id).
          const moveWith = (e: PendingEntry) => {
            const to = renamed.get(e.id);
            if (!to || !unsent(e)) return e;
            const srv = server.find((x) => x.id === e.id);
            return srv && sameNote(e.kind === "save" ? (e.base ?? e.data) : null, srv) ? e : rekey(e, to);
          };
          const replayedAs = new Map(Object.entries(taken).flatMap(([k, v]) => (v[3] ? [[k, v[3]] as [string, string]] : [])));
          let goneMade = new Set(Object.keys(readGoneMade(now)));
          // A company whose GONE_MADE marks are kept reached the server after all (the server has a copy
          // of it, or a receipt confirms a save of it in the journal, e.g. one whose answer was lost): it
          // can be deleted there now, so old work no longer brings it back.
          if (goneMade.size) {
            const held = (s: Startup | null | undefined) => marks(s).some((m) => goneMade.has(m));
            const onServer = server.filter(held);
            const sent = journal.filter((e) => e.kind === "save" && triesOf(e).some((t) => idsOf(t).some((i) => landed?.has(i))));
            const proof = [...onServer, ...sent.flatMap((e) => [e.base, e.data])];
            // (Through the work on those companies only, as a confirmed save does, see dropMade: work under
            // another id may be another copy, which is kept where it is.)
            const ids = new Set([...onServer.map((x) => x.id), ...sent.map((e) => e.id)]);
            const up = proof.length ? [...family(proof, journal.filter((e) => ids.has(e.id)), true)].filter((m) => goneMade.has(m)) : [];
            if (up.length) {
              noteGoneMade(up, now, true);
              goneMade = new Set(Object.keys(readGoneMade(now)));
            }
          }
          const upMade = new Set(Object.keys(readUpMade(now)));
          const r = replayJournal(replay.map(moveWith), list, server, json.revs, now, landed, journal.map((e) => e.id), renamed.values(), replayedAs, goneMade, upMade);
          list = r.list;
          // A company this load saves as new is on the server once that save is confirmed (see GONE_MADE).
          for (const [id, s] of r.saves)
            if (s.base == null) dropMade.current.set(id, [...family([list.find((x) => x.id === id)], journal.filter((e) => e.id === id), true)]);
          for (const [id, s] of r.saves) {
            dirty.current.add(id);
            pending.current.set(id, s.base);
            pendingRev.current.set(id, s.rev);
            if (s.at) editedAt.current.set(id, s.at);
            // Kept with this tab's entry if its save gets no answer (see PendingEntry.fieldAt and took).
            if (s.times.size) fieldAt.current.set(id, Object.fromEntries(s.times));
            if (s.took.length) tookOver.current.set(id, s.took);
          }
          for (const [id, rev] of r.deletes) {
            deleted.current.add(id);
            pendingDel.current.add(id);
            delRev.current.set(id, rev);
          }
          journaling.current = true;
          latest.current = list;
          if (journal.length) {
            persist(keep);
            // Recorded once this tab's journal holds the replayed work (not when it could not be written).
            if (!journalFull.current) writeTaken(taken, replay, now);
          }
          setStartups(list);
          setBackend("supabase");
          setReady(true);
          if (dirty.current.size || deleted.current.size) timer.current = setTimeout(() => flushRef.current(), 700);
          return;
        }
      } catch (e) {
        if (e instanceof SignedOut) {
          if (e.status === 401) goToLogin();
          setSyncError(e.message);
          return;
        }
        // Supabase configured but unreachable / table missing: keep working locally and say why.
        // Edits made meanwhile go to the journal and are saved after the next successful load.
        setSyncError((e as Error).message);
        cloudDown.current = (e as Error).message;
        degraded.current = true;
        journaling.current = true;
        try {
          who.current = localStorage.getItem(YOU);
        } catch {}
        // Only the cached revisions, with the copies they belong to: not the server's from a load that
        // failed after reading them (e.g. an upload with no answer), whose copies are not shown.
        revs.current.clear();
        bases.current.clear();
        hasRevs.current = false;
        for (const [id, rev] of cachedRevs) revs.current.set(id, rev);
      }
      // Without a cached list: the sample companies, unless this browser already used the server (its
      // companies are there; samples edited now would be saved to it later).
      let synced = false;
      try {
        synced = degraded.current && !!localStorage.getItem(SYNCED);
      } catch {}
      let shown = local ?? (synced ? [] : sampleStartups());
      // The cached list may have been written by another tab that did not have this browser's
      // unconfirmed work: it is shown on top, as the next successful load will apply it.
      if (degraded.current) {
        const placed = new Map<string, PendingEntry[]>();
        shown = withJournal(shown, readJournal(), who.current, Date.now(), revs.current, !!local, placed);
        shownWork.current = placed;
      }
      setStartups(shown);
      setBackend("local");
      setReady(true);
    })();
  }, [onLogin, persist]);

  // ---- local cache and journal ----
  const cacheFull = useRef(false); // without Supabase: the last change could not be stored
  // Without Supabase: companies changed since the cached list was last written, with the copy before
  // the first of those changes (null: created). Until it is written they exist only in this tab.
  const unstored = useRef(new Map<string, Startup | null>());
  const followed = useRef<Startup[] | null>(null); // the list just taken from another tab
  const lastKey = useRef<string | null>(null); // without Supabase: the cached list as this tab last read or wrote it
  const tookIn = useRef(new WeakMap<Startup[], string>()); // a list taken from another tab -> what it took in
  const followRef = useRef<(raw: string) => boolean>(() => false);
  // With Supabase, another tab may have written the cached list with an older copy of a company than
  // this tab has (it loaded just before a save of this tab went through); a later visit without the
  // server would show and edit that copy. After a refresh or a save, this tab puts in it its own copy
  // of each company it has a later revision of than the copy cached (with its revision). A cached
  // revision never goes down, so tabs never take turns at it.
  const freshenKey = useCallback(() => {
    if (!keyByOthers.current || adopting.current || backendRef.current !== "supabase" || keyChecked.current === revsTick.current) return;
    keyChecked.current = revsTick.current;
    let cachedList: Startup[];
    let cached: Map<string, number>;
    try {
      const raw = localStorage.getItem(KEY);
      cachedList = raw ? JSON.parse(raw) : null;
      if (!Array.isArray(cachedList)) return;
      cached = readCachedRevs(raw);
    } catch {
      return;
    }
    // Only copies cached with a lower revision are replaced (by this tab's): the others stay as they are.
    const mine = new Map<string, Startup>();
    for (const s of latest.current) {
      const rev = revs.current.get(s.id);
      const at = cached.get(s.id);
      if (rev != null && at != null && at < rev) mine.set(s.id, s);
    }
    if (!mine.size) return;
    const list = cachedList.map((x) => mine.get(x?.id) ?? x);
    const listRevs = new Map<string, number>();
    for (const x of list) {
      const rev = mine.has(x.id) ? revs.current.get(x.id) : cached.get(x.id);
      if (rev != null) listRevs.set(x.id, rev);
    }
    try {
      localStorage.setItem(KEY, JSON.stringify(list));
      cacheRevs(list, listRevs);
    } catch {
      // Not rewritten (storage full): an outdated cache must not stay (see the cache effect).
      try {
        if (localStorage.getItem(SYNCED)) localStorage.removeItem(KEY);
      } catch {}
    }
  }, []);
  useEffect(() => {
    adopting.current = false;
    const following = startups === followed.current;
    followed.current = null;
    if (!ready) return;
    try {
      const next = JSON.stringify(startups);
      if (!journaling.current) {
        // Without Supabase the list is the only copy: one another tab wrote since this tab last read or
        // wrote it is taken in first (see follow), so that writing does not undo it. Read as rendered:
        // a list taken in after this render is not in it yet.
        const took = tookIn.current.get(startups);
        if (took !== undefined) lastKey.current = took;
        const now = localStorage.getItem(KEY);
        if (now !== null && now !== next && now !== lastKey.current && followRef.current(now)) return;
      }
      // Without the server, a tab that just took another tab's list leaves it as written: what it adds
      // is its own unconfirmed work, which is in the journal (writing it back, the two tabs would take
      // turns at it forever).
      if (!(following && degraded.current) && localStorage.getItem(KEY) !== next) localStorage.setItem(KEY, next);
      lastKey.current = next;
      keyByOthers.current = false;
      unstored.current.clear();
      if (cacheFull.current) {
        cacheFull.current = false;
        setSync("idle");
        setSyncError(null);
      }
    } catch {
      // Not rewritten (storage full): once this browser's companies were uploaded it is only a cache,
      // and an outdated one must not be shown (and edited) on a later visit without the server.
      try {
        if (journaling.current && localStorage.getItem(SYNCED)) localStorage.removeItem(KEY);
      } catch {}
      // Without Supabase it is the only copy: say so.
      if (!journaling.current) {
        cacheFull.current = true;
        setSync("error");
        setSyncError("This browser could not store your latest changes (its storage is full or blocked): copy them somewhere safe before closing this tab.");
      }
    }
    persist();
  }, [startups, ready, persist]);

  // ---- other tabs of this browser ----
  // With Supabase the server decides: another tab's change is fetched from it, never copied from that
  // tab's local list (which may be older, or miss what this tab has not saved yet). Without it, follow
  // the other tab's list, keeping this tab's own unconfirmed work.
  useEffect(() => {
    let soon: ReturnType<typeof setTimeout> | null = null;
    const onStorage = (e: StorageEvent) => {
      if (e.key !== KEY || !e.newValue) return;
      if (backendRef.current === "supabase") {
        keyByOthers.current = true;
        keyChecked.current = -1;
        soon ??= setTimeout(() => {
          soon = null;
          refreshRef.current();
        }, 1000);
        return;
      }
      // Without Supabase, an older write (a newer one's event follows): taken in, it would be written back.
      try {
        if (!journaling.current && e.newValue !== localStorage.getItem(KEY)) return;
      } catch {}
      followRef.current(e.newValue);
    };
    // Takes in the list `raw` another tab wrote, keeping this tab's own unconfirmed work. False: it is
    // not a list.
    followRef.current = (raw: string) => {
      let incoming: Startup[];
      try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return false;
        incoming = parsed.map(normalizeStartup);
      } catch {
        return false;
      }
      // This tab's changes not stored yet (plain local mode) and the copies they are measured against,
      // as React applies this (after any earlier follow): read once, as React may run it twice.
      let was: Map<string, Startup | null> | null = null;
      setStartups((all) => {
        was ??= new Map(unstored.current);
        const before = was;
        const mine = (id: string) => pending.current.has(id);
        // What is still not stored afterwards, against the copies taken in now (null: created here;
        // undefined: nothing left), so that a later change of the other tab is not taken for one here.
        const after = new Map<string, Startup | null | undefined>();
        const taken = new Set([...incoming.map((x) => x.id), ...all.map((x) => x.id)]);
        const elsewhere = (s: Startup, here: Startup) => {
          const to = freshId(s.id, taken);
          after.set(s.id, undefined);
          after.set(to, null);
          return [{ ...here, id: to }, s];
        };
        // A change not stored yet is merged with the other tab's copy (this tab's wins where both
        // changed); deleted here, it stays deleted unless the other tab changed it. Created here while
        // the other tab stored one with the same id, or changed here while the other tab stored another
        // company under its id (their notes tell): this tab's goes under a new id, both stay.
        const merged = (s: Startup): Startup[] => {
          const here = all.find((x) => x.id === s.id);
          if (!before.has(s.id)) return [mine(s.id) ? (here ?? s) : s];
          const base = before.get(s.id) ?? null;
          if (!here) {
            if (base && same(s, base)) return [];
            after.set(s.id, undefined);
            return [s];
          }
          if (!base) {
            if (!same(s, here)) return elsewhere(s, here);
            after.set(s.id, undefined);
            return [here];
          }
          if (marks(base).length && marks(s).length && !sameOrigin(base, s)) return elsewhere(s, here);
          after.set(s.id, s);
          return [normalizeStartup(merge3(base, here, s))];
        };
        const next = incoming.filter((s) => !pendingDel.current.has(s.id)).flatMap(merged);
        const keep = (id: string) => mine(id) || before.has(id);
        for (const s of all) if (keep(s.id) && !next.some((x) => x.id === s.id)) next.unshift(s);
        for (const [id, v] of after) {
          if (v === undefined) unstored.current.delete(id);
          else unstored.current.set(id, v);
        }
        // A company now shown as the other tab's list has it no longer shows the journal's work this
        // tab's view put on it: a deletion of it covers none (see forget).
        for (const id of [...shownWork.current.keys()]) {
          const was = all.find((x) => x.id === id);
          const now = next.find((x) => x.id === id);
          if (!was || !now || (now !== was && !same(now, was))) shownWork.current.set(id, []);
        }
        followed.current = next;
        tookIn.current.set(next, raw);
        return next;
      });
      return true;
    };
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("storage", onStorage);
      if (soon) clearTimeout(soon);
    };
  }, []);

  /** Puts a server copy into the list; this browser's unsaved edits to it are merged on top. */
  const adopt = useCallback((all: Startup[], revMap: Record<string, number>, gone: string[] = [], receipts: Set<string> | null = null) => {
    // A copy read before this browser's own save finished is older than what it has: ignore it.
    // A company being saved right now is left alone: if someone else changed it, that save gets a
    // conflict and merges both versions itself.
    const list = all.filter((s) => {
      if (saving.current.has(s.id)) return false;
      const known = revs.current.get(s.id);
      return !(known != null && revMap[s.id] != null && revMap[s.id] < known);
    });
    gone = gone.filter((id) => !saving.current.has(id));
    if (!list.length && !gone.length) return;
    // The copies this browser's edits started from, read now: remember() below replaces them before
    // React runs the update. Same for saves of ours that got no answer (see settle).
    const baseOf = new Map(list.map((t) => [t.id, bases.current.get(t.id)]));
    const triesFor = new Map(list.map((t) => [t.id, unsure.current.get(t.id)]));
    // A load replayed and saved the copy this tab last wrote (see rebased): the work starts from it,
    // unless a later save of this tab is in their copy (its saves before that copy are settled by it).
    const ours = list.filter((t) => pending.current.has(t.id));
    const taken = ours.length && (written.current.size || rebasedTo.current.size) ? readTaken(Date.now()) : undefined;
    const replayedFor = new Map<string, Startup>();
    for (const t of taken ? ours : []) {
      const w = written.current.get(t.id);
      if (w && rebased(t.id, w, taken!)) {
        const left = notSettledBy(w, triesFor.get(t.id));
        if (left.length) triesFor.set(t.id, left);
        else triesFor.delete(t.id);
      }
      const c = replayedCopy(t.id, written.current, rebasedTo.current, taken);
      if (!c) continue;
      replayedFor.set(t.id, c);
      rebasedTo.current.delete(t.id);
      written.current.delete(t.id);
    }
    adopting.current = true;
    setStartups((cur) => {
      let next = [...cur];
      for (const theirs of list) {
        const i = next.findIndex((x) => x.id === theirs.id);
        if (i >= 0 && pending.current.has(theirs.id)) {
          const replayed = replayedFor.get(theirs.id);
          const settled = settle(triesFor.get(theirs.id), theirs, receipts);
          const { landed, unsureOnly } = !settled.landed && replayed ? { landed: normalizeStartup(replayed), unsureOnly: settled.unsureOnly } : settled;
          const base = landed ?? parse(baseOf.get(theirs.id)) ?? normalizeStartup(emptyStartup(theirs.id, next[i].name));
          next[i] = normalizeStartup(
            unsureOnly ? merge3(ownBase(base, theirs, sentCopies(triesFor.get(theirs.id), theirs)) as Startup, theirs, next[i]) : merge3(base, next[i], theirs),
          );
          // The unsaved work now starts from their copy (idempotent: React may run this twice). Earlier
          // saves with no answer are settled by it: either in it, or refused (based on an older revision).
          pending.current.set(theirs.id, theirs);
          pendingRev.current.set(theirs.id, revMap[theirs.id] ?? null);
          unsure.current.delete(theirs.id);
          // Nor is the copy last written, older than their copy, alone what a load may rebase this work on now.
          mergeIntoWritten(written.current, theirs.id, (d) =>
            unsureOnly ? merge3(ownBase(base, theirs, sentCopies(triesFor.get(theirs.id), theirs)) as Startup, theirs, d) : merge3(base, d, theirs),
          );
        } else if (i >= 0) next[i] = theirs;
        else if (!pendingDel.current.has(theirs.id)) next = [theirs, ...next];
      }
      const drop = new Set(gone.filter((id) => !pending.current.has(id)));
      if (drop.size) next = next.filter((x) => !drop.has(x.id));
      latest.current = next;
      return next;
    });
    remember(list, revMap);
    for (const id of gone) {
      if (pending.current.has(id)) continue;
      revs.current.delete(id);
      bases.current.delete(id);
    }
  }, []);

  // ---- push changes to Supabase (debounced, per dossier) ----
  // True: the server has this page's copy (saved, or it already held all of it); false: not saved.
  const saveOne = useCallback(async (id: string): Promise<boolean> => {
    let s = latest.current.find((x) => x.id === id);
    for (let attempt = 0; s && attempt < 4; attempt++) {
      if (pendingDel.current.has(id)) return false; // deleted here meanwhile: do not bring it back
      const rev = revs.current.get(id);
      // Known revision: save only if unchanged since. Unknown (a company created here): create it
      // only if nobody created the same one meanwhile (e.g. Claude adding the same company).
      const cond: Record<string, string> = !hasRevs.current ? {} : rev != null ? { "If-Match": `"${rev}"` } : { "If-None-Match": "*" };
      const body = JSON.stringify(s);
      const attempt: Attempt = { saveId: newSaveId(), rev: rev ?? null, body };
      attemptAt.current.set(attempt, writes.current);
      inflight.current.set(id, attempt);
      // No answer, or a server error: it may still have been applied. Kept until a save is confirmed or
      // the server copy settles it. The same copy sent again counts once; at most 30 different ones
      // (the first, and the latest).
      const maybe = () => {
        if (settledTries.current.has(attempt)) return; // a replayed copy settled it (see persist)
        const list = unsure.current.get(id) ?? [];
        const twin = list.find((a) => a.body === attempt.body);
        if (twin) twin.also = [...(twin.also ?? []), attempt.saveId].slice(-10);
        else if (list.length < 30) unsure.current.set(id, [...list, attempt]);
        else {
          // The one dropped is remembered by digests and values (see Gone).
          addGone(list[0], normalizeStartup(JSON.parse(list[1].body)) as unknown as Record<string, unknown>, true);
          unsure.current.set(id, [list[0], ...list.slice(2), attempt]);
        }
      };
      let res: Response;
      let json: { rev?: number; error?: string; conflict?: boolean; data?: unknown };
      try {
        res = await fetch(`/api/dossiers/${encodeURIComponent(id)}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json", "X-Save-Id": attempt.saveId, ...cond },
          body,
          cache: "no-store",
          keepalive: unloading.current && body.length < 60_000,
        });
        json = await res.json().catch(() => ({}));
      } catch (e) {
        maybe();
        throw e;
      } finally {
        inflight.current.delete(id);
      }
      if (res.status === 401 || res.status === 403) throw failure(res, json);
      if (res.ok) {
        // Settled by a replayed copy (see persist): that copy, newer and saved after it, stays the base.
        const replayed = settledTries.current.has(attempt) ? rebasedTo.current.get(id) : undefined;
        bases.current.set(id, replayed ? JSON.stringify(replayed) : body);
        if (typeof json.rev === "number") revs.current.set(id, json.rev);
        revsTick.current++;
        unsure.current.delete(id);
        return true;
      }
      if (res.status >= 500) maybe();
      if (res.status !== 409 || !json.conflict) throw new Error(json.error ?? `HTTP ${res.status}`);
      // Someone saved this company meanwhile: merge their version with this browser's edits, retry.
      if (!json.data) {
        revs.current.delete(id);
        continue;
      }
      const theirs = normalizeStartup(json.data);
      // A load replayed and saved the copy this tab last wrote (see rebased): this tab's saves with no
      // answer so far made before it carried no newer copy, it settles them.
      const w = written.current.get(id);
      if (w && rebased(id, w, readTaken(Date.now()))) {
        rebasedTo.current.set(id, w.to ?? w.data);
        const left = notSettledBy(w, unsure.current.get(id));
        if (left.length) unsure.current.set(id, left);
        else unsure.current.delete(id);
        written.current.delete(id);
      }
      // A save of ours that got no answer may be in their copy. If it is exactly their copy, or its
      // receipt says so, it went through: start from it. If that cannot be told, their values stay
      // where both sides changed, except those our saves carried (see ownBase).
      let tries = unsure.current.get(id);
      let { landed, unsureOnly } = settle(tries, theirs);
      if (unsureOnly) {
        const receipts = await receiptsFor(id, tries);
        // Meanwhile a load may have confirmed the copy this tab last wrote (see above).
        const w2 = written.current.get(id);
        if (w2 && rebased(id, w2, readTaken(Date.now()))) {
          rebasedTo.current.set(id, w2.to ?? w2.data);
          const left = notSettledBy(w2, unsure.current.get(id));
          if (left.length) unsure.current.set(id, left);
          else unsure.current.delete(id);
          written.current.delete(id);
        }
        tries = unsure.current.get(id);
        ({ landed, unsureOnly } = settle(tries, theirs, receipts));
      }
      // If none of those later saves did, the copy a load replayed and saved went through: start from it.
      const replayed = replayedCopy(id, written.current, rebasedTo.current);
      rebasedTo.current.delete(id);
      if (replayed) written.current.delete(id);
      if (!landed && replayed) landed = normalizeStartup(replayed);
      // Read only now: what was typed while the receipts were asked for is part of it.
      if (pendingDel.current.has(id)) return false;
      const base = bases.current.get(id);
      const mine = latest.current.find((x) => x.id === id);
      if (!mine) return false; // deleted here meanwhile
      // Created on both sides at once: what each side filled in is kept (this browser wins ties).
      const from = landed ?? (base ? JSON.parse(base) : rev == null ? normalizeStartup(emptyStartup(id, mine.name)) : theirs);
      const merged = normalizeStartup(unsureOnly ? merge3(ownBase(from, theirs, sentCopies(tries, theirs)) as Startup, theirs, mine) : merge3(from, mine, theirs));
      if (typeof json.rev === "number") revs.current.set(id, json.rev);
      else revs.current.delete(id);
      revsTick.current++;
      bases.current.set(id, JSON.stringify(theirs));
      // The unsaved work now starts from their copy, which settles earlier saves with no answer.
      if (pending.current.has(id)) {
        pending.current.set(id, theirs);
        pendingRev.current.set(id, typeof json.rev === "number" ? json.rev : null);
      }
      unsure.current.delete(id);
      // Nor is the copy last written, older than their copy, alone what a load may rebase this work on now.
      mergeIntoWritten(written.current, id, (d) =>
        unsureOnly ? merge3(ownBase(from, theirs, sentCopies(tries, theirs)) as Startup, theirs, d) : merge3(from, d, theirs),
      );
      latest.current = latest.current.map((x) => (x.id === id ? merged : x));
      // An update made here but not yet rendered (e.g. a Notion sync) is merged in, not replaced.
      setStartups((all) => all.map((x) => (x.id !== id ? x : x === mine ? merged : normalizeStartup(merge3(mine, x, merged)))));
      // Nothing of ours left to save (not "saved" where it could not be told whether ours went through).
      if (same(merged, theirs)) return !unsureOnly;
      s = merged;
    }
    if (s) throw new Error("This company keeps changing elsewhere; your edit will be retried.");
    return false;
  }, []);

  // The session ended while edits were waiting: they stay in the journal for after the next sign-in.
  const signedOut = useCallback(
    (e: SignedOut) => {
      persist();
      if (e.status === 401) goToLogin();
    },
    [persist],
  );

  const schedule = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => flushRef.current(), 700);
  }, []);

  const flush = useCallback(async () => {
    timer.current = null;
    // One save at a time per company: what changed during a save goes out after it.
    const busy = saving.current;
    const ups = [...dirty.current].filter((id) => !busy.has(id));
    const dels = [...deleted.current].filter((id) => !busy.has(id));
    if (!ups.length && !dels.length) return;
    ups.forEach((id) => {
      dirty.current.delete(id);
      busy.add(id);
    });
    dels.forEach((id) => {
      deleted.current.delete(id);
      busy.add(id);
    });
    saves.current++;
    setSync("saving");
    const done = new Set<string>();
    let failed = false;
    const up = async (id: string) => {
      const saved = await saveOne(id);
      done.add(id);
      written.current.delete(id);
      rebasedTo.current.delete(id);
      // The work this load took over is on the server: the tabs it came from may build on it (see rebased).
      if (saved) confirmTaken(tookOver.current.get(id));
      const made = dropMade.current.get(id);
      if (made && !pendingDel.current.has(id)) {
        dropMade.current.delete(id);
        noteGoneMade(made, Date.now(), true);
      }
      // Confirmed. Edits made during the save start from what was just saved.
      tookOver.current.delete(id);
      if (dirty.current.has(id)) {
        pending.current.set(id, parse(bases.current.get(id)));
        pendingRev.current.set(id, revs.current.get(id) ?? null);
      } else {
        pending.current.delete(id);
        pendingRev.current.delete(id);
        editedAt.current.delete(id);
        fieldAt.current.delete(id);
      }
    };
    const del = async (id: string) => {
      await api(`/api/dossiers/${encodeURIComponent(id)}`, { method: "DELETE", keepalive: unloading.current });
      done.add(id);
      revs.current.delete(id);
      bases.current.delete(id);
      pendingDel.current.delete(id);
      delRev.current.delete(id);
      editedAt.current.delete(id);
      unsure.current.delete(id);
    };
    try {
      if (unloading.current) {
        // The page is going away: send everything now (later requests would never start).
        const results = await Promise.allSettled([...ups.map(up), ...dels.map(del)]);
        const err = results.find((x): x is PromiseRejectedResult => x.status === "rejected");
        if (err) throw err.reason;
      } else {
        for (const id of ups) await up(id);
        for (const id of dels) await del(id);
      }
      setSync("idle");
      setSyncError(null);
    } catch (e) {
      failed = true;
      // Put back what did not go through, so the next change (or focus) retries.
      for (const id of ups) if (!done.has(id) && !pendingDel.current.has(id)) dirty.current.add(id);
      for (const id of dels) if (!done.has(id) && !dirty.current.has(id)) deleted.current.add(id);
      setSync("error");
      setSyncError((e as Error).message);
      if (e instanceof SignedOut) signedOut(e);
    } finally {
      ups.forEach((id) => busy.delete(id));
      dels.forEach((id) => busy.delete(id));
      saves.current++;
      persist();
      freshenKey();
      if (!failed && (dirty.current.size || deleted.current.size) && !timer.current) schedule();
    }
  }, [saveOne, signedOut, persist, schedule, freshenKey]);

  flushRef.current = flush;

  const markDirty = useCallback(
    (id: string) => {
      editedAt.current.set(id, new Date().toISOString());
      if (remote) {
        if (!pending.current.has(id)) {
          pending.current.set(id, parse(bases.current.get(id)));
          pendingRev.current.set(id, revs.current.get(id) ?? null);
        }
        pendingDel.current.delete(id);
        deleted.current.delete(id);
        dirty.current.add(id);
        schedule();
      } else if (degraded.current) {
        // `latest` still holds the copy from before this edit.
        const before = latest.current.find((x) => x.id === id);
        if (before?.sample) return;
        if (!pending.current.has(id)) {
          pending.current.set(id, before ?? null);
          pendingRev.current.set(id, before ? (revs.current.get(id) ?? null) : null);
          if (!before) madeAt.current.set(id, Date.now());
        }
        pendingDel.current.delete(id);
      } else if (!unstored.current.has(id)) {
        // `latest` still holds the copy from before this edit.
        unstored.current.set(id, latest.current.find((x) => x.id === id) ?? null);
      }
    },
    [remote, schedule],
  );

  // Did the company `id` (not known to the server when this tab showed it) reach the server some other
  // way: a load replayed work on it (TAKEN; since this tab created it, if it did: an earlier company may
  // have had its id), the cached list has its revision, or this browser's first upload ran since this
  // page loaded?
  // `first`: when the earliest work on this company in the journal was done (records older than it are
  // about another company that had its id).
  const reachedServer = useCallback((id: string, first = 0) => {
    try {
      const r = JSON.parse(localStorage.getItem(REVS) || "{}");
      if (r && typeof r === "object" && Object.prototype.hasOwnProperty.call(r, id)) return true;
      const since = madeAt.current.get(id) ?? first;
      // Not a replay whose load's save as new is still waiting in the journal, unconfirmed (no base, no
      // revision, taking over that tab's work): it may never have reached the server.
      const waiting = readJournal().filter((e) => e.id === id && e.kind === "save" && !e.base && e.rev == null && Array.isArray(e.took));
      const names = (ts: Took[] | undefined, tab: string, depth = 0): boolean =>
        Array.isArray(ts) && ts.some((t) => !!t && (t.tab === tab || (depth < 8 && names(t.took, tab, depth + 1))));
      const counts = ([k, v]: [string, Taken]) => k.endsWith(`|${id}|save`) && v[1] >= since && (v[4] === 1 || !waiting.some((e) => names(e.took, k.split("|")[0])));
      if (Object.entries(readTaken(Date.now())).some(counts)) return true;
      return !syncedAtLoad.current && !!localStorage.getItem(SYNCED);
    } catch {
      return true;
    }
  }, []);
  const forget = useCallback(
    (id: string) => {
      // This tab's entry on it, if it has one: a load may have taken it over (see PendingEntry.took).
      const ownAt = pending.current.has(id) ? editedAt.current.get(id) : undefined;
      editedAt.current.set(id, new Date().toISOString());
      fieldAt.current.delete(id);
      tookOver.current.delete(id);
      written.current.delete(id);
      rebasedTo.current.delete(id);
      if (remote) {
        dirty.current.delete(id);
        deleted.current.add(id);
        pending.current.delete(id);
        pendingRev.current.delete(id);
        pendingDel.current.add(id);
        delRev.current.set(id, revs.current.get(id) ?? null);
        // If it gets no answer: of the journal's work it goes with the other tabs' saves this view holds
        // (e.g. one that went through and was picked up here); a load applies or keeps the rest.
        const shown = latest.current.find((x) => x.id === id);
        const tab = thisTab();
        delCovers.current.set(
          id,
          shown
            ? readJournal()
                .filter((e) => e.kind === "save" && e.id === id && e.tab !== tab && holds(shown, e))
                .map((e) => ({ tab: e.tab, id: e.id, at: e.at }))
            : [],
        );
      } else if (degraded.current) {
        // Applied after the next successful load if the company is still at the revision last seen.
        // With it goes the journal's work this view showed on it (wherever that load puts it): what
        // the page load put on it, and, when this tab has no work of its own on it (its copy is then
        // the one it took in from other tabs' cached list), other tabs' work on it that copy holds,
        // and the work carried into a copy such work was made on.
        const createdHere = pending.current.has(id) && pending.current.get(id) === null;
        const shown = latest.current.find((x) => x.id === id);
        const seen = [...(shownWork.current.get(id) ?? [])];
        // (Saves of this company: under its id another tab may have had a teammate's.)
        const ofIt = readJournal().filter((e) => e.kind === "save" && e.id === id);
        const fam = family([shown], ofIt, true);
        const tab = thisTab();
        if (shown && !pending.current.has(id)) {
          const isSeen = (e: PendingEntry) => seen.some((x) => x.tab === e.tab && x.id === e.id && x.at === e.at);
          // Work a covered save started from, where everything of it the shown copy lacks is a part that
          // save changed afterwards.
          const N = normalizeStartup;
          const parts = (a: Startup, b: Startup) => changedPaths(N({ ...a, id }), N({ ...b, id })).map(pathKey);
          const within = (p: string, qs: string[]) => qs.some((q) => p === q || p.startsWith(q + SEP));
          const carried = (e: PendingEntry) => {
            if (e.kind !== "save" || !e.data) return false;
            const mine = N({ ...e.data, id });
            const from = e.base ? N({ ...e.base, id }) : N(emptyStartup(id, mine.name));
            const miss = changedPaths(N(shown), N(merge3(from, mine, N(shown)))).map(pathKey);
            return seen.some(
              (c) => c.kind === "save" && !!c.base && !!c.data && c.id === e.id && holds(c.base, e) && miss.every((p) => within(p, parts(c.base!, c.data!))),
            );
          };
          for (let grew = true; grew; ) {
            grew = false;
            for (const e of ofIt)
              if (e.tab !== tab && !isSeen(e) && (inFamily(e.base, fam) || inFamily(e.data, fam)) && (holds(shown, e) || carried(e) || overridden(shown, e, seen))) {
                seen.push(e);
                grew = true;
              }
          }
        }
        const covers = seen.map((e) => ({ tab: e.tab, id: e.id, at: e.at }));
        if (ownAt) covers.push({ tab, id, at: ownAt });
        // Not known to the server (created here, or with no revision) and, as far as this browser can
        // tell, never on it (see GONE_MADE).
        // (No revision alone does not tell: the journal must hold its creation.)
        const mine = ofIt.filter((e) => inFamily(e.base, fam) || inFamily(e.data, fam));
        const made = createdHere || (revs.current.get(id) == null && mine.some((e) => !e.base && e.rev == null && inFamily(e.data, fam)));
        const first = Math.min(...mine.map((e) => Date.parse(e.at ?? "")).filter(Number.isFinite));
        if (made && !reachedServer(id, Number.isFinite(first) ? first : 0)) noteGoneMade([...fam], Date.now());
        // A load took over this tab's creation (its save may have gone): the deletion is recorded.
        const takenOwn = createdHere && !!readTaken(Date.now())[`${tab}|${id}|save`];
        pending.current.delete(id);
        pendingRev.current.delete(id);
        if (!createdHere || seen.length || takenOwn) {
          pendingDel.current.add(id);
          delRev.current.set(id, revs.current.get(id) ?? null);
          delCovers.current.set(id, covers);
        }
      } else if (!unstored.current.has(id)) {
        unstored.current.set(id, latest.current.find((x) => x.id === id) ?? null);
      }
    },
    [remote, reachedServer],
  );

  // ---- pick up changes made elsewhere (teammates, Claude): on focus, and every 15 s while visible ----
  const refreshing = useRef(false);
  useEffect(() => {
    if (!remote) return;
    const refresh = async () => {
      if (refreshing.current) return;
      refreshing.current = true;
      try {
        if (dirty.current.size || deleted.current.size) await flush();
        if (hasRevs.current) {
          const { revs: server } = (await api("/api/dossiers?revs=1")) as { revs?: Record<string, number> };
          if (!server) return;
          const changed = Object.keys(server).filter((id) => revs.current.get(id) !== server[id] && !pendingDel.current.has(id));
          const gone = [...revs.current.keys()].filter((id) => !(id in server));
          // Saves of ours with no answer, to those companies: ask whether they went through (see settle).
          const asked = askIds(changed.flatMap((id) => (pending.current.has(id) ? (unsure.current.get(id) ?? []) : [])));
          const json = changed.length
            ? await api(`/api/dossiers?ids=${changed.slice(0, 200).join(",")}${asked.length ? `&saves=${asked.join(",")}` : ""}`)
            : { dossiers: [], revs: {} };
          const receipts = Array.isArray(json.landed) ? new Set<string>(json.landed.filter((x: unknown) => typeof x === "string")) : null;
          adopt((json.dossiers as unknown[]).map(normalizeStartup), json.revs ?? {}, gone, receipts);
          // Up to date with the server: the cached list may hold older copies (see freshenKey).
          freshenKey();
          return;
        }
        const before = saves.current;
        const json = await api("/api/dossiers");
        if (!json.configured) return;
        // Edited, deleted or saved during the request: this copy may be older; the next refresh picks it up.
        if (pending.current.size || pendingDel.current.size || dirty.current.size || deleted.current.size || saving.current.size || saves.current !== before) return;
        const list = (json.dossiers as unknown[]).map(normalizeStartup);
        remember(list, undefined);
        setStartups(list);
      } catch (e) {
        if (e instanceof SignedOut) signedOut(e);
      } finally {
        refreshing.current = false;
      }
    };
    refreshRef.current = refresh;
    const onVisible = () => document.visibilityState === "visible" && refresh();
    const poll = setInterval(() => document.visibilityState === "visible" && refresh(), 15_000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(poll);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisible);
      refreshRef.current = async () => {};
    };
  }, [remote, flush, adopt, signedOut, freshenKey]);

  // ---- this tab is open (see TABS) ----
  useEffect(() => {
    beat();
    const t = setInterval(() => beat(), 20_000);
    return () => clearInterval(t);
  }, []);

  // Save pending changes before the page goes away (the journal keeps them if this does not finish).
  useEffect(() => {
    const onHide = () => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
      if (dirty.current.size || deleted.current.size) {
        unloading.current = true;
        void flushRef.current();
      }
      // After the requests went out: those still on their way are marked as sent.
      persist();
      beat(false);
    };
    const onShow = (e: PageTransitionEvent) => {
      unloading.current = false;
      beat();
      // Back from the browser's page cache: another tab may have taken over this tab's unsaved work
      // meanwhile. Reload rather than save it a second time.
      if (e.persisted && (pending.current.size || pendingDel.current.size)) {
        // The journal has this tab's work from when it was hidden (or the tab that took it over saved
        // it): the reload must not write this copy back or send it.
        journaling.current = false;
        dirty.current.clear();
        deleted.current.clear();
        window.location.reload();
      }
    };
    window.addEventListener("pagehide", onHide);
    window.addEventListener("pageshow", onShow);
    return () => {
      window.removeEventListener("pagehide", onHide);
      window.removeEventListener("pageshow", onShow);
    };
  }, [persist]);

  // When this tab changed each part of a company by hand (see PendingEntry.fieldAt). React may run
  // the updaters that call it twice: it records the same.
  const stampFields = useCallback((prev: Startup | undefined, next: Startup, now: string) => {
    if (!prev) return;
    const changed = changedPaths(prev, next).filter((p) => p[0] !== "id");
    if (!changed.length) return;
    const t = { ...(fieldAt.current.get(next.id) ?? {}) };
    for (const p of changed) t[pathKey(p)] = now;
    fieldAt.current.set(next.id, t);
  }, []);
  const save = useCallback(
    (s: Startup, basedOn?: Startup) => {
      // Built from an older copy (e.g. a Notion sync that took a few seconds) of a company deleted
      // meanwhile: it stays deleted.
      if (basedOn && (pendingDel.current.has(s.id) || !latest.current.some((x) => x.id === s.id))) return;
      const now = new Date().toISOString();
      setStartups((all) => {
        const prev = all.find((x) => x.id === s.id);
        // Built from an older copy: what changed here meanwhile (by hand, a teammate, Claude) wins;
        // this save only adds what it changed and nobody else did.
        // Rows it added get their identity first (a random one, not one derived from their content).
        const mine = basedOn && prev && JSON.stringify(prev) !== JSON.stringify(basedOn) ? normalizeStartup(merge3(basedOn, prev, withIds(prev, s))) : s;
        const next = withIds(prev, withStageHistory(prev, mine));
        stampFields(prev, next, now);
        return prev ? all.map((x) => (x.id === s.id ? next : x)) : [next, ...all];
      });
      markDirty(s.id);
    },
    [markDirty, stampFields],
  );
  const update = useCallback(
    (id: string, fn: (s: Startup) => Startup) => {
      const now = new Date().toISOString();
      setStartups((all) =>
        all.map((x) => {
          if (x.id !== id) return x;
          const next = withIds(x, withStageHistory(x, fn(x)));
          stampFields(x, next, now);
          return next;
        }),
      );
      markDirty(id);
    },
    [markDirty, stampFields],
  );
  const remove = useCallback(
    (id: string) => {
      setStartups((all) => all.filter((x) => x.id !== id));
      forget(id);
      if (remote) schedule();
    },
    [remote, schedule, forget],
  );
  const removeMany = useCallback(
    (ids: string[]) => {
      const drop = new Set(ids);
      setStartups((all) => all.filter((x) => !drop.has(x.id)));
      ids.forEach(forget);
      if (remote) schedule();
    },
    [remote, schedule, forget],
  );
  // Only offered in local mode: with Supabase it would wipe the team's data.
  const reset = useCallback(() => {
    if (!remote) setStartups(sampleStartups());
  }, [remote]);

  const value = useMemo<Store>(
    () => ({
      ready, startups, backend, sync, syncError,
      get: (id) => startups.find((s) => s.id === id),
      save, update, remove, removeMany, reset,
    }),
    [ready, startups, backend, sync, syncError, save, update, remove, removeMany, reset],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useStore() {
  const c = useContext(Ctx);
  if (!c) throw new Error("useStore outside StoreProvider");
  return c;
}
