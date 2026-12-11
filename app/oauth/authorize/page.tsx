"use client";

// Consent screen an AI app (e.g. Claude) opens when someone connects it to Topline Intake.
// The person picks what the app may do; the choice can be changed later in Settings → Connections.
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";

interface Info {
  client: { name: string; redirectHost: string; verifiedHost?: string | null };
  user: { name: string; username: string };
  app: string;
  existingScope: "read" | "write" | null;
}

export default function AuthorizePage() {
  return (
    <Suspense fallback={<main className="consent" />}>
      <Consent />
    </Suspense>
  );
}

function Consent() {
  const params = useSearchParams();
  const query = params.toString();
  const [info, setInfo] = useState<Info | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scope, setScope] = useState<"read" | "write">("read");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    (async () => {
      const res = await fetch(`/api/oauth/authorize?${query}`, { cache: "no-store" });
      if (res.status === 401) {
        window.location.href = `/login?next=${encodeURIComponent(`/oauth/authorize?${query}`)}`;
        return;
      }
      const json = await res.json().catch(() => ({}));
      if (!res.ok) return setError(json.error ?? `HTTP ${res.status}`);
      setInfo(json);
      // Start from the current permission, else read only. Apps usually ask for every scope they
      // know, so what they asked for is not a choice the person made: they pick "Read and change".
      setScope(json.existingScope ?? "read");
    })().catch((e) => setError((e as Error).message));
  }, [query]);

  async function decide(decision: "allow" | "deny") {
    setBusy(true);
    try {
      const res = await fetch("/api/oauth/authorize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query, decision, scope }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.redirect) throw new Error(json.error ?? `HTTP ${res.status}`);
      window.location.href = json.redirect;
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <main className="consent">
      <div className="panel consent-card">
        <div className="eyebrow">Topline Intake</div>
        {error ? (
          <>
            <h1 className="consent-title">Can&apos;t connect</h1>
            <p className="settings-msg err" role="alert">{error}</p>
            <p className="muted">Close this window and try again from the app you were connecting.</p>
          </>
        ) : !info ? (
          <p className="muted">Loading…</p>
        ) : (
          <>
            <h1 className="consent-title">
              Connect{" "}
              <strong>
                <bdi>{info.client.name}</bdi>
              </strong>
            </h1>
            <p className="muted" style={{ marginTop: -4 }}>
              {info.client.verifiedHost ? (
                <>
                  Published by <span className="mono">{info.client.verifiedHost}</span>
                </>
              ) : (
                "This app registered itself: check you started this from the app you meant to connect."
              )}
            </p>
            <p className="muted">
              <bdi>{info.client.name}</bdi> will work on the deal dossiers as <strong>{info.user.name}</strong> (@{info.user.username}). After you choose, you go back to{" "}
              <span className="mono">{info.client.redirectHost}</span>.
            </p>
            <fieldset className="consent-scopes">
              <legend className="settings-label">What may it do?</legend>
              <label className={scope === "read" ? "on" : ""}>
                <input type="radio" name="scope" value="read" checked={scope === "read"} onChange={() => setScope("read")} />
                <span>
                  <strong>Read only</strong>
                  <small className="muted">Companies, key metrics, comparisons, pipeline and change history.</small>
                </span>
              </label>
              <label className={scope === "write" ? "on" : ""}>
                <input type="radio" name="scope" value="write" checked={scope === "write"} onChange={() => setScope("write")} />
                <span>
                  <strong>Read and change</strong>
                  <small className="muted">
                    Also update fields and key metrics, add notes, change status and add companies. It cannot delete. Every change is logged with your name.
                  </small>
                </span>
              </label>
            </fieldset>
            {info.existingScope && <p className="muted">Already connected: this replaces the current permission.</p>}
            <div className="row consent-actions">
              <button className="btn" disabled={busy} onClick={() => decide("deny")}>Cancel</button>
              <button className="btn primary" disabled={busy} onClick={() => decide("allow")}>{busy ? "Connecting…" : "Allow"}</button>
            </div>
            <p className="muted consent-foot">You can change or remove this anytime in Settings → Connections.</p>
          </>
        )}
      </div>
    </main>
  );
}
