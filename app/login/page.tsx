"use client";

import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState } from "react";
import { BrandMark } from "@/components/TopBar";
import { safeNext } from "@/lib/me";

function Login() {
  const params = useSearchParams();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // "accounts" once personal accounts are set up; "shared" = the team password.
  // "unknown" = the database cannot be reached right now, so it is not clear which form applies.
  const [mode, setMode] = useState<"accounts" | "shared" | "unknown" | null>(null);
  const checkMode = useCallback(() => {
    setMode(null);
    setError(null);
    fetch("/api/login", { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => {
        if (j.mode === "accounts" || j.mode === "shared") return setMode(j.mode);
        setMode("unknown");
        setError(j.error ?? "Cannot reach the app right now.");
      })
      .catch(() => {
        setMode("unknown");
        setError("Cannot reach the app right now. Check your connection.");
      });
  }, []);
  useEffect(checkMode, [checkMode]);
  const accounts = mode === "accounts";

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const res = await fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(accounts ? { username, password } : { password }),
    });
    if (res.ok) {
      const json = await res.json().catch(() => ({}));
      // Only follow same-site paths. A temporary password has to be changed first.
      const safe = safeNext(params.get("next"));
      window.location.href = json.mustChangePassword ? `/settings?tab=profile&first=1&next=${encodeURIComponent(safe)}` : safe;
      return;
    }
    const json = await res.json().catch(() => ({}));
    setError(json.error ?? "Login failed");
    setBusy(false);
  }

  return (
    <main className="page" style={{ display: "grid", placeItems: "center", minHeight: "calc(100vh - var(--top-h))" }}>
      <form className="panel stack-v" style={{ width: "min(380px, 100%)", padding: 28, gap: 14 }} onSubmit={submit}>
        <div className="row" style={{ gap: 10 }}>
          <BrandMark />
          <span className="brand-name">Topline Intake</span>
        </div>
        <div>
          <h1 className="display" style={{ fontSize: 26 }}>Sign in</h1>
          <p className="muted" style={{ margin: "4px 0 0" }}>
            {mode === "unknown" ? "Sign-in is not available for a moment." : accounts ? "Sign in with your username and password." : "Enter the team password to continue."}
          </p>
        </div>
        {accounts && (
          <input
            className="input"
            autoFocus
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="Username"
            aria-label="Username"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
          />
        )}
        {mode !== "unknown" && (
          <input
            className="input"
            type="password"
            autoFocus={!accounts}
            autoComplete="current-password"
            placeholder="Password"
            aria-label="Password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        )}
        {error && <div role="alert" style={{ color: "var(--crit)", fontSize: 13 }}>{error}</div>}
        {mode === "unknown" ? (
          <button className="btn primary" type="button" onClick={checkMode} style={{ justifyContent: "center" }}>
            Try again
          </button>
        ) : (
          <button className="btn primary" type="submit" disabled={busy || !mode || !password || (accounts && !username)} style={{ justifyContent: "center" }}>
            {busy ? "Checking…" : "Continue"}
          </button>
        )}
      </form>
    </main>
  );
}

export default function Page() {
  return (
    <Suspense fallback={<main className="page" />}>
      <Login />
    </Suspense>
  );
}
