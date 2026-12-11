// Three-way merge of two edited copies of the same dossier.
// `base` is the version both started from, `mine` has this browser's edits, `theirs` is what was
// saved meanwhile (a teammate, Claude…). Changes on different fields are both kept; when both
// changed the same field, this browser's value wins (the person is editing it right now).
// Lists:
// - items with an identity (`id`, e.g. notes; `key`, e.g. key metrics) are merged item by item, so two
//   people adding or editing different items both keep theirs;
// - lists of plain values (sectors, thesis lines) are merged as sets: what each side added or
//   removed is applied;
// - other lists of objects (products, team, DD items…) have no identity: each side's rows are first
//   matched to the original rows — by name (or holder, criterion, item…), then unchanged rows, then a
//   row edited or renamed in place (same position, still alike) — and then merged item by item as
//   above. Rows added, removed or moved by either side are kept, removed or placed accordingly; a row
//   that cannot be matched is treated as added, so it is never lost (at worst it shows twice).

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
      if ([...b, ...mine, ...theirs].every(isObj)) return mergeRows(b, mine, theirs);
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
const nameOf = (x: Json): string | null => {
  if (!isObj(x)) return null;
  for (const f of ROW_NAMES) {
    const v = x[f];
    if (typeof v === "string" && v.trim()) return `${f}\u0000${v.trim().toLowerCase()}`;
  }
  return null;
};
const filled = (v: Json) => (typeof v === "string" && v.trim() !== "") || typeof v === "number" || typeof v === "boolean";
/** `x` still looks like row `b`: `b` was blank, or they share a filled-in value (e.g. a renamed person keeps their role). */
const alike = (b: Json, x: Json) =>
  isObj(b) && isObj(x) && (!Object.values(b).some(filled) || Object.keys(b).some((k) => filled(b[k]) && same(b[k], x[k])));

/** For each row of `side`, the index of the original row it is (possibly edited), or -1 if it was added. */
function align(base: Json[], side: Json[]): number[] {
  const at = side.map(() => -1);
  const used = new Set<number>();
  const count = (list: Json[], k: string) => list.filter((x) => nameOf(x) === k).length;
  // 1. Same name, unique on both sides.
  side.forEach((x, i) => {
    const k = nameOf(x);
    if (!k || count(side, k) !== 1 || count(base, k) !== 1) return;
    const j = base.findIndex((b) => nameOf(b) === k);
    at[i] = j;
    used.add(j);
  });
  // 2. Unchanged rows.
  side.forEach((x, i) => {
    if (at[i] >= 0) return;
    const j = base.findIndex((b, n) => !used.has(n) && same(b, x));
    if (j >= 0) {
      at[i] = j;
      used.add(j);
    }
  });
  // 3. Edited or renamed in place: the original row at the same position, if it is not elsewhere and
  //    the row still looks like it.
  side.forEach((x, i) => {
    if (at[i] >= 0 || i >= base.length || used.has(i)) return;
    const k = nameOf(base[i]);
    if (k && side.some((y) => nameOf(y) === k)) return;
    const kx = nameOf(x);
    if (kx && base.some((b, n) => n !== i && nameOf(b) === kx)) return;
    if (alike(base[i], x)) {
      at[i] = i;
      used.add(i);
    }
  });
  return at;
}

/** Rows without an identity: matched to the original rows (align), then merged item by item. */
function mergeRows(base: Json[], mine: Json[], theirs: Json[]): Json[] {
  const am = align(base, mine);
  const at = align(base, theirs);
  const idM = am.map((j, i) => (j >= 0 ? `b${j}` : `m${i}`));
  const idT = at.map((j, i) => (j >= 0 ? `b${j}` : `t${i}`));
  // A row both sides added (same name or same content) is one row.
  at.forEach((j, i) => {
    if (j >= 0) return;
    const k = nameOf(theirs[i]);
    const x = mine.findIndex((m, n) => am[n] < 0 && !idT.includes(idM[n]) && (same(m, theirs[i]) || (!!k && nameOf(m) === k)));
    if (x >= 0) idT[i] = idM[x];
  });
  const B = new Map(base.map((b, j) => [`b${j}`, b]));
  const M = new Map(mine.map((m, i) => [idM[i], m]));
  const T = new Map(theirs.map((t, i) => [idT[i], t]));
  const out: { id: string; v: Json }[] = [];
  mine.forEach((m, i) => {
    const id = idM[i];
    const b = B.get(id);
    if (T.has(id)) out.push({ id, v: mergeValue(b, m, T.get(id)) });
    else if (b === undefined) out.push({ id, v: m }); // I added it
    else if (!same(m, b)) out.push({ id, v: m }); // they removed it but I changed it: keep mine
    // else: they removed it and I did not touch it → drop
  });
  // Rows only they have: added by them (kept, near their position) or removed by me (dropped, unless
  // they changed it).
  theirs.forEach((t, i) => {
    const id = idT[i];
    if (M.has(id)) return;
    const b = B.get(id);
    if (b !== undefined && same(b, t)) return; // I removed it
    const prev = idT.slice(0, i).reverse().find((x) => out.some((o) => o.id === x));
    let pos = prev ? out.findIndex((o) => o.id === prev) + 1 : 0;
    while (prev && pos < out.length && out[pos].id.startsWith("m")) pos++; // after rows I added there
    out.splice(pos, 0, { id, v: t });
  });
  return out.map((o) => o.v);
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
