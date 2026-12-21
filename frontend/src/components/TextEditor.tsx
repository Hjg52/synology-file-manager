import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, WrapText, X } from "lucide-react";
import { ApiError, endpoints, type FileItem } from "../api/client";
import { EDIT_MAX_BYTES, encodeText, openText, saveText, type OpenedText } from "../lib/textFile";
import { Modal } from "./Dialogs";
import { Button, Notice } from "./ui";

/** While someone types, tell the server at most this often, so the idle timeout doesn't sign them out mid-edit. */
const KEEP_ALIVE_MS = 60_000;

type Ask = { type: "close" } | { type: "changed"; message: string };
const messageOf = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong. Try again.");

/**
 * Full-screen plain text editor (TD-039). Nothing is written until Save, and a
 * save is refused if the file changed on the NAS since it was opened; the
 * person then chooses which version to keep. Text stays in memory only: no
 * drafts in browser storage.
 */
export function TextEditor({ item, onClose, onSaved }: { item: FileItem; onClose: () => void; onSaved: () => void }) {
  const [file, setFile] = useState<OpenedText | null>(null);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedOnce, setSavedOnce] = useState(false);
  const [wrap, setWrap] = useState(true);
  const [ask, setAsk] = useState<Ask | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const lastPing = useRef(Date.now());

  const dirty = file !== null && text !== file.text;

  const load = useCallback(
    async (signal?: AbortSignal) => {
      setError(null);
      try {
        const f = await openText(item.ref, signal);
        if (signal?.aborted) return;
        setFile(f);
        setText(f.text);
      } catch (e) {
        if (!signal?.aborted) setError(messageOf(e));
      }
    },
    [item.ref],
  );
  useEffect(() => {
    const ctl = new AbortController();
    void load(ctl.signal);
    return () => ctl.abort();
  }, [load]);

  const opened = file !== null;
  useEffect(() => {
    if (!opened) return;
    box.current?.focus();
    box.current?.setSelectionRange(0, 0);
  }, [opened]);

  /** Returns true once the text is on the NAS. */
  const save = async (replaceAnyway = false): Promise<boolean> => {
    if (!file || saving) return false;
    setAsk(null);
    setError(null);
    const bytes = encodeText(text, file);
    if (bytes.length > EDIT_MAX_BYTES) {
      setError("This text is now over 1 MB, which is too large to save here.");
      return false;
    }
    setSaving(true);
    try {
      // Asked first because an ended session would otherwise replace the page
      // with the sign-in screen, and the unsaved text with it.
      if (!(await endpoints.session()).authenticated) {
        setError("You've been signed out, so this can't be saved. Copy your text first, then close the editor and sign in again.");
        return false;
      }
      lastPing.current = Date.now();
      const sha256 = await saveText(item.path, bytes, replaceAnyway ? undefined : file.sha256);
      // Typing may have gone on meanwhile: what was sent is the new baseline.
      setFile({ ...file, text, sha256, mixedEol: false });
      setSavedOnce(true);
      onSaved();
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.code === "CHANGED") setAsk({ type: "changed", message: e.message });
      else setError(messageOf(e));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const requestClose = () => {
    if (saving) return;
    if (dirty) setAsk({ type: "close" });
    else onClose();
  };

  // The window listener is added once and always calls the newest handlers.
  const keys = useRef<(e: KeyboardEvent) => void>(() => undefined);
  keys.current = (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "s") {
      e.preventDefault();
      if (dirty && !ask) void save();
    } else if (e.key === "Escape" && !ask) {
      // With a question open, Escape belongs to that dialog.
      e.preventDefault();
      e.stopImmediatePropagation();
      requestClose();
    }
  };
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    const onKey = (e: KeyboardEvent) => keys.current(e);
    window.addEventListener("keydown", onKey, true);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.body.style.overflow = overflow;
      prev?.focus?.();
    };
  }, []);

  // Closing or reloading the tab with unsaved text: let the browser ask.
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  // An on-screen keyboard covers the page instead of shrinking it (iOS), so
  // follow the visible part: Save and the line being typed stay in view.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const fit = () => {
      if (!root.current) return;
      root.current.style.height = `${vv.height}px`;
      root.current.style.top = `${vv.offsetTop}px`;
    };
    fit();
    vv.addEventListener("resize", fit);
    vv.addEventListener("scroll", fit);
    return () => {
      vv.removeEventListener("resize", fit);
      vv.removeEventListener("scroll", fit);
    };
  }, []);

  const onType = (value: string) => {
    setText(value);
    if (Date.now() - lastPing.current > KEEP_ALIVE_MS) {
      lastPing.current = Date.now();
      void endpoints.session().catch(() => undefined);
    }
  };

  const state = saving ? "Saving…" : dirty ? "Unsaved changes" : savedOnce ? "Saved" : "";

  return (
    <>
      <div
        ref={root}
        role="dialog"
        aria-modal="true"
        aria-label={`Editing ${item.name}`}
        className="fixed inset-x-0 top-0 z-[60] flex h-dvh flex-col bg-bg pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] pt-[env(safe-area-inset-top)]"
      >
        <header className="flex h-14 shrink-0 items-center gap-2 border-b border-line bg-surface px-3 md:px-4">
          <Button variant="ghost" onClick={requestClose} disabled={saving} aria-label="Close editor" title="Close (Esc)" className="px-2.5">
            <X size={18} />
          </Button>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium text-ink">{item.name}</p>
            <p className="text-xs text-ink-3" role="status">
              {state}
            </p>
          </div>
          <Button variant="ghost" aria-pressed={wrap} aria-label="Wrap long lines" title="Wrap long lines" onClick={() => setWrap((w) => !w)} className={`px-2.5 ${wrap ? "bg-surface-2 text-ink" : ""}`}>
            <WrapText size={16} />
            <span className="hidden sm:inline">Wrap</span>
          </Button>
          <Button variant="primary" disabled={!dirty} loading={saving} onClick={() => void save()} title="Save (Ctrl+S or ⌘S)">
            Save
          </Button>
        </header>

        {error && (
          <div className="shrink-0 px-3 pt-3 md:px-4">
            <Notice tone="danger" title={file ? "Not saved" : "This file can't be edited here"}>
              {error}
            </Notice>
          </div>
        )}
        {file?.mixedEol && (
          <p className="shrink-0 px-3 pt-3 text-xs text-ink-2 md:px-4">This file mixes Windows and Unix line endings. Saving makes them all the same.</p>
        )}

        {file ? (
          <textarea
            ref={box}
            value={text}
            onChange={(e) => onType(e.target.value)}
            aria-label={`Contents of ${item.name}`}
            wrap={wrap ? "soft" : "off"}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            // The box fills the screen and the caret shows focus; a ring would only show as a stray line.
            style={{ outline: "none" }}
            className="min-h-0 w-full flex-1 resize-none overflow-auto bg-bg p-4 font-mono text-[13px] leading-relaxed text-ink"
          />
        ) : (
          !error && (
            <div className="flex flex-1 items-center justify-center">
              <Loader2 size={28} className="animate-spin text-ink-3" aria-label="Loading" />
            </div>
          )
        )}
      </div>

      {ask?.type === "close" && (
        <Modal
          title="Save your changes?"
          onClose={() => setAsk(null)}
          footer={
            <>
              <Button onClick={() => setAsk(null)}>Keep editing</Button>
              <Button variant="danger" onClick={onClose}>
                Discard
              </Button>
              <Button variant="primary" onClick={() => void save().then((ok) => ok && onClose())}>
                Save
              </Button>
            </>
          }
        >
          <p className="text-sm text-ink-2">Your changes to this file haven't been saved to the NAS.</p>
        </Modal>
      )}
      {ask?.type === "changed" && (
        <Modal
          title="This file changed on the NAS"
          onClose={() => setAsk(null)}
          footer={
            <div className="flex flex-wrap justify-end gap-2">
              <Button onClick={() => setAsk(null)}>Keep editing</Button>
              <Button
                onClick={() => {
                  setAsk(null);
                  void load();
                }}
              >
                Load NAS version
              </Button>
              <Button variant="danger" onClick={() => void save(true)}>
                Replace with mine
              </Button>
            </div>
          }
        >
          <p className="text-sm text-ink-2">{ask.message} Nothing has been saved yet.</p>
          <p className="mt-2 text-sm text-ink-2">Loading the NAS version discards your changes. Replacing it discards what is there now.</p>
        </Modal>
      )}
    </>
  );
}
