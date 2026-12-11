// Three-way merge of two edited copies of the same dossier.
// `base` is the version both started from, `mine` has this browser's edits, `theirs` is what was
// saved meanwhile (a teammate, Claude…). Changes on different fields are both kept; when both
// changed the same field, this browser's value wins (the person is editing it right now).
// Lists:
// - items with an identity (`id`, e.g. notes; `key`, e.g. key metrics) are merged item by item, so two
//   people adding or editing different items both keep theirs;
// - lists of plain values (sectors, thesis lines) are merged as sets: what each side added or
//   removed is applied;
// - other lists of objects (products, team, DD items…) are merged position by position, plus what
//   each side appended at the end. A row edited on both sides is merged field by field only if it
//   keeps its name (or holder, criterion, item…) on both; if only this browser renamed it, this
//   browser's version of that row is kept. If the other side renamed it, or a side removed or
//   reordered rows, the positions may no longer line up and this browser's list is kept as a whole
//   (an edit is lost rather than moved onto another row, and no row is dropped or doubled).

type Json = unknown;
type Item = Record<string, Json>;

const isObj = (v: Json): v is Item => !!v && typeof v === "object" && !Array.isArray(v);
// Equal values, whatever the order of their keys (the database stores objects with its own key order).
const canon = (v: Json): Json =>
  Array.isArray(v) ? v.map(canon) : isObj(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v;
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
        if (keyed(mine, field) && keyed(theirs, field) && keyed(b, field)) return mergeBy(field, b, mine, theirs);
      if ([...b, ...mine, ...theirs].every(isPrimitive)) return mergeSet(b, mine, theirs);
      if (mine.length >= b.length && theirs.length >= b.length) {
        const merged = mergeByPosition(b, mine, theirs);
        if (merged) return merged;
      }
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

// Fields that name a row (Person/Product/Competitor/DocumentLink, CapRow, UseOfFunds, ScoreCriterion,
// DDItem, KpiPoint).
const ROW_NAMES = ["name", "holder", "label", "criterion", "item", "month"];
const keepsName = (b: Json, x: Json) =>
  isObj(b) && isObj(x) && ROW_NAMES.some((f) => typeof b[f] === "string" && b[f] !== "" && b[f] === x[f]);
const sameRow = (b: Json, m: Json, t: Json) =>
  isObj(b) && isObj(m) && isObj(t) &&
  ROW_NAMES.some((f) => typeof b[f] === "string" && b[f] !== "" && b[f] === m[f] && b[f] === t[f]);

/**
 * Rows without an identity, when neither side removed any: merge row by row, then append both sides'
 * new rows. Null when the rows may have moved: a row equal to another position's original, or a row
 * both sides changed whose name the other side changed (it may have shifted there from another
 * position, edited: taking the other side's rows below it could then drop or double a row).
 */
function mergeByPosition(base: Json[], mine: Json[], theirs: Json[]): Json[] | null {
  const moved = (list: Json[]) => list.some((x, i) => i < base.length && !same(x, base[i]) && base.some((b, j) => j !== i && same(x, b)));
  if (moved(mine) || moved(theirs)) return null;
  const out: Json[] = [];
  for (let i = 0; i < base.length; i++) {
    const [b, m, t] = [base[i], mine[i], theirs[i]];
    if (same(m, b)) out.push(t);
    else if (same(t, b) || same(m, t)) out.push(m);
    else if (sameRow(b, m, t)) out.push(mergeValue(b, m, t));
    else if (keepsName(b, t)) out.push(m); // only this browser renamed it (or moved rows): keep this browser's
    else return null;
  }
  const mineNew = mine.slice(base.length);
  const theirsNew = theirs.slice(base.length).filter((t) => !mineNew.some((m) => same(m, t)));
  return [...out, ...mineNew, ...theirsNew];
}

function mergeBy(field: string, base: Item[], mine: Item[], theirs: Item[]): Json {
  const idOf = (x: Item) => x[field] as string;
  const B = new Map(base.map((x) => [idOf(x), x]));
  const M = new Map(mine.map((x) => [idOf(x), x]));
  const T = new Map(theirs.map((x) => [idOf(x), x]));
  const out: Item[] = [];
  for (const m of mine) {
    const t = T.get(idOf(m));
    const b = B.get(idOf(m));
    if (t) out.push(mergeValue(b, m, t) as Item);
    else if (!b) out.push(m); // I added it
    else if (!same(m, b)) out.push(m); // they deleted it but I changed it: keep mine
    // else: they deleted it and I did not touch it → drop
  }
  // Items only they have: added by them (kept, in their position) or deleted by me (dropped,
  // unless they changed it after I deleted it).
  theirs.forEach((t, i) => {
    if (M.has(idOf(t))) return;
    const b = B.get(idOf(t));
    if (b && same(b, t)) return; // I deleted it
    // Insert near its position in their list: right after the previous item we kept.
    const prev = theirs.slice(0, i).reverse().find((x) => out.some((o) => idOf(o) === idOf(x)));
    const at = prev ? out.findIndex((o) => idOf(o) === idOf(prev)) + 1 : 0;
    out.splice(at, 0, t);
  });
  return out;
}
