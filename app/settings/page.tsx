"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState, type ReactNode } from "react";
import { safeNext, send, useMe, type Me, type PublicUser } from "@/lib/me";

type Tab = "profile" | "team" | "connections" | "activity";
const TABS: { id: Tab; label: string; hint: string }[] = [
  { id: "profile", label: "Profile", hint: "Name, username, password" },
  { id: "team", label: "Team", hint: "Accounts and roles" },
  { id: "connections", label: "Connections", hint: "Notion, Claude and other AI, database" },
  { id: "activity", label: "Activity", hint: "Changes made through AI and settings" },
];

interface Status {
  supabase: { configured: boolean; url?: string; ref?: string | null; dashboardUrl?: string | null; sqlEditorUrl?: string | null; tableUrl?: string | null };
  schema: { configured: boolean; dossiers: boolean; rev: boolean; v2: boolean; missing: string[]; version?: number | null; upToDate?: boolean | null; error?: string };
  sql: string;
  app: { origin: string; mcpUrl: string };
}

const when = (iso?: string | null) =>
  iso ? new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";

export default function SettingsPage() {
  return (
    <Suspense fallback={<main className="page" />}>
      <Settings />
    </Suspense>
  );
}

function Settings() {
  const params = useSearchParams();
  const router = useRouter();
  const tab = (TABS.some((t) => t.id === params.get("tab")) ? params.get("tab") : "profile") as Tab;
  const { me, error, reload } = useMe();
  const [status, setStatus] = useState<Status | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);

  const loadStatus = useCallback(async (recheck = false) => {
    try {
      setStatus(await send<Status>(`/api/settings/status${recheck ? "?recheck=1" : ""}`, "GET"));
      setStatusError(null);
    } catch (e) {
      setStatusError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    loadStatus();
  }, [loadStatus]);

  if (!me)
    return (
      <main className="page settings">
        {error ? (
          <div className="callout warn settings-banner" role="alert">
            Settings cannot be loaded: {error}{" "}
            <button className="btn small" style={{ marginLeft: 6 }} onClick={() => { reload(); loadStatus(); }}>Try again</button>
          </div>
        ) : (
          <p className="muted">Loading…</p>
        )}
      </main>
    );
  // Switching tabs keeps the other parameters (a pending first sign-in and where to go after it).
  const go = (t: Tab) => {
    const q = new URLSearchParams(params.toString());
    q.set("tab", t);
    router.replace(`/settings?${q.toString()}`, { scroll: false });
  };

  return (
    <main className="page settings">
      <div className="page-head">
        <div>
          <div className="eyebrow">Your account and the app&apos;s connections</div>
          <h1 className="display">Settings</h1>
        </div>
      </div>
      <SetupBanner me={me} status={status} onTeam={() => go("team")} />
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="Settings sections">
          {TABS.map((t) => (
            <button key={t.id} className={t.id === tab ? "on" : ""} aria-current={t.id === tab ? "page" : undefined} onClick={() => go(t.id)}>
              <span>{t.label}</span>
              <small className="muted">{t.hint}</small>
            </button>
          ))}
        </nav>
        <section className="settings-body">
          {tab === "profile" && <ProfileTab me={me} reload={reload} first={params.get("first") === "1"} next={params.get("next")} />}
          {tab === "team" && <TeamTab me={me} status={status} statusError={statusError} reload={reload} recheck={() => loadStatus(true)} />}
          {tab === "connections" && <ConnectionsTab me={me} status={status} recheck={() => loadStatus(true)} />}
          {tab === "activity" && <ActivityTab me={me} />}
        </section>
      </div>
    </main>
  );
}

// ---------------------------------------------------------------- shared bits

function Card({ title, sub, children, right }: { title: string; sub?: ReactNode; children: ReactNode; right?: ReactNode }) {
  return (
    <div className="panel settings-card">
      <div className="panel-head" style={{ alignItems: "flex-start" }}>
        <div>
          <h2 className="panel-title">{title}</h2>
          {sub && <p className="muted settings-sub">{sub}</p>}
        </div>
        {right}
      </div>
      {children}
    </div>
  );
}

function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: ReactNode }) {
  return (
    <label className="settings-field">
      <span className="settings-label">{label}</span>
      {children}
      {hint && <small className="muted">{hint}</small>}
    </label>
  );
}

function Msg({ m }: { m: { ok: boolean; text: string } | null }) {
  if (!m) return null;
  return (
    <div className={`settings-msg ${m.ok ? "ok" : "err"}`} role={m.ok ? "status" : "alert"}>
      {m.text}
    </div>
  );
}

function Copy({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btn small"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        } catch {}
      }}
    >
      {done ? "Copied" : label}
    </button>
  );
}

function useAction() {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const run = async (fn: () => Promise<string | void>) => {
    setBusy(true);
    setMsg(null);
    try {
      const text = await fn();
      if (text) setMsg({ ok: true, text });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  return { busy, msg, setMsg, run };
}

// ---------------------------------------------------------------- setup banner

function SetupBanner({ me, status, onTeam }: { me: Me; status: Status | null; onTeam: () => void }) {
  if (me.kind === "user" || !status) return null;
  if (!status.supabase.configured)
    return (
      <div className="callout warn settings-banner">
        Personal accounts and AI connections need the shared database (Supabase). It is not configured, so data stays in each browser.
      </div>
    );
  return (
    <div className="callout settings-banner">
      <strong>Everyone signs in with the team password today.</strong> Set up personal accounts so each person has their own
      username and password, and so Claude can act on someone&apos;s behalf.{" "}
      <button className="btn small primary" onClick={onTeam} style={{ marginLeft: 6 }}>
        Set up accounts
      </button>
    </div>
  );
}

// ---------------------------------------------------------------- profile

function ProfileTab({ me, reload, first, next }: { me: Me; reload: () => Promise<void>; first: boolean; next: string | null }) {
  const u = me.user;
  const [form, setForm] = useState({ displayName: u?.display_name ?? "", username: u?.username ?? "", email: u?.email ?? "" });
  const [pw, setPw] = useState({ current: "", next: "", confirm: "" });
  const save = useAction();
  const pass = useAction();
  const devices = useAction();

  if (!u)
    return (
      <Card title="Profile" sub="You are signed in with the shared team password, so there is no personal profile yet.">
        <p className="muted">Personal accounts give everyone their own username and password. Set them up in the Team tab.</p>
        <Link className="btn" href="/settings?tab=team">Go to Team</Link>
      </Card>
    );

  const mismatch = pw.next && pw.confirm && pw.next !== pw.confirm;
  return (
    <div className="stack-v" style={{ gap: 16 }}>
      {(first || u.must_change_password) && (
        <div className="callout warn">You signed in with a temporary password. Choose your own password below to continue.</div>
      )}
      <Card title="Profile" sub="How you appear in the app, on notes and in the activity log.">
        <form
          className="settings-form"
          onSubmit={(e) => {
            e.preventDefault();
            save.run(async () => {
              await send("/api/me", "PATCH", form);
              await reload();
              return "Profile saved.";
            });
          }}
        >
          <Field label="Name">
            <input className="input" value={form.displayName} maxLength={80} onChange={(e) => setForm({ ...form, displayName: e.target.value })} />
          </Field>
          <Field label="Username" hint="Used to sign in. Lowercase letters, digits, dots, dashes.">
            <input className="input" value={form.username} autoCapitalize="none" spellCheck={false} onChange={(e) => setForm({ ...form, username: e.target.value.toLowerCase() })} />
          </Field>
          <Field label="Email (optional)">
            <input className="input" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
          </Field>
          <div className="row" style={{ gap: 10 }}>
            <button className="btn primary" disabled={save.busy}>{save.busy ? "Saving…" : "Save profile"}</button>
            <span className="muted">{u.role === "admin" ? "Admin" : "Member"} · since {when(u.created_at)}</span>
          </div>
          <Msg m={save.msg} />
        </form>
      </Card>

      <Card title="Password" sub="At least 10 characters. Changing it signs you out on your other devices; AI apps stay connected.">
        <form
          className="settings-form"
          onSubmit={(e) => {
            e.preventDefault();
            pass.run(async () => {
              const wasTemporary = u.must_change_password;
              await send("/api/me/password", "POST", { current: pw.current, next: pw.next });
              setPw({ current: "", next: "", confirm: "" });
              // After a temporary password, reload the app fully (the data could not load before)
              // and continue where the person was going.
              if (wasTemporary || (first && next)) {
                window.location.href = safeNext(next ?? "/");
                return;
              }
              await reload();
              return "Password changed.";
            });
          }}
        >
          <Field label="Current password">
            <input className="input" type="password" autoComplete="current-password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} />
          </Field>
          <Field label="New password">
            <input className="input" type="password" autoComplete="new-password" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} />
          </Field>
          <Field label="Repeat new password" hint={mismatch ? "The two passwords differ." : undefined}>
            <input className="input" type="password" autoComplete="new-password" value={pw.confirm} onChange={(e) => setPw({ ...pw, confirm: e.target.value })} />
          </Field>
          <div>
            <button className="btn primary" disabled={pass.busy || !pw.current || pw.next.length < 10 || pw.next !== pw.confirm}>
              {pass.busy ? "Saving…" : "Change password"}
            </button>
          </div>
          <Msg m={pass.msg} />
        </form>
      </Card>

      <Card title="Devices" sub="Signed in somewhere you no longer use, or think someone else got in? Sign out everywhere except this browser and disconnect your AI apps (Claude asks you to connect again).">
        <div>
          <button
            className="btn"
            disabled={devices.busy}
            onClick={() => {
              if (!confirm("Sign out all your other devices and disconnect your AI apps?")) return;
              devices.run(async () => {
                await send("/api/me/sessions", "DELETE");
                return "Other devices are signed out and your AI apps are disconnected.";
              });
            }}
          >
            Sign out other devices
          </button>
        </div>
        <Msg m={devices.msg} />
      </Card>
    </div>
  );
}

// ---------------------------------------------------------------- team

function TeamTab({ me, status, statusError, reload, recheck }: { me: Me; status: Status | null; statusError: string | null; reload: () => Promise<void>; recheck: () => Promise<void> }) {
  if (me.kind === "user") return <Members me={me} />;
  if (!status)
    return statusError ? (
      <div className="panel">
        <div className="settings-msg err" role="alert">{statusError}</div>
        <button className="btn small" style={{ marginTop: 10 }} onClick={() => recheck()}>Try again</button>
      </div>
    ) : (
      <div className="panel muted">Loading…</div>
    );
  return <AccountsSetup status={status} recheck={recheck} reload={reload} />;
}

function AccountsSetup({ status, recheck, reload }: { status: Status; recheck: () => Promise<void>; reload: () => Promise<void> }) {
  const [showSql, setShowSql] = useState(false);
  const [form, setForm] = useState({ displayName: "", username: "", email: "", password: "", confirm: "" });
  const check = useAction();
  const create = useAction();
  if (!status.supabase.configured)
    return (
      <Card title="Personal accounts" sub="They need the shared database (Supabase), which is not configured for this app.">
        <p className="muted">See README → Supabase. Until then everyone uses the team password.</p>
      </Card>
    );
  const sqlDone = status.schema.v2;
  return (
    <div className="stack-v" style={{ gap: 16 }}>
      <Card
        title="1. Add the new tables to the database"
        sub="One time. It only adds tables and columns: existing companies are not touched."
        right={<span className={`tag ${sqlDone ? "ok-tag" : ""}`}>{sqlDone ? "Done" : "To do"}</span>}
      >
        {!sqlDone && (
          <ol className="settings-steps">
            <li>
              Open the Supabase SQL editor
              {status.supabase.sqlEditorUrl ? (
                <>
                  {": "}
                  <a href={status.supabase.sqlEditorUrl} target="_blank" rel="noreferrer">open it for this project ↗</a>
                </>
              ) : (
                " (Supabase → your project → SQL Editor → New query)"
              )}
              .
            </li>
            <li>
              Copy the setup SQL, paste it and click <strong>Run</strong>. <Copy text={status.sql} label="Copy SQL" />{" "}
              <button type="button" className="btn small ghost" onClick={() => setShowSql((v) => !v)}>{showSql ? "Hide" : "Show"} SQL</button>
            </li>
            <li>
              Come back and click{" "}
              <button
                type="button"
                className="btn small primary"
                disabled={check.busy}
                onClick={() =>
                  check.run(async () => {
                    await recheck();
                    await reload();
                  })
                }
              >
                {check.busy ? "Checking…" : "Check again"}
              </button>
            </li>
          </ol>
        )}
        {!sqlDone && status.schema.missing.length > 0 && (
          <p className="muted" style={{ marginTop: 8 }}>Missing: {status.schema.missing.join(", ")}</p>
        )}
        {status.schema.error && <div className="settings-msg err">{status.schema.error}</div>}
        {showSql && <pre className="settings-sql">{status.sql}</pre>}
        <Msg m={check.msg} />
      </Card>

      <Card title="2. Create your admin account" sub="You become the first admin. Then you add the rest of the team; the team password stops working.">
        {!sqlDone ? (
          <p className="muted">Available after step 1.</p>
        ) : (
          <form
            className="settings-form"
            onSubmit={(e) => {
              e.preventDefault();
              create.run(async () => {
                await send("/api/setup", "POST", form);
                window.location.href = "/settings?tab=team";
              });
            }}
          >
            <Field label="Your name">
              <input className="input" value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} required />
            </Field>
            <Field label="Username" hint="Used to sign in, e.g. federico">
              <input className="input" value={form.username} autoCapitalize="none" spellCheck={false} onChange={(e) => setForm({ ...form, username: e.target.value.toLowerCase() })} required />
            </Field>
            <Field label="Email (optional)">
              <input className="input" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
            </Field>
            <Field label="Password" hint="At least 10 characters">
              <input className="input" type="password" autoComplete="new-password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} required />
            </Field>
            <Field label="Repeat password" hint={form.confirm && form.confirm !== form.password ? "The two passwords differ." : undefined}>
              <input className="input" type="password" autoComplete="new-password" value={form.confirm} onChange={(e) => setForm({ ...form, confirm: e.target.value })} required />
            </Field>
            <div>
              <button className="btn primary" disabled={create.busy || form.password.length < 10 || form.password !== form.confirm || !form.username}>
                {create.busy ? "Creating…" : "Create admin account"}
              </button>
            </div>
            <Msg m={create.msg} />
          </form>
        )}
      </Card>
    </div>
  );
}

function Members({ me }: { me: Me }) {
  const [users, setUsers] = useState<PublicUser[] | null>(null);
  const [form, setForm] = useState({ displayName: "", username: "", email: "", role: "member" });
  const [temp, setTemp] = useState<{ username: string; password: string } | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const add = useAction();
  const act = useAction();
  const load = useCallback(async () => {
    setUsers((await send<{ users: PublicUser[] }>("/api/users", "GET")).users);
    setLoadErr(null);
  }, []);
  useEffect(() => {
    load().catch((e) => setLoadErr((e as Error).message));
  }, [load]);

  const patch = (u: PublicUser, body: Record<string, unknown>, done: string) =>
    act.run(async () => {
      const r = await send<{ tempPassword?: string }>(`/api/users/${u.id}`, "PATCH", body);
      if (r.tempPassword) setTemp({ username: u.username, password: r.tempPassword });
      await load();
      return done;
    });

  return (
    <div className="stack-v" style={{ gap: 16 }}>
      {me.isAdmin && me.teamPasswordSet && (
        <div className="callout">
          <strong>The old team password no longer signs anyone in.</strong> To retire it for good (it would still work if the database
          settings in Vercel became wrong), delete <code>APP_PASSWORD</code> in Vercel (Project → Settings → Environment Variables) and
          redeploy. Saved data is not affected.
        </div>
      )}
      <Card title="Team" sub={me.isAdmin ? "Everyone who can sign in. Admins manage the team and the app's connections." : "Everyone who can sign in. Ask an admin to make changes."}>
        {temp && (
          <div className="callout settings-temp">
            <strong>Temporary password for @{temp.username}</strong>
            <div className="row" style={{ gap: 8, marginTop: 6 }}>
              <code className="settings-code">{temp.password}</code>
              <Copy text={temp.password} />
              <button className="btn small ghost" onClick={() => setTemp(null)}>Done</button>
            </div>
            <p className="muted" style={{ margin: "6px 0 0" }}>Shown only once. Send it to them privately: they choose their own password at first sign-in.</p>
          </div>
        )}
        {loadErr && <div className="settings-msg err" role="alert">{loadErr}</div>}
        {!users && !loadErr && <p className="muted">Loading…</p>}
        <div className="table-wrap">
          <table className="data settings-table">
            <thead>
              <tr>
                <th>Person</th>
                <th>Role</th>
                <th>Status</th>
                {me.isAdmin && <th className="r">Actions</th>}
              </tr>
            </thead>
            <tbody>
              {(users ?? []).map((u) => {
                const self = u.id === me.user?.id;
                return (
                  <tr key={u.id}>
                    <td>
                      <strong>{u.display_name || u.username}</strong>
                      {self && <span className="muted"> (you)</span>}
                      <div className="muted">@{u.username}{u.email ? ` · ${u.email}` : ""}</div>
                    </td>
                    <td>
                      {me.isAdmin && !self ? (
                        <select className="select" style={{ width: "auto" }} value={u.role} aria-label={`Role of ${u.username}`} disabled={act.busy}
                          onChange={(e) => patch(u, { role: e.target.value }, `@${u.username} is now ${e.target.value}.`)}>
                          <option value="member">Member</option>
                          <option value="admin">Admin</option>
                        </select>
                      ) : u.role === "admin" ? "Admin" : "Member"}
                    </td>
                    <td>
                      {u.disabled ? <span className="tag">Disabled</span> : u.must_change_password ? <span className="muted">Invited</span> : <span className="muted">Active</span>}
                    </td>
                    {me.isAdmin && (
                      <td className="r">
                        {!self && (
                          <div className="row settings-actions">
                            <button className="btn small" disabled={act.busy}
                              onClick={() => {
                                if (!confirm(`Reset @${u.username}'s password? They are signed out everywhere and their AI connections are disconnected. You get a temporary password to send them.`)) return;
                                patch(u, { resetPassword: true }, `New temporary password for @${u.username}.`);
                              }}>
                              Reset password
                            </button>
                            <button className="btn small" disabled={act.busy}
                              onClick={() => {
                                if (!u.disabled && !confirm(`Disable @${u.username}? They are signed out at once and their AI connections are disconnected (enabling them again does not restore those).`)) return;
                                patch(u, { disabled: !u.disabled }, `@${u.username} ${u.disabled ? "enabled" : "disabled"}.`);
                              }}>
                              {u.disabled ? "Enable" : "Disable"}
                            </button>
                            <button className="btn small danger" disabled={act.busy}
                              onClick={() => {
                                if (!confirm(`Remove @${u.username}? Their AI connections are revoked. Notes they wrote stay.`)) return;
                                act.run(async () => {
                                  await send(`/api/users/${u.id}`, "DELETE");
                                  await load();
                                  return `@${u.username} removed.`;
                                });
                              }}>
                              Remove
                            </button>
                          </div>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <Msg m={act.msg} />
      </Card>

      {me.isAdmin && (
        <Card title="Add a member" sub="They get a temporary password to change at first sign-in.">
          <form
            className="settings-form"
            onSubmit={(e) => {
              e.preventDefault();
              add.run(async () => {
                const r = await send<{ user: PublicUser; tempPassword: string }>("/api/users", "POST", form);
                setTemp({ username: r.user.username, password: r.tempPassword });
                setForm({ displayName: "", username: "", email: "", role: "member" });
                await load();
              });
            }}
          >
            <div className="settings-grid">
              <Field label="Name">
                <input className="input" value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} required />
              </Field>
              <Field label="Username">
                <input className="input" value={form.username} autoCapitalize="none" spellCheck={false} onChange={(e) => setForm({ ...form, username: e.target.value.toLowerCase() })} required />
              </Field>
              <Field label="Email (optional)">
                <input className="input" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
              </Field>
              <Field label="Role">
                <select className="select" value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
                  <option value="member">Member</option>
                  <option value="admin">Admin</option>
                </select>
              </Field>
            </div>
            <div>
              <button className="btn primary" disabled={add.busy || !form.username || !form.displayName}>{add.busy ? "Adding…" : "Add member"}</button>
            </div>
            <Msg m={add.msg} />
          </form>
        </Card>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- connections

interface NotionStatus {
  source: "app" | "env" | "none";
  db: string | null;
  dbUrl: string | null;
  check: { ok: boolean; title?: string; url?: string; error?: string } | null;
  saved: { db: string; title: string | null; tokenHint: string; updatedBy: string; updatedAt: string; readable: boolean } | null;
  env: { db: string; dbUrl: string; tokenHint: string } | null;
  envError: string | null;
  canSave: boolean;
}

interface Connection {
  id: string;
  app: string;
  scope: "read" | "write";
  userName: string;
  mine: boolean;
  createdAt: string;
  lastUsedAt: string | null;
}

function ConnectionsTab({ me, status, recheck }: { me: Me; status: Status | null; recheck: () => Promise<void> }) {
  return (
    <div className="stack-v" style={{ gap: 16 }}>
      <NotionCard me={me} />
      <AiCard me={me} status={status} />
      <DatabaseCard me={me} status={status} recheck={recheck} />
    </div>
  );
}

function NotionCard({ me }: { me: Me }) {
  const [st, setSt] = useState<NotionStatus | null>(null);
  const [edit, setEdit] = useState(false);
  const [form, setForm] = useState({ token: "", database: "" });
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const act = useAction();
  const load = useCallback(async () => {
    setSt(await send<NotionStatus>("/api/settings/notion", "GET"));
    setLoadErr(null);
  }, []);
  useEffect(() => {
    load().catch((e) => setLoadErr((e as Error).message));
  }, [load]);

  const source =
    st?.source === "app" ? `Set here by ${st.saved?.updatedBy} on ${when(st.saved?.updatedAt)}` : st?.source === "env" ? "Set on Vercel (NOTION_TOKEN, NOTION_DEALFLOW_DB)" : "Not connected";
  return (
    <Card
      title="Notion"
      sub="The Deal Flow database the app imports companies from (Notion sync)."
      right={st && <span className={`tag ${st.check?.ok ? "ok-tag" : ""}`}>{st.check?.ok ? "Connected" : st.source === "none" ? "Not connected" : "Problem"}</span>}
    >
      {!st ? (
        loadErr ? <div className="settings-msg err" role="alert">{loadErr}</div> : <p className="muted">Loading…</p>
      ) : (
        <div className="stack-v" style={{ gap: 10 }}>
          {st.db && (
            <div className="settings-kv">
              <span className="muted">Database</span>
              <span>
                {st.check?.ok ? <strong>{st.check.title}</strong> : <span className="mono">{st.db}</span>}{" "}
                <a href={st.check?.url ?? st.dbUrl ?? "#"} target="_blank" rel="noreferrer">open in Notion ↗</a>
              </span>
              <span className="muted">Settings from</span>
              <span>{source}</span>
            </div>
          )}
          {st.check && !st.check.ok && <div className="settings-msg err">{st.check.error}</div>}
          {st.saved && !st.saved.readable && <div className="settings-msg err">The saved token can no longer be read (the server key changed). Enter it again.</div>}
          {st.envError && <div className="settings-msg err">{st.envError}</div>}

          {me.isAdmin && !edit && (
            <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
              <button className="btn" onClick={() => { setEdit(true); setForm({ token: "", database: st.db ? `https://www.notion.so/${st.db}` : "" }); }} disabled={!st.canSave}>
                {st.source === "none" ? "Connect Notion" : "Change database or token"}
              </button>
              {st.saved && (
                <button className="btn ghost" disabled={act.busy}
                  onClick={() => {
                    if (!confirm(st.env ? "Remove the connection saved here and go back to the database set on Vercel?" : "Disconnect Notion? Imports stop until a new connection is set.")) return;
                    act.run(async () => {
                      await send("/api/settings/notion", "DELETE");
                      await load();
                      return st.env ? "Back to the Vercel settings." : "Notion disconnected.";
                    });
                  }}>
                  {st.env ? "Use the Vercel settings" : "Disconnect"}
                </button>
              )}
              {!st.canSave && <span className="muted">Available after the database setup (Team tab).</span>}
            </div>
          )}

          {me.isAdmin && edit && (
            <form
              className="settings-form"
              onSubmit={(e) => {
                e.preventDefault();
                act.run(async () => {
                  const r = await send<{ title: string }>("/api/settings/notion", "PUT", form);
                  setEdit(false);
                  await load();
                  return `Connected to "${r.title}".`;
                });
              }}
            >
              <Field label="Database link" hint="Open the Deal Flow database in Notion → Share → Copy link, and paste it here.">
                <input className="input" value={form.database} placeholder="https://www.notion.so/…" onChange={(e) => setForm({ ...form, database: e.target.value })} required />
              </Field>
              <Field
                label="Integration token"
                hint={
                  <>
                    From <a href="https://www.notion.so/profile/integrations" target="_blank" rel="noreferrer">notion.so/profile/integrations</a> (starts with ntn_).
                    The database must be shared with that integration (••• → Connections).
                    {(st.saved?.readable || st.env) && " Leave empty to keep the current token."}
                  </>
                }
              >
                <input className="input" type="password" autoComplete="off" value={form.token} placeholder={st.saved?.readable ? `Saved token …${st.saved.tokenHint}` : st.env ? `Vercel token …${st.env.tokenHint}` : "ntn_…"} onChange={(e) => setForm({ ...form, token: e.target.value })} />
              </Field>
              <div className="row" style={{ gap: 8 }}>
                <button className="btn primary" disabled={act.busy || !form.database}>{act.busy ? "Checking…" : "Test and save"}</button>
                <button type="button" className="btn" disabled={act.busy || !form.database}
                  onClick={() => act.run(async () => `Works: "${(await send<{ title: string }>("/api/settings/notion", "POST", form)).title}".`)}>
                  Test only
                </button>
                <button type="button" className="btn ghost" onClick={() => setEdit(false)}>Cancel</button>
              </div>
            </form>
          )}
          <Msg m={act.msg} />
          {!me.isAdmin && <p className="muted">Only an admin can change the Notion connection.</p>}
        </div>
      )}
    </Card>
  );
}

function AiCard({ me, status }: { me: Me; status: Status | null }) {
  const [list, setList] = useState<Connection[] | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const act = useAction();
  // Signed in with a personal account means the tables exist, even if the status call failed.
  const ready = me.kind === "user";
  const load = useCallback(async () => {
    setList((await send<{ connections: Connection[] }>("/api/connections", "GET")).connections);
    setLoadErr(null);
  }, []);
  useEffect(() => {
    if (ready) load().catch((e) => setLoadErr((e as Error).message));
  }, [ready, load]);
  const url = status?.app.mcpUrl ?? (typeof window !== "undefined" ? `${window.location.origin}/api/mcp` : "");

  return (
    <Card title="Claude and other AI" sub="Let Claude read and update the dossiers for you. Each person connects with their own account, and chooses what Claude may do.">
      {!ready ? (
        <p className="muted">Available once personal accounts are set up (Team tab): Claude acts on behalf of a specific person.</p>
      ) : (
        <div className="stack-v" style={{ gap: 14 }}>
          <div className="settings-kv">
            <span className="muted">Connector URL</span>
            <span className="row" style={{ gap: 8, flexWrap: "wrap" }}>
              <code className="settings-code">{url}</code>
              <Copy text={url} />
            </span>
          </div>
          {status && typeof window !== "undefined" && !url.startsWith(`${window.location.origin}/`) && (
            <p className="muted" style={{ margin: 0 }}>
              You opened the app from another address ({window.location.host}). Use the connector URL above: links of a single deployment change at every update
              and Claude cannot reach them.
            </p>
          )}
          <details className="settings-howto" open={!list?.length}>
            <summary>How to connect Claude (web, desktop and mobile)</summary>
            <ol className="settings-steps">
              <li>
                In Claude open <strong>Settings → Connectors</strong> and click <strong>Add custom connector</strong>. On a Team or Enterprise plan an
                Owner adds it once for everyone in <strong>Organization settings → Connectors</strong>, then each person clicks <strong>Connect</strong>.
              </li>
              <li>
                Name it <em>Topline Intake</em> and paste the connector URL above. Sign-in method <strong>OAuth</strong>; the OAuth client can stay as Claude proposes
                (Claude&apos;s own client or dynamic registration both work). No extra headers.
              </li>
              <li>Click <strong>Connect</strong>: this app opens, you sign in and choose <em>Read only</em> or <em>Read and change</em>.</li>
              <li>In a chat, turn the connector on from the <strong>+</strong> menu and ask, e.g. “Compare our Cybersecurity companies on NRR”.</li>
            </ol>
            <p className="muted" style={{ margin: "6px 0 0" }}>
              It connects once and works on the web, the desktop app and the mobile app. Other AI apps that support MCP connectors with sign-in (for example Claude Code:
              <code> claude mcp add --transport http topline {url}</code>) use the same URL.
            </p>
          </details>

          <div>
            <div className="settings-label" style={{ marginBottom: 6 }}>{me.isAdmin ? "Active connections (whole team)" : "Your connections"}</div>
            {!list ? (
              loadErr ? <div className="settings-msg err" role="alert">{loadErr}</div> : <p className="muted">Loading…</p>
            ) : !list.length ? (
              <p className="muted">None yet.</p>
            ) : (
              <div className="table-wrap">
                <table className="data settings-table">
                  <thead>
                    <tr>
                      <th>App</th>
                      <th>Permission</th>
                      <th>Last used</th>
                      <th className="r" />
                    </tr>
                  </thead>
                  <tbody>
                    {list.map((c) => (
                      <tr key={c.id}>
                        <td>
                          <strong>{c.app}</strong>
                          <div className="muted">for {c.mine ? "you" : c.userName} · since {when(c.createdAt)}</div>
                        </td>
                        <td>
                          <select className="select" style={{ width: "auto" }} value={c.scope} aria-label={`Permission of ${c.app} for ${c.userName}`} disabled={act.busy}
                            onChange={(e) => {
                              const scope = e.target.value;
                              act.run(async () => {
                                await send(`/api/connections/${c.id}`, "PATCH", { scope });
                                await load();
                                return `${c.app} can now ${scope === "write" ? "read and change" : "only read"}.`;
                              });
                            }}>
                            <option value="read">Read only</option>
                            <option value="write">Read and change</option>
                          </select>
                        </td>
                        <td className="muted">{when(c.lastUsedAt)}</td>
                        <td className="r">
                          <button className="btn small danger" disabled={act.busy}
                            onClick={() => {
                              if (!confirm(`Disconnect ${c.app} for ${c.mine ? "you" : c.userName}? It will have to be connected again.`)) return;
                              act.run(async () => {
                                await send(`/api/connections/${c.id}`, "DELETE");
                                await load();
                                return `${c.app} disconnected.`;
                              });
                            }}>
                            Disconnect
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <Msg m={act.msg} />
          </div>
        </div>
      )}
    </Card>
  );
}

function DatabaseCard({ me, status, recheck }: { me: Me; status: Status | null; recheck: () => Promise<void> }) {
  const [checking, setChecking] = useState(false);
  if (!status) return null;
  const sb = status.supabase;
  const update = status.schema.v2 && status.schema.upToDate === false;
  return (
    <Card title="Database" sub="Where the dossiers are saved and shared with the team.">
      {!sb.configured ? (
        <p className="muted">Supabase is not configured: data is saved only in each browser. See README → Supabase.</p>
      ) : (
        <div className="settings-kv">
          <span className="muted">Supabase project</span>
          <span>
            <span className="mono">{sb.ref ?? sb.url}</span>
            {sb.dashboardUrl && (
              <>
                {" "}
                <a href={sb.dashboardUrl} target="_blank" rel="noreferrer">dashboard ↗</a>
              </>
            )}
            {sb.tableUrl && (
              <>
                {" · "}
                <a href={sb.tableUrl} target="_blank" rel="noreferrer">tables ↗</a>
              </>
            )}
          </span>
          <span className="muted">Tables</span>
          <span>
            {status.schema.v2 ? (update ? "Set up — an update is available" : "All set up") : status.schema.dossiers ? `Companies only — missing: ${status.schema.missing.join(", ")}` : "Not set up"}
          </span>
        </div>
      )}
      {sb.configured && update && me.isAdmin && (
        <div className="settings-msg" style={{ marginTop: 12 }}>
          <p style={{ margin: "0 0 8px" }}>
            Run the setup SQL once more to add the latest safeguards (for example: the team can never be left without an admin). It keeps all data and can be
            run any number of times.
          </p>
          <span className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            <Copy text={status.sql} label="Copy SQL" />
            {sb.sqlEditorUrl && (
              <a href={sb.sqlEditorUrl} target="_blank" rel="noreferrer">
                Open the SQL Editor ↗
              </a>
            )}
            <button
              className="btn small"
              disabled={checking}
              onClick={async () => {
                setChecking(true);
                try {
                  await recheck();
                } finally {
                  setChecking(false);
                }
              }}
            >
              {checking ? "Checking…" : "Check again"}
            </button>
          </span>
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- activity

interface Event {
  id: number;
  at: string;
  actor_type: string;
  actor_name: string;
  via: string;
  action: string;
  dossier_id: string | null;
  summary: string;
  changes: { path: string; before: string; after: string }[] | null;
}

function ActivityTab({ me }: { me: Me }) {
  const [events, setEvents] = useState<Event[] | null>(null);
  const [more, setMore] = useState(true);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const load = useCallback(async (before?: number) => {
    const r = await send<{ events: Event[] }>(`/api/activity${before ? `?before=${before}` : ""}`, "GET");
    setEvents((prev) => (before ? [...(prev ?? []), ...r.events] : r.events));
    setMore(r.events.length === 50);
    setLoadErr(null);
  }, []);
  useEffect(() => {
    if (me.kind === "user") load().catch((e) => setLoadErr((e as Error).message));
  }, [load, me.kind]);

  return (
    <Card title="Activity" sub="Changes made by AI connections, and changes to accounts and connections. Edits made directly in the app are not listed here.">
      {me.kind !== "user" ? (
        <p className="muted">Available once personal accounts are set up.</p>
      ) : !events ? (
        loadErr ? <div className="settings-msg err" role="alert">{loadErr}</div> : <p className="muted">Loading…</p>
      ) : !events.length ? (
        <p className="muted">Nothing yet.</p>
      ) : (
        <ul className="settings-activity">
          {events.map((e) => (
            <li key={e.id}>
              <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                <strong>{e.actor_name || "—"}</strong>
                {e.via && <span className="tag">via {e.via}</span>}
                <span className="muted">{when(e.at)}</span>
              </div>
              <div>
                {e.dossier_id ? <Link href={`/companies/${e.dossier_id}`}>{e.summary}</Link> : e.summary}
              </div>
              {e.changes && e.changes.length > 0 && (
                <details>
                  <summary className="muted">{e.changes.length} field{e.changes.length > 1 ? "s" : ""}</summary>
                  <table className="data settings-changes">
                    <tbody>
                      {e.changes.map((c, i) => (
                        <tr key={i}>
                          <td className="mono">{c.path}</td>
                          <td className="muted">{c.before === "null" ? "—" : c.before}</td>
                          <td>→ {c.after === "null" ? "—" : c.after}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </details>
              )}
            </li>
          ))}
        </ul>
      )}
      {events && more && events.length > 0 && (
        <div style={{ marginTop: 10 }}>
          <button className="btn" onClick={() => load(events[events.length - 1].id).catch((e) => setLoadErr((e as Error).message))}>Load more</button>
          {loadErr && <div className="settings-msg err" role="alert" style={{ marginTop: 8 }}>{loadErr}</div>}
        </div>
      )}
    </Card>
  );
}
