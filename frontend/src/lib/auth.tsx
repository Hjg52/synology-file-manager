import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { endpoints, onAuthLost, setCsrfToken, type SessionInfo } from "../api/client";

interface AuthState {
  status: "loading" | "authenticated" | "anonymous";
  username?: string;
  /** Why the user was signed out, shown on the sign-in screen. */
  notice?: string;
  signedIn: (s: SessionInfo) => void;
  signOut: () => Promise<void>;
  signOutEverywhere: () => Promise<void>;
}

const Ctx = createContext<AuthState | null>(null);

/** Older versions kept recently opened file names in browser storage; remove them. */
function forgetLegacyBrowserData() {
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith("recent:")) localStorage.removeItem(k);
  } catch {
    /* storage unavailable */
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const [status, setStatus] = useState<AuthState["status"]>("loading");
  const [username, setUsername] = useState<string>();
  const [notice, setNotice] = useState<string>();

  const signedIn = useCallback((s: SessionInfo) => {
    setCsrfToken(s.csrfToken ?? null);
    setUsername(s.username);
    setNotice(undefined);
    setStatus(s.authenticated ? "authenticated" : "anonymous");
  }, []);

  const reset = useCallback(
    (msg?: string) => {
      setCsrfToken(null);
      setUsername(undefined);
      setNotice(msg);
      setStatus("anonymous");
      qc.clear();
      // Forget the folder this tab was showing.
      window.history.replaceState(null, "");
    },
    [qc],
  );

  useEffect(() => {
    forgetLegacyBrowserData();
    endpoints
      .session()
      .then(async (s) => {
        if (!s.authenticated) return reset(s.expired ? "Your session expired. Sign in again to continue." : undefined);
        // A page load (including a reload) locks every password-locked folder
        // again, before anything is listed.
        setCsrfToken(s.csrfToken ?? null);
        await endpoints.lockAll().catch(() => endpoints.lockAll());
        signedIn(s);
      })
      .catch(() => reset());
  }, [signedIn, reset]);

  useEffect(() => {
    const off = onAuthLost((code) => {
      reset(code === "SESSION_EXPIRED" ? "Your session expired. Sign in again to continue." : "Please sign in to continue.");
    });
    return () => void off();
  }, [reset]);

  const signOut = useCallback(async () => {
    try {
      await endpoints.logout();
    } finally {
      reset("You've signed out.");
    }
  }, [reset]);

  const signOutEverywhere = useCallback(async () => {
    try {
      await endpoints.logoutAll();
    } finally {
      reset("You've been signed out on all your devices.");
    }
  }, [reset]);

  const value = useMemo(() => ({ status, username, notice, signedIn, signOut, signOutEverywhere }), [status, username, notice, signedIn, signOut, signOutEverywhere]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useAuth outside AuthProvider");
  return v;
}
