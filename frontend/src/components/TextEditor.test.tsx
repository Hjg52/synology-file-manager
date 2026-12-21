import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError, endpoints, putChunk, type ChunkBody, type UploadStatus } from "../api/client";
import { sha256Hex } from "../lib/textFile";
import { TextEditor } from "./TextEditor";

vi.mock("../api/client", async (orig) => ({ ...(await orig<typeof import("../api/client")>()), putChunk: vi.fn() }));

const utf8 = (s: string) => new TextEncoder().encode(s);
const item = { name: "todo.txt", path: "/home/Lists/todo.txt", ref: "ref1", isDir: false, size: 9 };
const status = (state: UploadStatus["state"], error?: UploadStatus["error"]): UploadStatus => ({ id: "up1", name: "", dest: "", size: 0, received: 0, pushed: 0, chunkSize: 8 << 20, state, error });

/** A stand-in for the server: one file, replaced only if the expected version matches. */
let nas: Uint8Array<ArrayBuffer>;
let sent: Uint8Array<ArrayBuffer>;
let expected: string | undefined;

beforeEach(() => {
  nas = utf8("buy milk\n");
  sent = utf8("");
  vi.spyOn(endpoints, "session").mockResolvedValue({ authenticated: true });
  vi.spyOn(endpoints, "readFile").mockImplementation(async () => nas.slice());
  vi.spyOn(endpoints, "uploadAbort").mockResolvedValue({ aborted: true });
  vi.spyOn(endpoints, "uploadCreate").mockImplementation(async (b) => ((expected = b.expectSha256), status("receiving")));
  vi.mocked(putChunk).mockImplementation(async (_id: string, _o: number, c: ChunkBody) => ((sent = new Uint8Array(c.data as Uint8Array<ArrayBuffer>)), status("receiving")));
  vi.spyOn(endpoints, "uploadComplete").mockResolvedValue(status("pushing"));
  vi.spyOn(endpoints, "uploadStatus").mockImplementation(async () => {
    if (expected && expected !== (await sha256Hex(nas))) return status("error", { code: "CHANGED", message: "This file was changed on the NAS after you opened it." });
    nas = sent;
    return status("done");
  });
});
afterEach(() => vi.restoreAllMocks());

const nasText = () => new TextDecoder().decode(nas);
async function open() {
  const onClose = vi.fn();
  const onSaved = vi.fn();
  render(<TextEditor item={item} onClose={onClose} onSaved={onSaved} />);
  const box = await screen.findByRole<HTMLTextAreaElement>("textbox");
  return { onClose, onSaved, box, user: userEvent.setup() };
}
const press = (name: string | RegExp) => screen.getByRole("button", { name });

describe("TextEditor", () => {
  it("saves the edited text to the same file, against the version it opened", async () => {
    const { user, box, onSaved } = await open();
    expect(box).toHaveValue("buy milk\n");
    expect(press("Save")).toBeDisabled();
    const before = await sha256Hex(nas);
    await user.type(box, "eggs");
    await user.click(press("Save"));
    await screen.findByText("Saved");
    expect(nasText()).toBe("buy milk\neggs");
    expect(endpoints.uploadCreate).toHaveBeenCalledWith({ dest: "/home/Lists", name: "todo.txt", size: 13, overwrite: true, resume: false, expectSha256: before });
    expect(onSaved).toHaveBeenCalledOnce();
    expect(press("Save")).toBeDisabled();
    // A second save builds on the first, not on the version first opened.
    await user.type(box, "!{Control>}s{/Control}");
    await waitFor(() => expect(nasText()).toBe("buy milk\neggs!"));
  });

  it("asks before replacing a file that changed on the NAS, and can keep editing", async () => {
    const { user, box } = await open();
    nas = utf8("someone else\n");
    await user.type(box, "eggs");
    await user.click(press("Save"));
    await screen.findByRole("dialog", { name: "This file changed on the NAS" });
    expect(nasText()).toBe("someone else\n");
    await user.click(press("Keep editing"));
    expect(box).toHaveValue("buy milk\neggs");
    expect(nasText()).toBe("someone else\n");

    await user.click(press("Save"));
    await user.click(await screen.findByRole("button", { name: "Replace with mine" }));
    await screen.findByText("Saved");
    expect(nasText()).toBe("buy milk\neggs");
  });

  it("can load the newer NAS version instead", async () => {
    const { user, box } = await open();
    nas = utf8("someone else\n");
    await user.type(box, "eggs");
    await user.click(press("Save"));
    await user.click(await screen.findByRole("button", { name: "Load NAS version" }));
    await waitFor(() => expect(screen.getByRole("textbox")).toHaveValue("someone else\n"));
    expect(nasText()).toBe("someone else\n");
  });

  it("closes at once when nothing changed, and asks when something did", async () => {
    const { user, box, onClose } = await open();
    await user.type(box, "x");
    await user.keyboard("{Escape}");
    expect(onClose).not.toHaveBeenCalled();
    await user.click(await screen.findByRole("button", { name: "Keep editing" }));
    expect(box).toHaveValue("buy milk\nx");
    await user.type(box, "{Backspace}");
    await user.click(press("Close editor"));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("keeps the text when saving fails", async () => {
    const { user, box } = await open();
    vi.mocked(endpoints.uploadCreate).mockRejectedValueOnce(new ApiError("FORBIDDEN", "You don't have permission to access this item.", 403));
    await user.type(box, "eggs");
    await user.click(press("Save"));
    expect(await screen.findByRole("alert")).toHaveTextContent("You don't have permission");
    expect(box).toHaveValue("buy milk\neggs");
    expect(press("Save")).toBeEnabled();
  });

  it("doesn't throw the text away when the session has ended", async () => {
    const { user, box } = await open();
    await user.type(box, "eggs");
    vi.mocked(endpoints.session).mockResolvedValue({ authenticated: false, expired: true });
    await user.click(press("Save"));
    expect(await screen.findByRole("alert")).toHaveTextContent(/signed out/);
    expect(endpoints.uploadCreate).not.toHaveBeenCalled();
    expect(box).toHaveValue("buy milk\neggs");
  });

  it("explains why a file can't be edited", async () => {
    nas = new Uint8Array([0x63, 0xe9]);
    render(<TextEditor item={item} onClose={() => undefined} onSaved={() => undefined} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(/UTF-8/);
    expect(screen.queryByRole("textbox")).toBeNull();
  });
});
