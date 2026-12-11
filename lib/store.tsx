"use client";

// Dossier store.
// - With Supabase configured (see README) dossiers live in the shared `dossiers` table: each change is
//   saved to the server, and changes made elsewhere (teammates, Claude) are picked up when the window
//   regains focus and every few seconds while it is visible. Saves carry the revision they started
//   from: if someone saved in between, both changes are merged (lib/merge.ts) instead of one
//   silently overwriting the other. The browser keeps a local copy as a cache.
// - Without Supabase everything stays in this browser's localStorage, as before.
// In both modes, tabs of the same browser follow each other's changes instead of overwriting them.
import { usePathname } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { merge3 } from "./merge";
import { emptyStartup, normalizeStartup } from "./model";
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
  save: (s: Startup) => void;
  update: (id: string, fn: (s: Startup) => Startup) => void;
  remove: (id: string) => void;
  removeMany: (ids: string[]) => void;
  reset: () => void;
}

const Ctx = createContext<Store | null>(null);

function readLocal(): Startup[] | null {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(KEY);
  } catch {}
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

async function api(path: string, init?: RequestInit) {
  const res = await fetch(path, { ...init, headers: { "Content-Type": "application/json" }, cache: "no-store" });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json;
}

export function StoreProvider({ children }: { children: ReactNode }) {
  const [startups, setStartups] = useState<Startup[]>([]);
  const [ready, setReady] = useState(false);
  const [backend, setBackend] = useState<Backend>("loading");
  const [sync, setSync] = useState<SyncState>("idle");
  const [syncError, setSyncError] = useState<string | null>(null);

  const latest = useRef<Startup[]>([]);
  latest.current = startups;
  const dirty = useRef(new Set<string>()); // ids to upsert
  const deleted = useRef(new Set<string>()); // ids to delete
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saves = useRef(0); // counts saves, so a refresh can tell its snapshot predates one
  const saving = useRef(new Set<string>()); // companies whose save is on its way to the server
  const remote = backend === "supabase";
  // Server revision of each dossier, and the server copy it belongs to (the base for merges).
  const revs = useRef(new Map<string, number>());
  const bases = useRef(new Map<string, string>());
  const hasRevs = useRef(false);
  const remember = (list: Startup[], revMap: Record<string, number> | undefined) => {
    if (!revMap) return;
    hasRevs.current = true;
    for (const d of list) {
      if (typeof revMap[d.id] !== "number") continue;
      revs.current.set(d.id, revMap[d.id]);
      bases.current.set(d.id, JSON.stringify(d));
    }
  };

  // ---- initial load ----
  // Not on /login: before sign-in the API answers 401 and nothing should be written. The load starts
  // as soon as the user leaves that page (a full reload after sign-in, or a client-side link), once.
  const onLogin = usePathname() === "/login";
  const started = useRef(false);
  useEffect(() => {
    if (onLogin || started.current) return;
    started.current = true;
    (async () => {
      const local = readLocal();
      try {
        const json = await api("/api/dossiers");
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
          const onlyLocal = firstTime ? (local ?? []).filter((s) => !s.sample && !ids.has(s.id)) : [];
          if (onlyLocal.length) await api("/api/dossiers", { method: "POST", body: JSON.stringify({ dossiers: onlyLocal }) });
          try {
            localStorage.setItem(SYNCED, new Date().toISOString());
          } catch {}
          setStartups([...server, ...onlyLocal]);
          setBackend("supabase");
          setReady(true);
          return;
        }
      } catch (e) {
        // Supabase configured but unreachable / table missing: keep working locally and say why.
        setSyncError((e as Error).message);
      }
      setStartups(local ?? sampleStartups());
      setBackend("local");
      setReady(true);
    })();
  }, [onLogin]);

  // ---- local cache (both modes) ----
  useEffect(() => {
    if (!ready) return;
    try {
      const next = JSON.stringify(startups);
      if (localStorage.getItem(KEY) !== next) localStorage.setItem(KEY, next);
    } catch {}
  }, [startups, ready]);

  // ---- other tabs of this browser: follow their changes instead of overwriting them ----
  // Each tab saves its own edits to the server, so a tab only adopts what another tab shows.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== KEY || !e.newValue) return;
      try {
        const parsed = JSON.parse(e.newValue);
        if (!Array.isArray(parsed)) return;
        const incoming: Startup[] = parsed.map(normalizeStartup);
        // Keep this tab's own unsaved edits.
        setStartups((all) => incoming.map((s) => (dirty.current.has(s.id) ? (all.find((x) => x.id === s.id) ?? s) : s)));
      } catch {}
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  /** Puts a server copy into the list; this browser's unsaved edits to it are merged on top. */
  const adopt = useCallback((all: Startup[], revMap: Record<string, number>, gone: string[] = []) => {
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
    setStartups((all) => {
      let next = [...all];
      for (const theirs of list) {
        const i = next.findIndex((x) => x.id === theirs.id);
        if (i >= 0 && dirty.current.has(theirs.id)) {
          const base = bases.current.get(theirs.id);
          next[i] = normalizeStartup(merge3(base ? JSON.parse(base) : theirs, next[i], theirs));
        } else if (i >= 0) next[i] = theirs;
        else if (!deleted.current.has(theirs.id)) next = [theirs, ...next];
      }
      const drop = new Set(gone.filter((id) => !dirty.current.has(id)));
      if (drop.size) next = next.filter((x) => !drop.has(x.id));
      latest.current = next;
      return next;
    });
    remember(list, revMap);
    for (const id of gone) {
      if (dirty.current.has(id)) continue;
      revs.current.delete(id);
      bases.current.delete(id);
    }
  }, []);

  // ---- push changes to Supabase (debounced, per dossier) ----
  const saveOne = useCallback(async (id: string) => {
    let s = latest.current.find((x) => x.id === id);
    for (let attempt = 0; s && attempt < 4; attempt++) {
      const rev = revs.current.get(id);
      // Known revision: save only if unchanged since. Unknown (a company created here): create it
      // only if nobody created the same one meanwhile (e.g. Claude adding the same company).
      const cond: Record<string, string> = !hasRevs.current ? {} : rev != null ? { "If-Match": `"${rev}"` } : { "If-None-Match": "*" };
      const res = await fetch(`/api/dossiers/${encodeURIComponent(id)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", ...cond },
        body: JSON.stringify(s),
        cache: "no-store",
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok) {
        if (typeof json.rev === "number") {
          revs.current.set(id, json.rev);
          bases.current.set(id, JSON.stringify(s));
        }
        return;
      }
      if (res.status !== 409 || !json.conflict) throw new Error(json.error ?? `HTTP ${res.status}`);
      // Someone saved this company meanwhile: merge their version with this browser's edits, retry.
      if (!json.data) {
        revs.current.delete(id);
        continue;
      }
      const theirs = normalizeStartup(json.data);
      const base = bases.current.get(id);
      const mine = latest.current.find((x) => x.id === id) ?? s;
      // Created on both sides at once: what each side filled in is kept (this browser wins ties).
      const from = base ? JSON.parse(base) : rev == null ? normalizeStartup(emptyStartup(id, mine.name)) : theirs;
      const merged = normalizeStartup(merge3(from, mine, theirs));
      revs.current.set(id, json.rev);
      bases.current.set(id, JSON.stringify(theirs));
      latest.current = latest.current.map((x) => (x.id === id ? merged : x));
      setStartups((all) => all.map((x) => (x.id === id ? merged : x)));
      if (JSON.stringify(merged) === JSON.stringify(theirs)) return; // nothing of ours left to save
      s = merged;
    }
    if (s) throw new Error("This company keeps changing elsewhere; your edit will be retried.");
  }, []);

  const flush = useCallback(async () => {
    timer.current = null;
    const ups = [...dirty.current];
    const dels = [...deleted.current];
    dirty.current.clear();
    deleted.current.clear();
    if (!ups.length && !dels.length) return;
    saves.current++;
    ups.forEach((id) => saving.current.add(id));
    setSync("saving");
    try {
      for (const id of ups) await saveOne(id);
      for (const id of dels) {
        await api(`/api/dossiers/${encodeURIComponent(id)}`, { method: "DELETE" });
        revs.current.delete(id);
        bases.current.delete(id);
      }
      setSync("idle");
      setSyncError(null);
    } catch (e) {
      // Put them back so the next change (or focus) retries.
      ups.forEach((id) => dirty.current.add(id));
      dels.forEach((id) => deleted.current.add(id));
      setSync("error");
      setSyncError((e as Error).message);
    } finally {
      ups.forEach((id) => saving.current.delete(id));
      saves.current++;
    }
  }, [saveOne]);

  const schedule = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(flush, 700);
  }, [flush]);

  const markDirty = useCallback(
    (id: string) => {
      if (!remote) return;
      deleted.current.delete(id);
      dirty.current.add(id);
      schedule();
    },
    [remote, schedule],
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
          const changed = Object.keys(server).filter((id) => revs.current.get(id) !== server[id] && !deleted.current.has(id));
          const gone = [...revs.current.keys()].filter((id) => !(id in server));
          const json = changed.length ? await api(`/api/dossiers?ids=${changed.slice(0, 200).join(",")}`) : { dossiers: [], revs: {} };
          adopt((json.dossiers as unknown[]).map(normalizeStartup), json.revs ?? {}, gone);
          return;
        }
        const before = saves.current;
        const json = await api("/api/dossiers");
        if (!json.configured) return;
        // Edited or saved during the request: this copy may be older; the next refresh picks it up.
        if (dirty.current.size || saving.current.size || saves.current !== before) return;
        setStartups((json.dossiers as unknown[]).map(normalizeStartup));
      } catch {
      } finally {
        refreshing.current = false;
      }
    };
    const onVisible = () => document.visibilityState === "visible" && refresh();
    const poll = setInterval(() => document.visibilityState === "visible" && refresh(), 15_000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(poll);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [remote, flush, adopt]);

  // Save pending changes before the page goes away.
  useEffect(() => {
    const onHide = () => {
      if (timer.current) {
        clearTimeout(timer.current);
        flush();
      }
    };
    window.addEventListener("pagehide", onHide);
    return () => window.removeEventListener("pagehide", onHide);
  }, [flush]);

  const save = useCallback(
    (s: Startup) => {
      setStartups((all) => {
        const prev = all.find((x) => x.id === s.id);
        const next = withStageHistory(prev, s);
        return prev ? all.map((x) => (x.id === s.id ? next : x)) : [next, ...all];
      });
      markDirty(s.id);
    },
    [markDirty],
  );
  const update = useCallback(
    (id: string, fn: (s: Startup) => Startup) => {
      setStartups((all) => all.map((x) => (x.id === id ? withStageHistory(x, fn(x)) : x)));
      markDirty(id);
    },
    [markDirty],
  );
  const remove = useCallback(
    (id: string) => {
      setStartups((all) => all.filter((x) => x.id !== id));
      if (remote) {
        dirty.current.delete(id);
        deleted.current.add(id);
        schedule();
      }
    },
    [remote, schedule],
  );
  const removeMany = useCallback(
    (ids: string[]) => {
      const drop = new Set(ids);
      setStartups((all) => all.filter((x) => !drop.has(x.id)));
      if (remote) {
        ids.forEach((id) => {
          dirty.current.delete(id);
          deleted.current.add(id);
        });
        schedule();
      }
    },
    [remote, schedule],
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
