// Identity of the rows of lists that have none of their own (team, products, competitors, DD items…),
// so that two people editing the same list at once are merged row by row (lib/merge.ts), like notes.
// Every row carries a hidden `rid`: a random one for a row added by hand or by Claude, and, for a row
// saved before rids existed, one derived from its content (every copy of that row derives the same).

type Json = unknown;
type Item = Record<string, Json>;

export const ROW_LISTS = ["team", "products", "competitors", "documents", "capTable", "useOfFunds", "scoring", "dd", "kpiHistory"] as const;

const isObj = (v: Json): v is Item => !!v && typeof v === "object" && !Array.isArray(v);

/** The value with object keys sorted (the database stores objects with its own key order). */
export const canon = (v: Json): Json =>
  Array.isArray(v) ? v.map(canon) : isObj(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v;

/** A short, stable fingerprint of a string (53-bit hash, base 36). */
export function fingerprint(str: string) {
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

export function newRid() {
  try {
    return `r${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
  } catch {
    return `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
  }
}

const ridOf = (x: Json) => (isObj(x) && typeof x.rid === "string" && x.rid ? x.rid : null);
const contentOf = (x: Json) => {
  if (!isObj(x)) return JSON.stringify(canon(x));
  const { rid: _rid, ...rest } = x;
  return JSON.stringify(canon(rest));
};

/**
 * The identity of each row: its rid, or one derived from its content (the k-th identical row gets
 * a suffix). A rid repeated within the list (e.g. a copied row) counts once; later copies get a
 * suffix, so no two rows ever share an identity.
 */
export function rowIds(rows: Json[]): string[] {
  const used = new Set<string>();
  const seen = new Map<string, number>();
  return rows.map((r) => {
    let id = ridOf(r);
    if (!id) {
      const c = `c${fingerprint(contentOf(r))}`;
      const n = seen.get(c) ?? 0;
      seen.set(c, n + 1);
      id = n ? `${c}.${n}` : c;
    }
    let out = id;
    for (let k = 1; used.has(out); k++) out = `${id}~${k}`;
    used.add(out);
    return out;
  });
}

/**
 * Gives every row of the dossier's lists a rid. Rows that have none get one derived from their content
 * (`content`: rows saved before rids existed, or a new company's default rows) or a random one
 * (`new`: rows just added to an existing company). A repeated rid is replaced in later copies.
 */
export function withRowIds<T>(s: T, kind: "content" | "new"): T {
  if (!isObj(s)) return s;
  let out: Item | null = null;
  for (const k of ROW_LISTS) {
    const rows = s[k];
    if (!Array.isArray(rows) || !rows.every(isObj)) continue;
    const ids = rowIds(rows);
    const used = new Set<string>();
    let changed = false;
    const next = rows.map((r, i) => {
      const own = ridOf(r);
      if (own && !used.has(own)) {
        used.add(own);
        return r;
      }
      let rid = kind === "new" ? newRid() : ids[i];
      while (used.has(rid)) rid = kind === "new" ? newRid() : `${rid}~`;
      used.add(rid);
      changed = true;
      return { ...(r as Item), rid };
    });
    if (changed) {
      out ??= { ...s };
      out[k] = next;
    }
  }
  return (out ?? s) as T;
}

/** The lists without their rids (for what Claude reads: ids it does not need). */
export function withoutRids<T>(rows: T[]): T[] {
  return rows.map((r) => {
    if (!isObj(r) || !("rid" in r)) return r;
    const { rid: _rid, ...rest } = r;
    return rest as T;
  });
}
