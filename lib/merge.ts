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

import { canon, rowIds } from "./rowid";

type Json = unknown;
type Item = Record<string, Json>;

const isObj = (v: Json): v is Item => !!v && typeof v === "object" && !Array.isArray(v);
// Equal values, whatever the order of their keys (the database stores objects with its own key order).
export const same = (a: Json, b: Json) => a === b || JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const isPrimitive = (v: Json) => v === null || ["string", "number", "boolean"].includes(typeof v);
const keyed = (v: Json, field: string): v is Item[] => Array.isArray(v) && v.every((x) => isObj(x) && typeof x[field] === "string");

export function merge3<T>(base: T, mine: T, theirs: T): T {
  return mergeValue(base, mine, theirs) as T;
}

function mergeValue(base: Json, mine: Json, theirs: Json): Json {
  if (same(mine, theirs)) return mine;
  if (same(mine, base)) return theirs; // only they changed it
  if (same(theirs, base)) return mine; // only I changed it
  if (isObj(mine) && isObj(theirs)) {
    const b = isObj(base) ? base : {};
    const out: Item = {};
    for (const k of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
      const v = mergeValue(b[k], mine[k], theirs[k]);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  if (Array.isArray(mine) && Array.isArray(theirs)) {
    const b = Array.isArray(base) ? base : base === undefined || base === null ? [] : null;
    if (b) {
      for (const field of ["id", "key"])
        if (keyed(mine, field) && keyed(theirs, field) && keyed(b, field)) {
          const ids = (list: Item[]) => unique(list.map((x) => x[field] as string));
          return mergeItems(entries(b, ids(b)), entries(mine, ids(mine)), entries(theirs, ids(theirs)));
        }
      if ([...b, ...mine, ...theirs].every(isPrimitive)) return mergeSet(b, mine, theirs);
      if ([...b, ...mine, ...theirs].every(isObj)) return mergeItems(entries(b, rowIds(b)), entries(mine, rowIds(mine)), entries(theirs, rowIds(theirs)));
    }
  }
  return mine; // both changed the same value: keep this browser's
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

const blank = (v: Json) =>
  v === undefined || v === null || v === "" || v === 0 || v === false || (Array.isArray(v) && !v.length) || (isObj(v) && !Object.keys(v).length);
/** For an item both sides added: a base in which empty values count as "not filled in yet". */
function blankBase(m: Json, t: Json): Json {
  if (isObj(m) && isObj(t)) {
    const out: Item = {};
    for (const k of new Set([...Object.keys(m), ...Object.keys(t)])) {
      const b = blankBase(m[k], t[k]);
      if (b !== undefined) out[k] = b;
    }
    return out;
  }
  if (blank(m)) return m;
  if (blank(t)) return t;
  return undefined;
}

const withoutRid = (v: Json): Json => {
  if (!isObj(v) || !("rid" in v)) return v;
  const { rid: _rid, ...rest } = v;
  return rest;
};

/** Items with an identity: merged one by one (see the header). */
function mergeItems(base: Entry[], mine: Entry[], theirs: Entry[]): Json[] {
  const B = new Map(base);
  const M = new Map(mine);
  const T = new Map(theirs);
  const kept = new Map<string, Json>();
  for (const [id, m] of mine) {
    const b = B.get(id);
    if (T.has(id)) kept.set(id, mergeValue(B.has(id) ? b : blankBase(m, T.get(id)), m, T.get(id)));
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
