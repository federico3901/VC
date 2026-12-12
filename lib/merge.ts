// Three-way merge of two edited copies of the same dossier.
// `base` is the version both started from, `mine` has this browser's edits, `theirs` is what was
// saved meanwhile (a teammate, Claude…). Changes on different fields are both kept; when both
// changed the same field, this browser's value wins (the person is editing it right now).
// Lists:
// - lists of plain values (sectors, thesis lines) are merged as sets: what each side added or
//   removed is applied;
// - lists of objects are merged item by item, matched by identity: `id` (notes), `key` (key metrics),
//   `rid` (rows of team, products, DD items… see lib/rowid.ts), or, for rows without one, their
//   content. What each side added is kept, what one side removed is removed unless the other side
//   changed it, an item both changed is merged field by field, and a reorder made on one side only is
//   kept. An item both sides added is merged so that a value filled in on one side beats an empty one.
//   A row saved before rids existed and edited by an older version of the app (which leaves it without
//   a rid) is still recognized by its name.

import { canon, rowIds } from "./rowid";

type Json = unknown;
type Item = Record<string, Json>;

const isObj = (v: Json): v is Item => !!v && typeof v === "object" && !Array.isArray(v);
// Equal values, whatever the order of their keys (the database stores objects with its own key order).
export const same = (a: Json, b: Json) => a === b || JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const isPrimitive = (v: Json) => v === null || ["string", "number", "boolean"].includes(typeof v);
const keyed = (v: Json, field: string): v is Item[] => Array.isArray(v) && v.every((x) => isObj(x) && typeof x[field] === "string");

/**
 * Where both sides changed the same value: true when theirs is to win there instead of mine. `path`
 * names the value: the keys of the objects and the identities of the list items (see identities)
 * leading to it, as changedPaths gives them.
 */
export type TheirsWins = (path: string[]) => boolean;

export function merge3<T>(base: T, mine: T, theirs: T, theirsWins?: TheirsWins): T {
  return mergeValue(base, mine, theirs, [], theirsWins) as T;
}

function mergeValue(base: Json, mine: Json, theirs: Json, path: string[] = [], pick?: TheirsWins): Json {
  if (same(mine, theirs)) return mine;
  if (same(mine, base)) return theirs; // only they changed it
  if (same(theirs, base)) return mine; // only I changed it
  if (isObj(mine) && isObj(theirs)) {
    const b = isObj(base) ? base : {};
    const out: Item = {};
    for (const k of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
      const v = mergeValue(b[k], mine[k], theirs[k], pick ? [...path, k] : path, pick);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  if (Array.isArray(mine) && Array.isArray(theirs)) {
    const b = Array.isArray(base) ? base : base === undefined || base === null ? [] : null;
    if (b) {
      const ids = identities([b, mine, theirs]);
      if (ids) {
        const eb = entries(b, ids[0]);
        const rows = ids.kind === "row";
        // Rows: one an older version left without a rid, edited, is matched to its original by name.
        const side = (list: Json[], i: number) => (rows ? byName(eb, entries(list, ids[i])) : entries(list, ids[i]));
        // Key metrics (by key): a 0 there was set on purpose (templates and new rows are empty).
        const byKey = ids.kind === "field" && ![b, mine, theirs].every((l) => keyed(l, "id"));
        return mergeItems(eb, side(mine, 1), side(theirs, 2), !byKey, path, pick);
      }
      if ([...b, ...mine, ...theirs].every(isPrimitive)) return mergeSet(b, mine, theirs);
    }
  }
  return pick?.(path) ? theirs : mine; // both changed the same value: keep this browser's
}

/**
 * Where `b` differs from `a`, at the places merge3 tells apart (see TheirsWins): a key of an object,
 * an item of a list with identities (added, removed or changed in it; a list only reordered: its
 * ORDER, which names none of its items), else the whole value.
 */
export function changedPaths(a: Json, b: Json, path: string[] = [], out: string[][] = []): string[][] {
  if (same(a, b)) return out;
  if (isObj(a) && isObj(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) changedPaths(a[k], b[k], [...path, k], out);
    return out;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const ids = identities([a, b]);
    if (ids) {
      const A = new Map(entries(a, ids[0]));
      const B = new Map(entries(b, ids[1]));
      const n = out.length;
      for (const id of new Set([...A.keys(), ...B.keys()]))
        if (!A.has(id) || !B.has(id)) out.push([...path, id]);
        else changedPaths(A.get(id), B.get(id), [...path, id], out);
      if (out.length === n) out.push([...path, ORDER]);
      return out;
    }
  }
  out.push(path);
  return out;
}
export const ORDER = "\u0000order";

/**
 * The identity of each item of these lists, if they are lists of items: by `id` or `key` when every
 * item of every list has one, else (lists of objects) by row identity (lib/rowid.ts).
 */
function identities(lists: Json[][]): (string[][] & { kind: "field" | "row" }) | null {
  for (const field of ["id", "key"])
    if (lists.every((l) => keyed(l, field))) return Object.assign(lists.map((l) => unique(l.map((x) => (x as Item)[field] as string))), { kind: "field" as const });
  if (lists.every((l) => l.every(isObj))) return Object.assign(lists.map((l) => rowIds(l)), { kind: "row" as const });
  return null;
}

// Fields that name a row (person, product, competitor, document; cap-table holder; use-of-funds label;
// scoring criterion; DD item; KPI month).
const ROW_NAMES = ["name", "holder", "label", "criterion", "item", "month"];
const nameOf = (x: Json): string | null => {
  if (!isObj(x)) return null;
  for (const f of ROW_NAMES) {
    const v = x[f];
    if (typeof v === "string" && v.trim()) return `${f}\u0000${v.trim().toLowerCase()}`;
  }
  return null;
};
/**
 * Rows of `side` with an identity derived from content ("c…", i.e. saved without a rid) that is not in
 * `base`, while a row of `base` with the same name and also such an identity is missing from `side`: an older version of the app
 * edited that row (changing its content, so its derived identity). Matched to it when the name is
 * unique among such rows on both sides; it then takes the original row's rid.
 */
function byName(base: Entry[], side: Entry[]): Entry[] {
  const inBase = new Set(base.map(([id]) => id));
  const inSide = new Set(side.map(([id]) => id));
  // A row with a random rid keeps it in every version (rows are edited in place): missing means deleted.
  const lostB = base.filter(([id]) => !inSide.has(id) && id.startsWith("c"));
  const newS = side.filter(([id]) => !inBase.has(id) && id.startsWith("c"));
  if (!lostB.length || !newS.length) return side;
  const count = (list: Entry[], k: string) => list.filter(([, v]) => nameOf(v) === k).length;
  return side.map(([id, v]) => {
    const k = inBase.has(id) || !id.startsWith("c") ? null : nameOf(v);
    if (!k || count(newS, k) !== 1 || count(lostB, k) !== 1) return [id, v];
    const [bid, bv] = lostB.find(([, x]) => nameOf(x) === k)!;
    const rest = withoutRid(v) as Item;
    return [bid, isObj(bv) && typeof bv.rid === "string" ? { ...rest, rid: bv.rid } : rest];
  });
}

/**
 * For a merge with saves of ours that may or may not have gone through (no answer was seen): `base`
 * with, wherever the server copy `theirs` holds a value one of those saves carried (`sent`), that
 * value, and the rows those saves added. Merged with the server winning where both sides changed,
 * such values then count as ours: what was typed (or removed) after them is kept, while what only
 * the server has, perhaps a teammate's change made after our save, still wins.
 */
export function ownBase(base: Json, theirs: Json, sent: Json[]): Json {
  if (!sent.length) return base;
  if (sent.some((x) => same(x, theirs))) return theirs;
  if (isObj(theirs)) {
    const b = isObj(base) ? base : {};
    const out: Item = { ...b };
    for (const k of Object.keys(theirs)) {
      const v = ownBase(b[k], theirs[k], sent.flatMap((x) => (isObj(x) && x[k] !== undefined ? [x[k]] : [])));
      if (v === undefined) delete out[k];
      else out[k] = v;
    }
    return isObj(base) || Object.keys(out).length ? out : base;
  }
  const b = Array.isArray(base) ? base : base === undefined || base === null ? [] : null;
  const lists = sent.filter((x): x is Json[] => Array.isArray(x));
  if (!b || !Array.isArray(theirs) || !lists.length) return base;
  const has = (l: Json[], v: Json) => l.some((x) => same(x, v));
  const ids = identities([b, theirs, ...lists]);
  if (!ids) {
    // Plain values (sectors, thesis lines): one the server has that a save carried was added by us;
    // one the server lacks that a save had removed was removed by us.
    if (![...b, ...theirs, ...lists.flat()].every(isPrimitive)) return base;
    const out = b.filter((v) => has(theirs, v) || !lists.some((l) => !has(l, v)));
    for (const v of theirs) if (!has(out, v) && lists.some((l) => has(l, v))) out.push(v);
    return out;
  }
  const sentById = new Map<string, Json[]>();
  lists.forEach((l, n) => l.forEach((x, i) => sentById.set(ids[n + 2][i], [...(sentById.get(ids[n + 2][i]) ?? []), x])));
  const T = new Map(entries(theirs, ids[1]));
  // Items the server lacks and one of our saves had removed: removed by us.
  const removedByUs = (id: string) => lists.some((_, n) => !ids[n + 2].includes(id));
  const out: Entry[] = entries(b, ids[0])
    .filter(([id]) => T.has(id) || !removedByUs(id))
    .map(([id, x]) => [id, T.has(id) ? ownBase(x, T.get(id), sentById.get(id) ?? []) : x]);
  // Items our saves added (in the server copy, so one went through), placed as there. A library key
  // metric may also have been added by the server on its own (a sector template filled in when a
  // teammate set another metric): its empty values there are then not filled in yet. (Custom metrics
  // are not in templates; a template's values are empty, never 0, so a 0 there was set on purpose.)
  const byKey = ids.kind === "field" && ![b, theirs, ...lists].every((l) => keyed(l, "id"));
  theirs.forEach((t, i) => {
    const id = ids[1][i];
    if (out.some(([x]) => x === id) || !sentById.has(id)) return;
    const sl = sentById.get(id)!;
    const shared = byKey && !id.startsWith("custom:");
    const v = ownBase(shared ? blankBase(sl[sl.length - 1], t, false) : undefined, t, sl);
    if (v === undefined) return; // nothing of it is known to be ours (or not filled in)
    const prev = ids[1].slice(0, i).reverse().find((x) => out.some(([y]) => y === x));
    out.splice(prev ? out.findIndex(([y]) => y === prev) + 1 : 0, 0, [id, v]);
  });
  // The server's order, if one of our saves carried it: ours.
  const inOut = new Set(out.map(([id]) => id));
  const shared = (l: string[]) => l.filter((id) => inOut.has(id) && T.has(id));
  const order = shared(ids[1]);
  if (!same(order, shared(out.map(([id]) => id))) && lists.some((_, n) => same(shared(ids[n + 2]), order))) {
    const slots = out.map(([id], i) => (T.has(id) ? i : -1)).filter((i) => i >= 0);
    const byId = new Map(out);
    order.forEach((id, k) => (out[slots[k]] = [id, byId.get(id)]));
  }
  return out.map(([, x]) => x);
}

/** Lists of plain values: keep my order, drop what they removed, add what they added. */
function mergeSet(base: Json[], mine: Json[], theirs: Json[]): Json[] {
  const has = (list: Json[], v: Json) => list.some((x) => same(x, v));
  const out = mine.filter((v) => !(has(base, v) && !has(theirs, v)));
  for (const v of theirs) if (!has(base, v) && !has(out, v)) out.push(v);
  return out;
}

type Entry = [string, Json];
const entries = (list: Json[], ids: string[]): Entry[] => list.map((v, i) => [ids[i], v]);
/** Ids made unique within a list (a repeated id gets a suffix, so no item is ever merged away). */
function unique(ids: string[]): string[] {
  const used = new Set<string>();
  return ids.map((id) => {
    let out = id;
    for (let k = 1; used.has(out); k++) out = `${id}~${k}`;
    used.add(out);
    return out;
  });
}

// Not filled in: nothing at all, then a 0 or false (often a default, but a typed 0 beats an empty value).
const empty = (v: Json) => v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length) || (isObj(v) && !Object.keys(v).length);
const unset = (v: Json) => v === 0 || v === false;
/**
 * For an item both sides added: a base in which empty values count as "not filled in yet" (and, with
 * `zeros`, then a 0 or false).
 */
function blankBase(m: Json, t: Json, zeros = true): Json {
  if (isObj(m) && isObj(t)) {
    const out: Item = {};
    for (const k of new Set([...Object.keys(m), ...Object.keys(t)])) {
      const b = blankBase(m[k], t[k], zeros);
      if (b !== undefined) out[k] = b;
    }
    return out;
  }
  if (empty(m)) return m;
  if (empty(t)) return t;
  if (zeros && unset(m)) return m;
  if (zeros && unset(t)) return t;
  return undefined;
}

const withoutRid = (v: Json): Json => {
  if (!isObj(v) || !("rid" in v)) return v;
  const { rid: _rid, ...rest } = v;
  return rest;
};

/** Items with an identity: merged one by one (see the header). */
function mergeItems(base: Entry[], mine: Entry[], theirs: Entry[], zeros: boolean, path: string[] = [], pick?: TheirsWins): Json[] {
  const B = new Map(base);
  const M = new Map(mine);
  const T = new Map(theirs);
  const kept = new Map<string, Json>();
  for (const [id, m] of mine) {
    const b = B.get(id);
    if (T.has(id)) kept.set(id, mergeValue(B.has(id) ? b : blankBase(m, T.get(id), zeros), m, T.get(id), pick ? [...path, id] : path, pick));
    else if (!B.has(id) || !same(m, b)) kept.set(id, m); // I added it, or changed it after they removed it
    // else: they removed it and I did not touch it → dropped
  }
  // A row both sides added with the same content (e.g. the same Drive folder from a Notion sync in two
  // tabs) is kept once.
  const addedByMe = mine.filter(([id]) => !B.has(id) && !T.has(id)).map(([, m]) => withoutRid(m));
  for (const [id, t] of theirs) {
    if (M.has(id)) continue;
    if (B.has(id) ? same(t, B.get(id)) : addedByMe.some((m) => same(m, withoutRid(t)))) continue; // I removed it, or added it too
    kept.set(id, t); // they added it, or changed it after I removed it
  }
  // Order: mine, unless only they reordered the items both sides still have.
  const common = (list: Entry[]) => list.map(([id]) => id).filter((id) => B.has(id) && M.has(id) && T.has(id));
  const theirsFirst = same(common(mine), common(base)) && !same(common(theirs), common(base));
  const [first, second] = theirsFirst ? [theirs, mine] : [mine, theirs];
  const secondIds = new Set(second.map(([id]) => id));
  const order = first.map(([id]) => id).filter((id) => kept.has(id));
  second.forEach(([id], i) => {
    if (!kept.has(id) || order.includes(id)) return;
    // Right after the previous item of its own list, and after what the other side added there.
    const prev = second.slice(0, i).reverse().find(([x]) => order.includes(x));
    let pos = prev ? order.indexOf(prev[0]) + 1 : 0;
    while (prev && pos < order.length && !B.has(order[pos]) && !secondIds.has(order[pos])) pos++;
    order.splice(pos, 0, id);
  });
  return order.map((id) => kept.get(id));
}
