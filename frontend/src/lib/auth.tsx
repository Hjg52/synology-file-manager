import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { endpoints, onAuthLost, setCsrfToken, type SessionInfo } from "../api/client";

interface AuthState {
  status: "loading" | "authenticated" | "anonymous";
  username?: string;
  /** Why the user was signed out, shown on the sign-in screen. */
  notice?: string;
  /** The server offers passkey sign-in. */
  passkeys: boolean;
  signedIn: (s: SessionInfo) => void;
  signOut: () => Promise<void>;
  signOutEverywhere: () => Promise<void>;
  /** Hide everything at once, lock all folders, end every session, leave the page. */
  panic: () => void;
}

const Ctx = createContext<AuthState | null>(null);

declare const __APP_VERSION__: string;

/** Reloads the page if the server runs a different version. Returns true if it is reloading. */
function reloadIfOutdated(serverVersion: string | undefined): boolean {
  if (!serverVersion || typeof __APP_VERSION__ === "undefined" || serverVersion === __APP_VERSION__) return false;
  try {
    if (sessionStorage.getItem("sfm-reloaded-for") === serverVersion) return false;
    sessionStorage.setItem("sfm-reloaded-for", serverVersion);
  } catch {
    return false;
  }
  window.location.reload();
  return true;
}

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
  const [passkeys, setPasskeys] = useState(false);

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

  // A home-screen app can keep running an old copy of the page after the NAS
  // is updated. When the server reports a different version, load the new one
  // (once per version, so a mismatch can never loop).
  useEffect(() => {
    const check = () => {
      if (document.visibilityState !== "visible") return;
      endpoints
        .session()
        .then((s) => reloadIfOutdated(s.version))
        .catch(() => undefined);
    };
    document.addEventListener("visibilitychange", check);
    return () => document.removeEventListener("visibilitychange", check);
  }, []);

  useEffect(() => {
    forgetLegacyBrowserData();
    endpoints
      .session()
      .then(async (s) => {
        if (reloadIfOutdated(s.version)) return;
        setPasskeys(Boolean(s.passkeys));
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

  const panic = useCallback(() => {
    // Wipe the screen first, before anything that could wait on the network.
    document.title = "";
    document.body.replaceChildren();
    // Starts the request (it reads the CSRF token now, before it is cleared).
    const done = endpoints.panic();
    qc.clear();
    setCsrfToken(null);
    try {
      localStorage.clear();
      sessionStorage.clear();
    } catch {
      /* storage unavailable */
    }
    window.history.replaceState(null, "", "/");
    // The server also sends Clear-Site-Data (cache, cookies, storage).
    void done.finally(() => window.location.replace("about:blank"));
  }, [qc]);

  // Escape three times within a second is the keyboard panic button.
  useEffect(() => {
    if (status !== "authenticated") return;
    let presses: number[] = [];
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const now = Date.now();
      presses = [...presses.filter((t) => now - t < 1000), now];
      if (presses.length >= 3) panic();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [status, panic]);

  const value = useMemo(
    () => ({ status, username, notice, passkeys, signedIn, signOut, signOutEverywhere, panic }),
    [status, username, notice, passkeys, signedIn, signOut, signOutEverywhere, panic],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useAuth outside AuthProvider");
  return v;
}
