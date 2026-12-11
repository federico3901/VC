"use client";

// Who is signed in (personal account or team password) and the app's setup state, for the top bar,
// Settings and note authorship. A session that is no longer valid (account disabled, signed out on
// another device, team password replaced by accounts) sends the browser back to the sign-in page.
import { usePathname, useRouter } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";

export interface PublicUser {
  id: string;
  username: string;
  display_name: string;
  email: string;
  role: "admin" | "member";
  must_change_password: boolean;
  disabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface Me {
  kind: "shared" | "user";
  name: string;
  isAdmin: boolean;
  user: PublicUser | null;
  accountsEnabled: boolean;
  /** Admins only: APP_PASSWORD is still set in Vercel although personal accounts are on. */
  teamPasswordSet?: boolean;
  schema: { configured: boolean; v2: boolean; missing: string[]; error: string | null };
}

const Ctx = createContext<{ me: Me | null; error: string | null; reload: () => Promise<void> }>({ me: null, error: null, reload: async () => {} });

/** Back to the sign-in page, then here again. */
export function goToLogin() {
  window.location.href = `/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`;
}

export function MeProvider({ children }: { children: ReactNode }) {
  const path = usePathname();
  const onLogin = path === "/login";
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    let res: Response;
    try {
      res = await fetch("/api/me", { cache: "no-store" });
    } catch {
      setError("Cannot reach the app. Check your connection.");
      return;
    }
    if (res.status === 401) return goToLogin();
    const json = await res.json().catch(() => ({}));
    if (res.ok) {
      setMe(json);
      setError(null);
    } else setError(json.error ?? `HTTP ${res.status}`);
  }, []);

  useEffect(() => {
    if (!onLogin) reload();
  }, [onLogin, reload]);

  // A temporary password has to be replaced before anything else.
  const router = useRouter();
  const pending = !!me?.user?.must_change_password;
  useEffect(() => {
    if (pending && path !== "/settings" && !onLogin) {
      const here = window.location.pathname + window.location.search;
      router.replace(`/settings?tab=profile&first=1&next=${encodeURIComponent(here)}`);
    }
  }, [pending, path, onLogin, router]);

  return <Ctx.Provider value={{ me, error, reload }}>{children}</Ctx.Provider>;
}

export const useMe = () => useContext(Ctx);

/**
 * Where to go after signing in: only a path on this site. Browsers drop tabs and newlines from
 * URLs and read "\\" as "/", so "/\t/evil.com" or "/\\evil.com" would leave the site.
 */
export function safeNext(next: string | null | undefined): string {
  if (!next || !next.startsWith("/") || /[\u0000-\u001f\u007f\\]/.test(next)) return "/";
  try {
    const u = new URL(next, window.location.origin);
    // "/.//evil.com" resolves to the path "//evil.com", which a browser reads as another site.
    return u.origin === window.location.origin && !u.pathname.startsWith("//") ? u.pathname + u.search + u.hash : "/";
  } catch {
    return "/";
  }
}

/** POST/PATCH/DELETE JSON helper for the settings screens; throws with the server's message. */
export async function send<T = Record<string, unknown>>(path: string, method: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
  });
  const json = await res.json().catch(() => ({}));
  if (res.status === 401) {
    goToLogin();
    throw new Error("Signed out. Sign in again.");
  }
  if (!res.ok) throw new Error(json.error ?? json.error_description ?? `HTTP ${res.status}`);
  return json as T;
}
