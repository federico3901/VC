"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { useMe } from "@/lib/me";
import { useStore, YOU } from "@/lib/store";

export function BrandMark() {
  return (
    <svg className="brand-mark" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" aria-hidden>
      <path d="M17.5 19H8a5.5 5.5 0 1 1 1.6-10.76A6 6 0 0 1 21 11.5a4 4 0 0 1-3.5 7.5Z" />
    </svg>
  );
}

const LINKS = [
  { href: "/", label: "Dashboard" },
  { href: "/companies", label: "Companies" },
  { href: "/process", label: "Process" },
  { href: "/compare", label: "Compare" },
  { href: "/import", label: "Notion sync" },
];

function initials(name?: string) {
  if (!name) return "·";
  const parts = name.trim().split(/\s+/);
  return ((parts[0]?.[0] ?? "") + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase() || "·";
}

export function TopBar() {
  const path = usePathname();
  const [theme, setTheme] = useState<"dark" | "light">("light");
  const [showSync, setShowSync] = useState(false);
  const [menu, setMenu] = useState(false);
  const { me } = useMe();
  const menuRef = useRef<HTMLDivElement>(null);

  // Close the account menu on an outside click or Escape.
  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !menuRef.current?.contains(e.target as Node)) setMenu(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [menu]);
  useEffect(() => setMenu(false), [path]);

  useEffect(() => {
    setTheme(document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light");
  }, []);

  function toggle() {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
    document.documentElement.setAttribute("data-theme", next);
    try {
      localStorage.setItem("topline.theme", next);
    } catch {}
  }

  const active = (href: string) => (href === "/" ? path === "/" : path.startsWith(href));
  const onLogin = path === "/login" || path.startsWith("/oauth/");
  const { backend, sync, syncError } = useStore();
  const syncLabel =
    backend === "supabase"
      ? sync === "saving" ? "Saving…" : sync === "error" ? "Not saved — retrying" : "Saved to cloud"
      : backend === "local"
        ? sync === "error" ? "Not saved in this browser" : syncError ? "Cloud unavailable — this browser only" : "Saved in this browser"
        : "";

  async function logout() {
    try {
      localStorage.removeItem(YOU);
    } catch {}
    await fetch("/api/login", { method: "DELETE" });
    window.location.href = "/login";
  }

  return (
    <header className="topbar">
      <Link href="/" className="brand">
        <BrandMark />
        <span className="brand-name">Topline Intake</span>
        <span className="brand-tag">Sample</span>
      </Link>
      {!onLogin && (
        <nav className="nav">
          {LINKS.map((l) => (
            <Link key={l.href} href={l.href} aria-current={active(l.href) ? "page" : undefined}>
              {l.label}
            </Link>
          ))}
        </nav>
      )}
      <div className="spacer" />
      {!onLogin && syncLabel && (
        <div style={{ position: "relative" }}>
          <button
            className="status"
            onClick={() => setShowSync((v) => !v)}
            aria-expanded={showSync}
            title="Where your data is saved"
            style={{ color: sync === "error" || syncError ? "var(--crit)" : backend === "supabase" ? "var(--ok)" : "var(--faint)", fontSize: 12 }}
          >
            <span className="dot" />
            <span className="muted">{syncLabel}</span>
          </button>
          {showSync && (
            <div className="sync-pop" role="dialog">
              {syncError ? (
                <>
                  <strong>{backend === "supabase" ? "Saving issue" : sync === "error" ? "Your latest changes are not saved" : "Why the cloud is not in use"}</strong>
                  <p>{syncError}</p>
                  {backend === "local" && sync !== "error" && <p className="muted">Your changes are kept in this browser meanwhile.</p>}
                </>
              ) : backend === "supabase" ? (
                <p>Data is saved in Supabase and shared with everyone who signs in.</p>
              ) : (
                <p>Supabase is not set up, so data is saved only in this browser. See README → Supabase.</p>
              )}
            </div>
          )}
        </div>
      )}
      {!onLogin && (
        <div ref={menuRef} style={{ position: "relative" }}>
          <button className="user-btn" onClick={() => setMenu((v) => !v)} aria-expanded={menu} aria-haspopup="menu" aria-label="Account and settings">
            <span className="avatar" aria-hidden>{initials(me?.name)}</span>
          </button>
          {menu && (
            <div className="sync-pop user-pop" role="menu">
              <div className="user-pop-head">
                <strong>{me?.name ?? "…"}</strong>
                <span className="muted">{!me ? "…" : me.user ? `@${me.user.username} · ${me.user.role === "admin" ? "Admin" : "Member"}` : "Signed in with the team password"}</span>
              </div>
              <Link role="menuitem" href="/settings?tab=profile" onClick={() => setMenu(false)}>Profile</Link>
              <Link role="menuitem" href="/settings?tab=team" onClick={() => setMenu(false)}>Team</Link>
              <Link role="menuitem" href="/settings?tab=connections" onClick={() => setMenu(false)}>Connections</Link>
              <Link role="menuitem" href="/settings?tab=activity" onClick={() => setMenu(false)}>Activity</Link>
              <button role="menuitem" onClick={logout}>Log out</button>
            </div>
          )}
        </div>
      )}
      <button className="icon-btn" onClick={toggle} aria-label="Toggle theme" title="Toggle theme">
        {theme === "dark" ? (
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
            <circle cx="12" cy="12" r="4" />
            <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
          </svg>
        ) : (
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
            <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
          </svg>
        )}
      </button>
    </header>
  );
}
