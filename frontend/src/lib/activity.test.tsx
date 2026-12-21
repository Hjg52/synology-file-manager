import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError, endpoints, type UploadStatus } from "../api/client";
import { ActivityProvider, useActivity } from "./activity";

const status = (state: UploadStatus["state"]): UploadStatus => ({ id: "u1", name: "x", dest: "/home", size: 0, received: 0, pushed: 0, chunkSize: 8, doneChunks: [], state });
// Empty files: the whole flow runs without sending chunks.
const file = (name: string) => new File([], name);

const setup = () => {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={new QueryClient()}>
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

  act(() => item(r, "old.txt").retry!());
  await waitFor(() => expect(vi.mocked(endpoints.uploadCreate).mock.lastCall![0]).toMatchObject({ name: "old.txt", overwrite: true }));
});

it("offers no Replace when a folder has that name", async () => {
  vi.spyOn(endpoints, "uploadCheck").mockResolvedValue({ existing: ["folder"] });
  const r = setup();
  act(() => r.current.upload("/home", [file("Notes")]));
  await waitFor(() => expect(item(r, "Notes").state).toBe("error"));
  expect(item(r, "Notes").retry).toBeUndefined();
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
