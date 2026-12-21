import { Component, lazy, Suspense, useCallback, useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, Download, Loader2, Pause, Play, Repeat, WrapText, X } from "lucide-react";
import { endpoints, type FileItem } from "../api/client";
import { ext, mediaKind, type MediaKind } from "../lib/media";
import { AudioPlayer } from "./AudioPlayer";
import type { DocProps } from "./docs/shared";
import { pulse, rubberBand } from "../lib/motion";
import { IconSwap } from "./motion";

const SLIDE_MS = 5000;
const TEXT_MAX = 512 * 1024;
const PdfView = lazy(() => import("./PdfView"));
const HeicView = lazy(() => import("./docs/HeicView"));
/** Document readers, each loaded only when such a file is opened (TD-042). */
const DOC_VIEWS: Partial<Record<MediaKind, ComponentType<DocProps>>> = {
  markdown: lazy(() => import("./docs/MarkdownView")),
  csv: lazy(() => import("./docs/CsvView")),
  docx: lazy(() => import("./docs/WordView")),
  xlsx: lazy(() => import("./docs/SheetView")),
  pptx: lazy(() => import("./docs/SlidesView")),
  epub: lazy(() => import("./docs/BookView")),
  zip: lazy(() => import("./docs/ZipView")),
};

/**
 * Full-screen viewer for pictures, video, audio, documents, books and zips in the current folder.
 * - Previous/next (arrows, swipe) wrap around the folder.
 * - Loop repeats the current video or song.
 * - Slideshow advances through every picture and video, looping back to the start.
 * - Songs play one after another (the folder's audio files are the playlist).
 * Media streams from the NAS through /api/files/stream (seekable), never
 * downloaded in full first.
 */
export function Viewer({ items, startPath, onClose }: { items: FileItem[]; startPath: string; onClose: () => void }) {
  const [index, setIndex] = useState(() => Math.max(0, items.findIndex((i) => i.path === startPath)));
  const [loop, setLoop] = useState(() => localStorage.getItem("viewer.loop") === "1");
  const [slideshow, setSlideshow] = useState(false);
  const [loading, setLoading] = useState(true);
  /** Why it can't be shown; an empty string when there is nothing specific to say. */
  const [failure, setFailure] = useState<string | null>(null);
  const failed = failure !== null;
  const fail = (message = "") => setFailure(message);
  /** Pictures DSM has no preview of, decoded here instead. */
  const [undrawn, setUndrawn] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const touchX = useRef<number | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  /** Which way the last step went, so the next picture is revealed from that side. */
  const [from, setFrom] = useState<"left" | "right" | "center">("center");

  const item = items[index]!;
  const kind = mediaKind(item.name, item.isDir);
  const count = items.length;

  useEffect(() => localStorage.setItem("viewer.loop", loop ? "1" : "0"), [loop]);
  useEffect(() => {
    setLoading(true);
    setFailure(null);
  }, [item.path]);

  const go = useCallback(
    (delta: number) => {
      setFrom(delta > 0 ? "right" : "left");
      setIndex((i) => (i + delta + count) % count);
    },
    [count],
  );

  // The picture follows the finger, so a swipe responds before it is finished.
  // With nothing to swipe to it stretches like a rubber band instead. Styles
  // are set directly: a re-render per touch event would drop frames on phones.
  const picture = kind === "image" || kind === "image-thumb";
  const drag = (dx: number) => {
    if (picture && stage.current) {
      stage.current.style.transition = "none";
      stage.current.style.translate = `${count > 1 ? dx : rubberBand(dx, stage.current.clientWidth / 2)}px 0`;
    }
  };
  const release = (spring: boolean) => {
    if (!stage.current) return;
    stage.current.style.transition = spring ? "translate var(--dur-move) var(--ease-spring)" : "none";
    stage.current.style.translate = "";
  };

  // Slideshow timer for pictures; videos advance when they end. Documents never auto-advance.
  useEffect(() => {
    if (!slideshow || count < 2 || (kind !== "image" && kind !== "image-thumb") || loading) return;
    const t = setTimeout(() => go(1), SLIDE_MS);
    return () => clearTimeout(t);
  }, [slideshow, index, kind, loading, go, count]);

  // Preload the next picture so slideshows don't flash.
  useEffect(() => {
    const next = items[(index + 1) % count];
    if (!next) return;
    const k = mediaKind(next.name, next.isDir);
    if (k === "image") new Image().src = endpoints.streamUrl(next.ref);
    if (k === "image-thumb") new Image().src = endpoints.thumbUrl(next.ref, "large", next.modifiedAt);
  }, [index, items, count]);

  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      // Sliders and menus inside the viewer use the arrow and letter keys themselves.
      if (e.key !== "Escape" && (e.target as Element | null)?.closest?.("input, select")) return;
      if (e.key === "Escape") onClose();
      else if (kind === "epub" && e.key.startsWith("Arrow")) return; // turns the book's pages
      else if (e.key === "ArrowRight") go(1);
      else if (e.key === "ArrowLeft") go(-1);
      else if (e.key.toLowerCase() === "l") setLoop((v) => !v);
      else if (e.key.toLowerCase() === "s") setSlideshow((v) => !v);
      else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    window.addEventListener("keydown", onKey, true);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.body.style.overflow = overflow;
      prev?.focus();
    };
  }, [go, onClose, kind]);

  const tracks = items.filter((it) => mediaKind(it.name, it.isDir) === "audio");
  const DocView = kind && DOC_VIEWS[kind];
  const heic = kind === "image-thumb" && /^hei[cf]$/.test(ext(item.name));
  const src = kind === "image-thumb" ? endpoints.thumbUrl(item.ref, "large", item.modifiedAt) : endpoints.streamUrl(item.ref);
  const btn = "press inline-flex h-9 items-center justify-center gap-1.5 pointer-coarse:h-11 pointer-coarse:min-w-11 rounded-lg px-2.5 text-[13px] text-white/85 hover:bg-white/10 hover:text-white";
  const on = "bg-white/15 text-white";

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={`Viewing ${item.name}`}
      tabIndex={-1}
      className="fade-in fixed inset-0 z-[60] flex flex-col bg-[#0a0d0f] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] pt-[env(safe-area-inset-top)] text-white outline-none"
      onTouchStart={(e) => {
        // Wide tables, sliders and books use sideways movement themselves.
        touchX.current = (e.target as Element).closest("[data-own-swipe]") ? null : (e.touches[0]?.clientX ?? null);
      }}
      onTouchMove={(e) => {
        const x = e.touches[0]?.clientX;
        if (touchX.current !== null && x !== undefined && e.touches.length === 1) drag(x - touchX.current);
      }}
      onTouchCancel={() => {
        touchX.current = null;
        release(true);
      }}
      onTouchEnd={(e) => {
        const start = touchX.current;
        const end = e.changedTouches[0]?.clientX;
        touchX.current = null;
        const step = start !== null && end !== undefined && Math.abs(end - start) >= 50;
        release(!step || count < 2);
        if (!step || count < 2) return;
        go(end < start ? 1 : -1);
      }}
    >
      <header className="flex h-14 shrink-0 items-center gap-2 px-3 md:px-4">
        <button className={btn} onClick={onClose} aria-label="Close viewer" title="Close (Esc)">
          <X size={18} />
        </button>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">{item.name}</p>
          <p className="tabular text-xs text-white/50">
            {index + 1} of {count}
          </p>
        </div>
        <button className={`${btn} ${loop ? on : ""}`} aria-pressed={loop} onClick={(e) => (pulse(e.currentTarget), setLoop((v) => !v))} title="Loop the current video or song (L)">
          <Repeat size={16} />
          <span className="hidden sm:inline">Loop</span>
        </button>
        {count > 1 && (
          <button className={`${btn} ${slideshow ? on : ""}`} aria-pressed={slideshow} onClick={(e) => (pulse(e.currentTarget), setSlideshow((v) => !v))} title="Play everything in this folder, on repeat (S)">
            <IconSwap show={slideshow ? "pause" : "play"} icons={{ pause: <Pause size={16} />, play: <Play size={16} /> }} />
            <span className="hidden sm:inline">Slideshow</span>
          </button>
        )}
        <a className={btn} href={endpoints.downloadUrl(item.ref)} title="Download">
          <Download size={16} />
          <span className="hidden sm:inline">Download</span>
        </a>
      </header>

      <div ref={stage} data-stage className="relative flex min-h-0 flex-1 items-center justify-center px-2 pb-4 md:px-16">
        {loading && !failed && kind !== "audio" && (
          <Loader2 size={28} className="absolute animate-spin text-white/50" aria-label="Loading" />
        )}
        {failed ? (
          <div className="max-w-sm text-center" role="alert">
            <p className="font-medium">{kind === "video" ? "This video can't play in your browser" : "This file can't be shown"}</p>
            <p className="mt-1 text-sm text-white/60">
              {kind === "video" ? "Browsers play MP4 (H.264) and WebM best. Download it to watch in another app." : `${failure ? `${failure} ` : ""}Download it to open it in another app.`}
            </p>
            <a href={endpoints.downloadUrl(item.ref)} className="mt-4 inline-flex h-9 items-center gap-2 rounded-lg bg-white/15 px-3.5 text-sm hover:bg-white/25">
              <Download size={15} /> Download
            </a>
          </div>
        ) : kind === "video" ? (
          <video
            key={item.path}
            src={src}
            controls
            autoPlay
            playsInline
            loop={loop}
            preload="metadata"
            poster={endpoints.thumbUrl(item.ref, "large", item.modifiedAt)}
            className="max-h-full max-w-full rounded-md bg-black"
            onLoadedData={() => setLoading(false)}
            onError={() => fail()}
            onEnded={() => slideshow && !loop && count > 1 && go(1)}
          />
        ) : kind === "audio" ? (
          <AudioPlayer tracks={tracks} item={item} loop={loop} onLoop={() => setLoop((v) => !v)} wrap={slideshow} onPick={(t) => setIndex(items.indexOf(t))} onError={() => fail()} />
        ) : DocView ? (
          <Contain key={item.path} onError={() => fail()}>
            <Suspense fallback={null}>
              <DocView item={item} onReady={() => setLoading(false)} onError={fail} />
            </Suspense>
          </Contain>
        ) : kind === "pdf" ? (
          <Suspense fallback={null}>
            <PdfView key={item.path} fileRef={item.ref} onReady={() => setLoading(false)} onError={() => fail()} />
          </Suspense>
        ) : kind === "text" ? (
          <TextView key={item.path} fileRef={item.ref} onReady={() => setLoading(false)} onError={() => fail()} />
        ) : heic && undrawn === item.path ? (
          <Suspense fallback={null}>
            <HeicView key={item.path} item={item} onReady={() => setLoading(false)} onError={fail} />
          </Suspense>
        ) : (
          <img
            key={item.path}
            src={src}
            alt={item.name}
            className={`max-h-full max-w-full select-none object-contain ${loading ? "opacity-0" : `reveal-${from}`}`}
            draggable={false}
            onLoad={() => setLoading(false)}
            onError={() => (heic ? setUndrawn(item.path) : fail())}
          />
        )}

        {count > 1 && (
          <>
            <button
              className="press absolute left-2 top-1/2 hidden h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20 md:inline-flex"
              onClick={() => go(-1)}
              aria-label="Previous"
              title="Previous (←)"
            >
              <ChevronLeft size={22} />
            </button>
            <button
              className="press absolute right-2 top-1/2 hidden h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20 md:inline-flex"
              onClick={() => go(1)}
              aria-label="Next"
              title="Next (→)"
            >
              <ChevronRight size={22} />
            </button>
          </>
        )}
      </div>
    </div>
  );
}

/** A document that breaks its reader shows the usual message instead of taking the app down. */
class Contain extends Component<{ onError: () => void; children: ReactNode }, { broken: boolean }> {
  override state = { broken: false };
  static getDerivedStateFromError() {
    return { broken: true };
  }
  override componentDidCatch() {
    this.props.onError();
  }
  override render() {
    return this.state.broken ? null : this.props.children;
  }
}

/** Plain-text preview: the first 512 KB, shown as text (never parsed as HTML or Markdown). */
function TextView({ fileRef, onReady, onError }: { fileRef: string; onReady: () => void; onError: () => void }) {
  const [data, setData] = useState<{ text: string; truncated: boolean } | null>(null);
  const [wrap, setWrap] = useState(true);
  useEffect(() => {
    const ctl = new AbortController();
    endpoints.readText(fileRef, TEXT_MAX, ctl.signal).then(
      (d) => {
        setData(d);
        onReady();
      },
      (e: unknown) => (e as Error).name !== "AbortError" && onError(),
    );
    return () => ctl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileRef]);
  if (!data) return null;
  return (
    <div className="relative flex h-full w-full max-w-5xl flex-col">
      <button
        className={`absolute right-5 top-2 z-10 inline-flex h-8 items-center gap-1.5 rounded-lg bg-black/60 px-2.5 text-xs ${wrap ? "text-white" : "text-white/70"} hover:bg-black/80`}
        aria-pressed={wrap}
        onClick={() => setWrap((w) => !w)}
      >
        <WrapText size={14} /> Wrap
      </button>
      <pre
        tabIndex={0}
        className={`min-h-0 flex-1 overflow-auto rounded-md bg-[#15191c] p-4 pt-11 font-mono text-[12.5px] leading-relaxed text-white/90 ${wrap ? "whitespace-pre-wrap break-words" : "whitespace-pre"}`}
      >
        {data.text}
      </pre>
      {data.truncated && <p className="mt-2 text-center text-xs text-white/50">Showing the first 512 KB. Download the file to see all of it.</p>}
    </div>
  );
}
