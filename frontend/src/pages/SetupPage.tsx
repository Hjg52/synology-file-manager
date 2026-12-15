import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, CircleAlert, CircleDashed, RefreshCw } from "lucide-react";
import { ApiError, endpoints } from "../api/client";
import { Button, Logo } from "../components/ui";

/** Diagnostics for administrators. Shows only non-sensitive configuration state. */
export function SetupPage() {
  const q = useQuery({ queryKey: ["status"], queryFn: endpoints.status, retry: false });
  const s = q.data;

  return (
    <div className="min-h-full">
      <header className="flex items-center justify-between px-6 py-5">
        <Logo />
        <Link to="/login" className="text-sm font-medium text-accent hover:underline">
          Go to sign in
        </Link>
      </header>
      <main className="mx-auto max-w-2xl px-4 pb-16">
        <h1 className="text-2xl font-semibold tracking-tight">Connection check</h1>
        <p className="mt-1 text-ink-2">How this app is configured, and whether it can talk to DSM on your NAS.</p>

        <div className="mt-6 overflow-hidden rounded-xl border border-line bg-surface">
          {q.isLoading && <Row state="pending" title="Checking…" />}
          {q.isError && <ErrorRow error={q.error} />}
          {s && (
            <>
              <Row
                state={s.configured ? "ok" : "bad"}
                title={s.configured ? "Configuration complete" : "Configuration incomplete"}
                detail={s.issues.length ? <ul className="list-disc space-y-1 pl-4">{s.issues.map((i) => <li key={i}>{i}</li>)}</ul> : undefined}
              />
              <Row
                state={s.dsm.reachable ? "ok" : "bad"}
                title={s.dsm.reachable ? "DSM is reachable" : "Can't reach DSM"}
                detail={s.dsm.error}
              />
              {s.dsm.reachable && !s.limited && (
                <Row
                  state={s.dsm.missingRequired?.length ? "bad" : "ok"}
                  title={s.dsm.missingRequired?.length ? "Some required DSM APIs are missing" : "Required DSM APIs are available"}
                  detail={
                    <table className="mt-1 w-full text-left text-[13px]">
                      <tbody>
                        {s.dsm.apis?.map((a) => (
                          <tr key={a.name} className="border-t border-line first:border-0">
                            <td className="py-1.5 pr-3">{a.name}</td>
                            <td className="py-1.5 pr-3 text-ink-3">{a.requiredNow ? "Needed now" : "Later phases"}</td>
                            <td className="tabular py-1.5 text-right">{a.available ? `v${a.usedVersion ?? a.maxVersion}` : <span className={a.requiredNow ? "text-danger" : "text-ink-3"}>Not found</span>}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  }
                />
              )}
              {s.limited ? (
                <Row state="ok" title="More details after sign-in" detail="Version, DSM API and security details are only shown to signed-in users once setup is complete." />
              ) : (
              <>
              <Row
                state={s.cookieSecure ? "ok" : "warn"}
                title={s.cookieSecure ? "Secure cookies on" : "Secure cookies off"}
                detail={s.cookieSecure ? undefined : "Fine for local development over HTTP. Turn COOKIE_SECURE on before exposing the app through Cloudflare."}
              />
              <Row
                state={s.cloudflareAccess ? "ok" : "warn"}
                title={s.cloudflareAccess ? "Cloudflare Access tokens are verified" : "Cloudflare Access verification is off"}
                detail={s.cloudflareAccess ? undefined : "Set CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD so the app rejects requests that bypass Access."}
              />
              </>
              )}
            </>
          )}
        </div>
        <div className="mt-4 flex items-center justify-between text-xs text-ink-3">
          <span>{s?.version ? `Version ${s.version}` : ""}</span>
          <Button size="sm" onClick={() => q.refetch()} loading={q.isFetching}>
            <RefreshCw size={14} aria-hidden /> Check again
          </Button>
        </div>
      </main>
    </div>
  );
}

function Row({ state, title, detail }: { state: "ok" | "bad" | "warn" | "pending"; title: string; detail?: React.ReactNode }) {
  const icon =
    state === "ok" ? <CheckCircle2 size={18} className="text-ok" /> : state === "pending" ? <CircleDashed size={18} className="animate-spin text-ink-3" /> : <CircleAlert size={18} className={state === "bad" ? "text-danger" : "text-ink-3"} />;
  return (
    <div className="flex gap-3 border-b border-line px-4 py-3.5 last:border-0">
      <span className="mt-0.5" aria-hidden>{icon}</span>
      <div className="min-w-0 flex-1">
        <p className="font-medium">{title}</p>
        {detail && <div className="mt-1 text-[13px] text-ink-2">{detail}</div>}
      </div>
    </div>
  );
}

function ErrorRow({ error }: { error: unknown }) {
  const e = error instanceof ApiError ? error : null;
  if (e?.code === "ACCESS_DENIED_EDGE") {
    return (
      <Row
        state="bad"
        title="Blocked: no Cloudflare Access token"
        detail="Cloudflare Access validation is on, so the app only answers requests that came through Cloudflare. Open it via your public hostname, or temporarily clear CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD to test on your LAN."
      />
    );
  }
  if (!e || e.code === "NETWORK") {
    return <Row state="bad" title="The app server isn't responding" detail="Check that the container is running and healthy." />;
  }
  return <Row state="bad" title="The app server returned an error" detail={`${e.message} (HTTP ${e.status}, ${e.code})`} />;
}
