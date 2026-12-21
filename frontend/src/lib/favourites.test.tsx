import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { endpoints, type FileItem } from "../api/client";
import { useFavourites } from "./favourites";

const item: FileItem = { name: "a.txt", path: "/docs/a.txt", ref: "r1", isDir: false };

function setup() {
  let saved: FileItem[] = [];
  vi.spyOn(endpoints, "favourites").mockImplementation(async () => ({ items: saved }));
  const qc = new QueryClient();
  const onError = vi.fn();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  const h = renderHook(() => useFavourites(onError), { wrapper });
  return { h, onError, save: (i: FileItem[]) => (saved = i) };
}
afterEach(() => void vi.restoreAllMocks());

it("shows the star before the server answers, and ignores a second tap meanwhile", async () => {
  const { h, save } = setup();
  let finish!: () => void;
  const add = vi.spyOn(endpoints, "addFavourite").mockImplementation(() => new Promise((r) => (finish = () => (save([item]), r({ ok: true })))));
  await waitFor(() => expect(endpoints.favourites).toHaveBeenCalled());
  act(() => void h.result.current.toggle(item));
  await waitFor(() => expect(h.result.current.paths.has(item.path)).toBe(true));
  await act(() => h.result.current.toggle(item));
  expect(add).toHaveBeenCalledTimes(1);
  await act(async () => finish());
  await waitFor(() => expect(endpoints.favourites).toHaveBeenCalledTimes(2));
  expect(h.result.current.paths.has(item.path)).toBe(true);
});

it("takes the star back and reports it when the server refuses", async () => {
  const { h, onError } = setup();
  vi.spyOn(endpoints, "addFavourite").mockRejectedValue(new Error("no"));
  await act(() => h.result.current.toggle(item));
  expect(onError).toHaveBeenCalledOnce();
  await waitFor(() => expect(h.result.current.paths.has(item.path)).toBe(false));
});
