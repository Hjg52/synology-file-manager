import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Laptop, Smartphone } from "lucide-react";
import { endpoints } from "../api/client";
import { Modal } from "./Dialogs";
import { Button, LoadError, SkeletonRows } from "./ui";

const ago = (t: number) => {
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return "active now";
  if (m < 60) return `active ${m} min ago`;
  return `active ${Math.round(m / 60)} h ago`;
};

/** Every browser where this account is signed in, with a sign-out for each (TD-034). */
export function DevicesDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ["sessions"], queryFn: endpoints.sessions, refetchInterval: 30_000 });
  const end = async (ref: string) => {
    if (!window.confirm("Sign this device out? Any folders it has unlocked are locked again.")) return;
    await endpoints.endSession(ref).catch(() => undefined);
    void qc.invalidateQueries({ queryKey: ["sessions"] });
  };
  return (
    <Modal title="Signed-in devices" onClose={onClose}>
      <div className="space-y-3 pb-4 text-[13px]">
        <p className="text-ink-2">Everywhere you're signed in right now. Only the device type is kept, never its address.</p>
        {list.isLoading && <SkeletonRows rows={2} />}
        {list.isError && !list.data && <LoadError what="your devices" onRetry={() => void list.refetch()} />}
        {list.data && <ul className="divide-y divide-line rounded-lg border border-line">
          {list.data?.items.map((d) => {
            const Icon = /iPhone|Android/.test(d.device ?? "") ? Smartphone : Laptop;
            return (
              <li key={d.ref} className="flex items-center gap-3 px-3 py-2">
                <Icon size={16} className="shrink-0 text-ink-3" aria-hidden />
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium">{d.device ?? "Unknown device"}</p>
                  <p className="text-xs text-ink-3">
                    {d.current ? "This device" : ago(d.lastSeenAt)} · signed in {new Date(d.createdAt).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}
                  </p>
                </div>
                {!d.current && (
                  <Button size="sm" onClick={() => void end(d.ref)}>
                    Sign out
                  </Button>
                )}
              </li>
            );
          })}
        </ul>}
      </div>
    </Modal>
  );
}
