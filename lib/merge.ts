// Three-way merge of two edited copies of the same dossier.
// `base` is the version both started from, `mine` has this browser's edits, `theirs` is what was
// saved meanwhile (a teammate, Claude…). Changes on different fields are both kept; when both
// changed the same field, this browser's value wins (the person is editing it right now).
// Lists of objects with an `id` (e.g. notes) are merged item by item, so two people adding a note
// at the same time both keep theirs. Other lists are treated as one value.

type Json = unknown;

const same = (a: Json, b: Json) => JSON.stringify(a) === JSON.stringify(b);
const isObj = (v: Json): v is Record<string, Json> => !!v && typeof v === "object" && !Array.isArray(v);
const hasIds = (v: Json): v is { id: string }[] =>
  Array.isArray(v) && v.every((x) => isObj(x) && typeof x.id === "string");

export function merge3<T>(base: T, mine: T, theirs: T): T {
  return mergeValue(base, mine, theirs) as T;
}

function mergeValue(base: Json, mine: Json, theirs: Json): Json {
  if (same(mine, theirs)) return mine;
  if (same(mine, base)) return theirs; // only they changed it
  if (same(theirs, base)) return mine; // only I changed it
  if (isObj(mine) && isObj(theirs)) {
    const b = isObj(base) ? base : {};
    const out: Record<string, Json> = {};
    for (const k of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
      const v = mergeValue(b[k], mine[k], theirs[k]);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  if (hasIds(mine) && hasIds(theirs) && (base === undefined || hasIds(base))) return mergeById((base as { id: string }[]) ?? [], mine, theirs);
  return mine; // both changed the same value: keep this browser's
}

function mergeById(base: { id: string }[], mine: { id: string }[], theirs: { id: string }[]): Json {
  const B = new Map(base.map((x) => [x.id, x]));
  const M = new Map(mine.map((x) => [x.id, x]));
  const T = new Map(theirs.map((x) => [x.id, x]));
  const out: Json[] = [];
  for (const m of mine) {
    const t = T.get(m.id);
    const b = B.get(m.id);
    if (t) out.push(mergeValue(b, m, t));
    else if (!b) out.push(m); // I added it
    else if (!same(m, b)) out.push(m); // they deleted it but I changed it: keep mine
    // else: they deleted it and I did not touch it → drop
  }
  // Items only they have: added by them (kept, in their position) or deleted by me (dropped,
  // unless they changed it after I deleted it).
  theirs.forEach((t, i) => {
    if (M.has(t.id)) return;
    const b = B.get(t.id);
    if (b && same(b, t)) return; // I deleted it
    // Insert near its position in their list: right after the previous item we kept.
    const prev = theirs.slice(0, i).reverse().find((x) => out.some((o) => (o as { id: string }).id === x.id));
    const at = prev ? out.findIndex((o) => (o as { id: string }).id === prev.id) + 1 : 0;
    out.splice(at, 0, t);
  });
  return out;
}
