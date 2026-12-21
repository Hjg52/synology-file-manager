import { useCallback, useMemo, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { endpoints, type FileItem } from "../api/client";

type Favourites = Awaited<ReturnType<typeof endpoints.favourites>>;

const withFavourite = (d: Favourites | undefined, item: FileItem, on: boolean): Favourites => {
  const rest = (d?.items ?? []).filter((f) => f.path !== item.path);
  return { items: on ? [...rest, { path: item.path, ref: item.ref, name: item.name, isDir: item.isDir, lock: item.lock }] : rest };
};

/**
 * Favourites with an optimistic toggle: the star changes at once and goes back
 * if the server refuses. Safe to guess here because a favourite is only a
 * bookmark; anything that touches files waits for the NAS to confirm.
 */
export function useFavourites(onError: (e: Error) => void) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["favourites"], queryFn: endpoints.favourites, staleTime: 60_000 });
  const pending = useRef(new Set<string>());
  const paths = useMemo(() => new Set(q.data?.items.map((f) => f.path)), [q.data]);

  const toggle = useCallback(
    async (item: FileItem): Promise<void> => {
      if (pending.current.has(item.path)) return; // a second tap while saving would race the first
      pending.current.add(item.path);
      const on = !paths.has(item.path);
      await qc.cancelQueries({ queryKey: ["favourites"] });
      const set = (v: boolean) => qc.setQueryData<Favourites>(["favourites"], (d) => withFavourite(d, item, v));
      set(on);
      try {
        await (on ? endpoints.addFavourite(item.path, item.isDir) : endpoints.removeFavourite(item.path));
      } catch (e) {
        set(!on);
        onError(e as Error);
      } finally {
        pending.current.delete(item.path);
        void qc.invalidateQueries({ queryKey: ["favourites"] });
      }
    },
    [qc, paths, onError],
  );
  return { items: q.data?.items ?? [], paths, toggle };
}
