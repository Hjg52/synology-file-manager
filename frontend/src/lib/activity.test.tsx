import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError, endpoints, type UploadStatus } from "../api/client";
import { ActivityProvider, useActivity } from "./activity";

const status = (state: UploadStatus["state"]): UploadStatus => ({ id: "u1", name: "x", dest: "/home", size: 0, received: 0, pushed: 0, chunkSize: 8, doneChunks: [], state });
// Empty files: the whole flow runs without sending chunks.
const file = (name: string) => new File([], name);

const setup = (client = new QueryClient()) => {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <ActivityProvider>{children}</ActivityProvider>
    </QueryClientProvider>
  );
  return renderHook(() => useActivity(), { wrapper }).result;
};
const item = (r: ReturnType<typeof setup>, title: string) => r.current.items.find((a) => a.title === title)!;

beforeEach(() => {
  vi.spyOn(endpoints, "uploadCreate").mockResolvedValue(status("receiving"));
  vi.spyOn(endpoints, "uploadComplete").mockResolvedValue(status("pushing"));
  vi.spyOn(endpoints, "uploadStatus").mockResolvedValue(status("done"));
});
afterEach(() => void vi.restoreAllMocks());

it("asks about a duplicate before uploading it, and lets the other files go ahead", async () => {
  vi.spyOn(endpoints, "uploadCheck").mockResolvedValue({ existing: ["file", null] });
  const r = setup();
  act(() => r.current.upload("/home", [file("old.txt"), file("new.txt")]));
  await waitFor(() => expect(item(r, "old.txt").state).toBe("conflict"));
  await waitFor(() => expect(endpoints.uploadCreate).toHaveBeenCalled());
  expect(vi.mocked(endpoints.uploadCreate).mock.calls.map(([b]) => [b.name, b.overwrite])).toEqual([["new.txt", false]]);

  act(() => item(r, "old.txt").replace!());
  await waitFor(() => expect(vi.mocked(endpoints.uploadCreate).mock.lastCall![0]).toMatchObject({ name: "old.txt", overwrite: true }));
});

/** Answers checks from a list of taken names, like the server. */
const taken = (...names: string[]) =>
  vi.spyOn(endpoints, "uploadCheck").mockImplementation(async (b) => ({ existing: b.names.map((n) => (names.includes(n) ? ("file" as const) : null)) }));
const created = () => vi.mocked(endpoints.uploadCreate).mock.calls.map(([b]) => [b.name, b.overwrite]);

it("adds a duplicate as well under the next free number", async () => {
  taken("photo.jpg", "photo-1.jpg");
  const r = setup();
  act(() => r.current.upload("/home", [file("photo.jpg")]));
  await waitFor(() => expect(item(r, "photo.jpg").state).toBe("conflict"));
  act(() => item(r, "photo.jpg").addAsWell!());
  await waitFor(() => expect(created()).toEqual([["photo-2.jpg", false]]));
  expect(item(r, "photo-2.jpg")).toBeDefined();
});

it("offers only Add as well when a folder has that name", async () => {
  vi.spyOn(endpoints, "uploadCheck").mockResolvedValue({ existing: ["folder"] });
  const r = setup();
  act(() => r.current.upload("/home", [file("Notes")]));
  await waitFor(() => expect(item(r, "Notes").state).toBe("conflict"));
  expect(item(r, "Notes").replace).toBeUndefined();
  expect(item(r, "Notes").addAsWell).toBeDefined();
  expect(endpoints.uploadCreate).not.toHaveBeenCalled();
});

it("asks about two files with the same name in one go, and never gives two the same number", async () => {
  taken();
  vi.mocked(endpoints.uploadCreate).mockReturnValue(new Promise(() => undefined));
  const r = setup();
  act(() => r.current.upload("/home", [file("a.txt"), file("a.txt"), file("a.txt")]));
  await waitFor(() => expect(r.current.items.map((a) => a.state)).toEqual(["running", "conflict", "conflict"]));
  act(() => r.current.items.slice(1).forEach((a) => a.addAsWell!()));
  await waitFor(() => expect(created()).toEqual([["a.txt", false], ["a-1.txt", false], ["a-2.txt", false]]));
});

it("offers both choices, and moves on to the next number, when the name is taken during the upload", async () => {
  taken("a.txt");
  vi.mocked(endpoints.uploadStatus).mockResolvedValue({ ...status("error"), error: { code: "CONFLICT", message: "exists" } });
  const r = setup();
  act(() => r.current.upload("/home", [file("a.txt")]));
  await waitFor(() => expect(item(r, "a.txt").state).toBe("conflict"));
  act(() => item(r, "a.txt").addAsWell!());
  await waitFor(() => expect(item(r, "a-1.txt").state).toBe("conflict"), { timeout: 3000 });
  expect(item(r, "a-1.txt").replace).toBeDefined();
  act(() => item(r, "a-1.txt").addAsWell!());
  await waitFor(() => expect(created()).toEqual([["a-1.txt", false], ["a-2.txt", false]]));
});

it("doesn't guess a free name when the check fails", async () => {
  taken("a.txt");
  const r = setup();
  act(() => r.current.upload("/home", [file("a.txt")]));
  await waitFor(() => expect(item(r, "a.txt").state).toBe("conflict"));
  vi.mocked(endpoints.uploadCheck).mockRejectedValue(new ApiError("LOCKED", "This folder is locked.", 423));
  act(() => item(r, "a.txt").addAsWell!());
  await waitFor(() => expect(item(r, "a.txt").error).toBe("This folder is locked."));
  expect(item(r, "a.txt").addAsWell).toBeDefined();
  expect(endpoints.uploadCreate).not.toHaveBeenCalled();
});

it("doesn't upload a file cancelled while its name was being checked", async () => {
  let answer!: (v: { existing: null[] }) => void;
  vi.spyOn(endpoints, "uploadCheck").mockReturnValue(new Promise((res) => (answer = res)));
  const r = setup();
  act(() => r.current.upload("/home", [file("a.txt")]));
  act(() => item(r, "a.txt").cancel!());
  expect(item(r, "a.txt").state).toBe("cancelled");
  await act(async () => answer({ existing: [null] }));
  expect(endpoints.uploadCreate).not.toHaveBeenCalled();
});

it("asks at once when the server finds the duplicate as a waiting file starts", async () => {
  vi.spyOn(endpoints, "uploadCheck").mockResolvedValue({ existing: [null] });
  vi.mocked(endpoints.uploadCreate).mockRejectedValue(new ApiError("EXISTS", "exists", 409));
  const r = setup();
  act(() => r.current.upload("/home", [file("a.txt")]));
  await waitFor(() => expect(item(r, "a.txt").state).toBe("conflict"));
  expect(endpoints.uploadCreate).toHaveBeenCalledTimes(1);
});

it("still uploads when the early check fails: the server checks again and never overwrites unasked", async () => {
  vi.spyOn(endpoints, "uploadCheck").mockRejectedValue(new ApiError("INVALID_REQUEST", "bad name", 400));
  const r = setup();
  act(() => r.current.upload("/home", [file("a.txt")]));
  await waitFor(() => expect(endpoints.uploadCreate).toHaveBeenCalledWith(expect.objectContaining({ name: "a.txt", overwrite: false })));
});

it("refreshes the list once for uploads that finish together, then once more for the rest", async () => {
  taken();
  const client = new QueryClient();
  const refresh = vi.spyOn(client, "invalidateQueries");
  const r = setup(client);
  act(() => r.current.upload("/home", Array.from({ length: 8 }, (_, i) => file(`${i}.txt`))));
  await waitFor(() => expect(r.current.items.every((a) => a.state === "done")).toBe(true), { timeout: 4000 });
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2), { timeout: 4000 });
}, 10_000);
