import { useId, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { endpoints, type ApiError } from "../api/client";
import { formatBytes } from "../lib/format";
import { Button } from "./ui";

const CHOICES = [7, 14, 30, 60, 90, 180, 365];

/** Optional timer for Recently deleted. Turning it on first shows what it would remove. */
export function TrashTimer() {
  const id = useId();
  const qc = useQueryClient();
  const setting = useQuery({ queryKey: ["trash-timer"], queryFn: endpoints.trashSettings });
  /** Chosen but not confirmed yet. */
  const [pending, setPending] = useState<number | null>(null);
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const now = useQuery({ queryKey: ["trash", "expired", pending], queryFn: () => endpoints.trashExpired(pending!), enabled: pending !== null, gcTime: 0, retry: false });
  const days = setting.data?.days ?? null;

  const save = async (d: number | null) => {
    setSaving(true);
    setError(undefined);
    try {
      qc.setQueryData(["trash-timer"], await endpoints.trashSetTimer(d));
      setPending(null);
    } catch (e) {
      setError((e as ApiError).message);
    }
    setSaving(false);
  };

  if (!setting.data) return null;
  return (
    <section className="space-y-2 rounded-lg border border-line px-3 py-2.5">
      <div className="flex items-center justify-between gap-3">
        <label htmlFor={id} className="font-medium">
          Empty old items automatically
        </label>
        <select
          id={id}
          className="h-9 pointer-coarse:h-11 rounded-lg border border-line bg-surface px-2 text-base text-ink sm:text-[13px]"
          value={pending ?? days ?? ""}
          disabled={saving}
          onChange={(e) => {
            const d = e.target.value ? Number(e.target.value) : null;
            setError(undefined);
            // Off is always safe, so it needs no confirmation.
            if (d === null) void save(null);
            else setPending(d === days ? null : d);
          }}
        >
          <option value="">Off</option>
          {CHOICES.map((d) => (
            <option key={d} value={d}>
              After {d} days
            </option>
          ))}
        </select>
      </div>
      {pending !== null ? (
        <div className="space-y-2 text-ink-2">
          <p>
            Once a day, while you're signed in, anything deleted more than {pending} days ago is removed for good. This includes items other people deleted, where your account may remove them. Deleted items from locked folders are never removed automatically.
          </p>
          <p className="font-medium text-ink" aria-live="polite">
            {now.data
              ? now.data.files
                ? `Right now that is ${now.data.more ? "at least " : ""}${now.data.files} ${now.data.files === 1 ? "file" : "files"} (${formatBytes(now.data.bytes)}). The first clean-up is in 24 hours at the earliest.`
                : now.data.more
                  ? "There's a lot in there, so it couldn't all be counted. The first clean-up is in 24 hours at the earliest."
                  : "Right now nothing is that old."
              : now.error
                ? (now.error as ApiError).message
                : "Checking what that would remove…"}
          </p>
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setPending(null)}>
              Cancel
            </Button>
            <Button size="sm" variant="primary" disabled={!now.data} loading={saving} onClick={() => void save(pending)}>
              Turn on
            </Button>
          </div>
        </div>
      ) : (
        days !== null && <p className="text-ink-3">Runs once a day while you're signed in. Deleted items from locked folders are kept.</p>
      )}
      {error && (
        <p className="text-danger" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
