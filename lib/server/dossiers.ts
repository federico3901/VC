// Reading and changing dossiers on the server, for AI connections (the MCP endpoint).
// Every change: load → apply → record the stage history → normalize → validate → save with a
// revision check (retried if someone saved in between) → write the activity log.
import "server-only";
import { dossierProblems } from "@/lib/dossier-fields";
import { normalizeStartup, slugify } from "@/lib/model";
import { withStageHistory } from "@/lib/process";
import { withRowIds } from "@/lib/rowid";
import { getDossier, insertDossier, listDossiers, updateDossierIf } from "@/lib/supabase";
import type { Startup } from "@/lib/types";
import { logEvent, type AuditEntry } from "./audit";

export class DossierError extends Error {}

export interface Loaded {
  s: Startup;
  rev: number;
}

export async function loadAll(opts: { includeSamples?: boolean } = {}): Promise<Loaded[]> {
  const rows = await listDossiers(true);
  return rows
    .map((r) => ({ s: normalizeStartup(r.data), rev: r.rev ?? 0 }))
    .filter((x) => opts.includeSamples || !x.s.sample);
}

const norm = (x: string) => x.trim().toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");

/**
 * Finds a company by id or name: exact id, exact name, then (for reading only) a unique partial
 * match. Changes need an exact id or name, so a loose reference never edits the wrong company.
 */
export function resolveCompany(all: Loaded[], ref: string, opts: { exact?: boolean } = {}): Loaded {
  const r = norm(ref ?? "");
  if (!r) throw new DossierError("Give a company id or name.");
  const byId = all.find((x) => x.s.id === ref.trim());
  if (byId) return byId;
  const exact = all.filter((x) => norm(x.s.name) === r);
  if (exact.length === 1) return exact[0];
  // Id fragments only when the reference has enough letters or digits to mean something.
  const slug = r.replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
  const partial = all.filter((x) => norm(x.s.name).includes(r) || (slug.length >= 3 && x.s.id.includes(slug)));
  if (partial.length === 1 && !opts.exact) return partial[0];
  if (partial.length === 1 && opts.exact)
    throw new DossierError(`Did you mean ${partial[0].s.name} (id ${partial[0].s.id})? To change a company, use its id or exact name.`);
  const candidates = (exact.length ? exact : partial).slice(0, 10).map((x) => `${x.s.name} (id ${x.s.id})`);
  throw new DossierError(
    candidates.length
      ? `"${ref}" matches several companies: ${candidates.join(", ")}. Use the id.`
      : `No company matches "${ref}". Use list_companies to find it.`,
  );
}

export interface Change {
  path: string;
  before: unknown;
  after: unknown;
}

/** Field-level differences between two dossiers (lists are compared as a whole). */
export function diff(a: unknown, b: unknown, path = ""): Change[] {
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  const isObj = (v: unknown) => !!v && typeof v === "object" && !Array.isArray(v);
  if (isObj(a) && isObj(b)) {
    const keys = new Set([...Object.keys(a as object), ...Object.keys(b as object)]);
    return [...keys].flatMap((k) =>
      diff((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], path ? `${path}.${k}` : k),
    );
  }
  return [{ path, before: a ?? null, after: b ?? null }];
}

const short = (v: unknown) => {
  // Row ids (lib/rowid.ts) are internal: not shown in Activity.
  const t = typeof v === "string" ? v : JSON.stringify(v, (k, x) => (k === "rid" ? undefined : x));
  return t.length > 300 ? `${t.slice(0, 300)}…` : t;
};

export interface Actor {
  audit: Pick<AuditEntry, "actor_type" | "actor_id" | "actor_name" | "via">;
}

/**
 * Applies `fn` to the latest saved version of a dossier and saves it, retrying when someone else
 * saved in between (the browser, a teammate, another AI call), so no one's change is lost.
 */
export async function mutateDossier(
  id: string,
  fn: (s: Startup) => Startup,
  ctx: Actor & { action: string; summary: string },
): Promise<{ dossier: Startup; rev: number; changes: Change[] }> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const row = await getDossier(id);
    if (!row) throw new DossierError(`Company "${id}" not found.`);
    const prev = normalizeStartup(row.data);
    if (prev.sample) throw new DossierError(`${prev.name} is a sample company and cannot be changed.`);
    // Rows the change added get a random identity (lib/rowid.ts).
    const next = normalizeStartup(withRowIds(withStageHistory(prev, fn(structuredClone(prev))), "new"));
    next.id = prev.id;
    // Only refuse problems this change introduces: an odd value saved earlier (e.g. an old status)
    // must not block every AI change to the company.
    const existing = new Set(dossierProblems(prev));
    const problems = dossierProblems(next).filter((p) => !existing.has(p));
    if (problems.length) throw new DossierError(`Not saved: ${problems.join("; ")}.`);
    const changes = diff(prev, next).filter((c) => !c.path.startsWith("provenance."));
    if (!changes.length) return { dossier: prev, rev: row.rev ?? 0, changes: [] };
    const rev = await updateDossierIf(id, next, row.rev ?? 0);
    if (rev == null) continue; // saved by someone else meanwhile: start again from their version
    await logEvent({
      ...ctx.audit,
      action: ctx.action,
      dossier_id: id,
      summary: `${prev.name}: ${ctx.summary}`,
      changes: changes.slice(0, 50).map((c) => ({ path: c.path, before: short(c.before), after: short(c.after) })),
    });
    return { dossier: next, rev, changes };
  }
  throw new DossierError("The company is being edited right now; try again in a moment.");
}

/** Creates a dossier with a free id derived from its name. Never overwrites an existing one. */
export async function createDossier(
  name: string,
  build: (id: string) => Startup,
  ctx: Actor & { action: string },
): Promise<{ dossier: Startup; rev: number }> {
  const base = slugify(name);
  for (let i = 1; i <= 20; i++) {
    const id = i === 1 ? base : `${base}-${i}`;
    const s = normalizeStartup(withStageHistory(undefined, build(id)));
    const problems = dossierProblems(s);
    if (problems.length) throw new DossierError(`Not created: ${problems.join("; ")}.`);
    const rev = await insertDossier(id, s);
    if (rev == null) continue;
    await logEvent({ ...ctx.audit, action: ctx.action, dossier_id: id, summary: `Created ${s.name}` });
    return { dossier: s, rev };
  }
  throw new DossierError("Could not find a free id for this company.");
}
