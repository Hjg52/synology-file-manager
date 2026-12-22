import { Component, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode, type Ref } from "react";
import { ChevronLeft, ChevronRight, Download, Loader2, Pause, Pencil, Play, Repeat, VolumeX, WrapText, X, ZoomOut } from "lucide-react";
import { endpoints, type FileItem } from "../api/client";
import { ext, mediaKind, type MediaKind } from "../lib/media";
import { AudioPlayer } from "./AudioPlayer";
import type { DocProps } from "./docs/shared";
import { pulse, rubberBand } from "../lib/motion";
import { IconSwap } from "./motion";
import { attachZoom, type Zoom } from "../lib/zoom";
import { keepScreenOn } from "../lib/wakeLock";
import { canEdit } from "../lib/textFile";

const SLIDE_MS = 5000;
/** A slideshow keeps the current slide up to this much longer while the next picture is still loading. */
const WAIT_NEXT_MS = 10_000;
/** Load the next video once the playing one has this many seconds left, so they don't compete for the NAS. */
const PRELOAD_NEXT_S = 20;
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
 * - `show`: a slideshow of just the items picked in the list. It starts by
 *   itself, and Loop then means the whole slideshow, not one video.
 * - Pictures and videos can be pinch-zoomed; the page around them can't (lib/zoom.ts).
 * - The next picture (and, in a slideshow, the next video) is loaded and ready
 *   behind the current one. The same element is then shown, not a second copy:
 *   nothing is cached for privacy, so a copy would be fetched all over again.
 * - Songs play one after another (the folder's audio files are the playlist).
 * Media streams from the NAS through /api/files/stream (seekable), never
 * downloaded in full first.
 */
export function Viewer({ items, startPath, show, onClose, onEdit }: { items: FileItem[]; startPath: string; show?: { loop: boolean }; onClose: () => void; onEdit?: (item: FileItem) => void }) {
  const [index, setIndex] = useState(() => Math.max(0, items.findIndex((i) => i.path === startPath)));
  const [loop, setLoop] = useState(() => (show ? show.loop : localStorage.getItem("viewer.loop") === "1"));
  const [slideshow, setSlideshow] = useState(Boolean(show));
  /**
   * By path, for the item on screen and the one made ready behind it: `null`
   * when it can be shown, or why it can't (empty when there is nothing
   * specific to say). Not there: still loading.
   */
  const [status, setStatus] = useState<Record<string, string | null>>({});
  const mark = useCallback((path: string, s: string | null) => setStatus((m) => (path in m && m[path] === s ? m : { ...m, [path]: s })), []);
  const dialogRef = useRef<HTMLDivElement>(null);
  const touchX = useRef<number | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  /** Which way the last step went, so the next picture is revealed from that side.
   *  Null in a slideshow, which swaps instead. Kept with the step, so starting or
   *  ending the slideshow doesn't animate the picture already on screen. */
  const [from, setFrom] = useState<"left" | "right" | "center" | null>(show ? null : "center");
  const imgRef = useRef<HTMLImageElement>(null);
  /** Two players take turns: one plays while the other gets the next video ready. */
  const players = [useRef<HTMLVideoElement>(null), useRef<HTMLVideoElement>(null)] as const;
  /** The file each player holds. */
  const held = useRef<[string | null, string | null]>([null, null]);
  const [front, setFront] = useState<0 | 1>(0);
  const frontRef = useRef<0 | 1>(0);
  const video = () => players[frontRef.current].current;
  const zoom = useRef<Zoom | null>(null);
  const [scale, setScale] = useState(1);
  const [playing, setPlaying] = useState(false);
  /** The browser refused to start a video with sound, so it plays without. */
  const [silenced, setSilenced] = useState(false);

  const item = items[index]!;
  const kind = mediaKind(item.name, item.isDir);
  const count = items.length;
  const isPicture = kind === "image" || kind === "image-thumb";
  const isShow = Boolean(show);
  const videos = items.filter((i) => mediaKind(i.name, i.isDir) === "video").length;
  const loading = !(item.path in status);
  const failure = status[item.path] ?? null;
  const failed = failure !== null;
  const ready = () => mark(item.path, null);
  const fail = (message = "") => mark(item.path, message);
  const zoomed = scale > 1;

  useEffect(() => {
    if (!isShow) localStorage.setItem("viewer.loop", loop ? "1" : "0");
  }, [loop, isShow]);

  /** What comes next, unless this is the end of a slideshow that doesn't repeat. */
  const next = count > 1 && !(isShow && !loop && index === count - 1) ? items[(index + 1) % count]! : null;
  const nextKind = next && mediaKind(next.name, next.isDir);
  const nextPicture = nextKind === "image" || nextKind === "image-thumb" ? next : null;
  // The playing video is nearly over (by path, so it is never left over from another one).
  const [ending, setEnding] = useState<string | null>(null);
  const nextVideo = slideshow && nextKind === "video" && !loading && (kind !== "video" || failed || ending === item.path) ? next : null;
  const nextReady = !nextPicture || nextPicture.path in status;
  // Anything no longer on screen or next in line has to load again when it returns.
  const nextMedia = nextPicture?.path ?? (nextKind === "video" ? next!.path : null);
  useEffect(() => setStatus((m) => Object.fromEntries(Object.entries(m).filter(([p]) => p === item.path || p === nextMedia))), [item.path, nextMedia]);

  const go = useCallback(
    (delta: number) => {
      zoom.current?.reset(); // the element may stay in the page, as the next one again
      setFrom(slideshow ? null : delta > 0 ? "right" : "left");
      setIndex((i) => (i + delta + count) % count);
    },
    [count, slideshow],
  );

  // The picture follows the finger, so a swipe responds before it is finished.
  // With nothing to swipe to it stretches like a rubber band instead. Styles
  // are set directly: a re-render per touch event would drop frames on phones.
  const drag = (dx: number) => {
    if (isPicture && stage.current) {
      stage.current.style.transition = "none";
      stage.current.style.translate = `${count > 1 ? dx : rubberBand(dx, stage.current.clientWidth / 2)}px 0`;
    }
  };
  const release = (spring: boolean) => {
    if (!stage.current) return;
    stage.current.style.transition = spring ? "translate var(--dur-move) var(--ease-spring)" : "none";
    stage.current.style.translate = "";
  };

  /** Next slide. A picked slideshow without Loop stops on its last item. */
  const advance = useCallback(() => {
    if (isShow && !loop && index === count - 1) setSlideshow(false);
    else if (count > 1) go(1);
  }, [isShow, loop, index, count, go]);

  // Slideshow timer for pictures; videos advance when they end. Documents never
  // auto-advance. A picture being looked at closely stays until it is zoomed
  // back out, and a file that can't be shown is passed over, not waited on.
  const [due, setDue] = useState(false);
  useEffect(() => {
    if (!slideshow || count < 2 || !(failed || (isPicture && !loading && !zoomed))) return;
    const t = setTimeout(() => setDue(true), SLIDE_MS);
    return () => clearTimeout(t);
  }, [slideshow, isPicture, loading, failed, zoomed, item.path, count]);
  // Its time is up: move on as soon as the next one can be shown straight away.
  useEffect(() => {
    if (!due) return;
    const move = () => {
      setDue(false);
      advance();
    };
    if (!slideshow || zoomed) return setDue(false);
    if (nextReady) return move();
    const t = setTimeout(move, WAIT_NEXT_MS);
    return () => clearTimeout(t);
  }, [due, slideshow, zoomed, nextReady, advance]);
  // Moved on by hand meanwhile: the new item gets its own full time.
  useEffect(() => () => (setDue(false), setEnding(null)), [item.path]);

  const toggleSlideshow = useCallback(() => {
    players.forEach((p) => unlockSound(p.current));
    if (!slideshow) {
      const v = kind === "video" ? video() : null;
      // Play again after the end starts from the first item.
      if (isShow && !loop && index === count - 1 && (!v || v.ended)) setIndex(0);
      // A video that ended or is paused would otherwise never move on.
      else if (v?.ended) go(1);
      else if (v?.paused) togglePlay(v);
    }
    setSlideshow(!slideshow);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slideshow, isShow, loop, index, count, kind, go]);

  useEffect(() => (slideshow ? keepScreenOn() : undefined), [slideshow]);

  // Runs inside the tap that opened the viewer (see unlockSound).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => players.forEach((p) => unlockSound(p.current)), []);

  const load = (slot: 0 | 1, file: FileItem) => {
    const v = players[slot].current!;
    held.current[slot] = file.path;
    v.poster = endpoints.thumbUrl(file.ref, "large", file.modifiedAt);
    v.src = endpoints.streamUrl(file.ref);
  };
  /** Stops the transfer from the NAS as well as the playback. */
  const unload = (slot: 0 | 1) => {
    const v = players[slot].current;
    const path = held.current[slot];
    if (!v || path === null) return;
    held.current[slot] = null;
    setStatus(({ [path]: _gone, ...rest }) => rest); // it has to load again next time
    v.pause();
    v.removeAttribute("src");
    v.removeAttribute("poster");
    v.load();
  };

  // The players are reused for every video: phones only allow sound from a player
  // that was started by a tap, and a slideshow starts its later videos by itself.
  // Only a change of file restarts one. `ref` is new on every folder refresh.
  // A layout effect, so a video that is ready is on screen in the same frame.
  useLayoutEffect(() => {
    if (kind !== "video") return;
    const before = players[frontRef.current].current!;
    const waiting = held.current.indexOf(item.path);
    const slot = (waiting < 0 ? frontRef.current : waiting) as 0 | 1;
    if (waiting < 0) load(slot, item);
    const v = players[slot].current!;
    if (v !== before) {
      // The sound settings chosen on the last video carry over.
      v.volume = before.volume;
      v.muted = before.muted;
    }
    frontRef.current = slot;
    setFront(slot);
    let current = true;
    v.play().catch((e: unknown) => {
      if (!current || (e as Error).name !== "NotAllowedError" || v.muted) return;
      v.muted = true;
      setSilenced(true);
      v.play().catch(() => undefined); // still refused (low power mode): the play button is there
    });
    return () => {
      current = false;
      unload(slot);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.path, kind]);

  // The next video of a slideshow waits, loaded, in the other player.
  useEffect(() => {
    const spare = (kind === "video" || !players[1].current ? 1 - frontRef.current : frontRef.current) as 0 | 1;
    if (!nextVideo || !players[spare].current || held.current.includes(nextVideo.path)) return;
    unload(spare);
    load(spare, nextVideo);
    const v = players[spare].current!;
    v.preload = "auto";
    v.load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nextVideo?.path, item.path]);
  // It isn't next any more (skipped, or the slideshow stopped): let it go.
  useEffect(() => {
    for (const slot of [0, 1] as const) if (held.current[slot] !== null && held.current[slot] !== item.path && held.current[slot] !== nextVideo?.path) unload(slot);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nextVideo?.path, item.path]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => () => [0, 1].forEach((slot) => unload(slot as 0 | 1)), []);

  useEffect(() => {
    const z = attachZoom(stage.current!, () => imgRef.current ?? (video()?.hidden === false ? video() : null), {
      onChange: setScale,
      // A second finger landed: this is a zoom after all, so let go of the swipe.
      onTake: () => {
        touchX.current = null;
        release(false);
      },
    });
    zoom.current = z;
    return () => z.detach();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // The player is reused, so its zoom has to be undone between files.
  useLayoutEffect(() => () => zoom.current?.reset(), [item.path]);

  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = overflow;
      prev?.focus();
    };
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return; // the browser's own shortcuts
      // Sliders and menus inside the viewer use the arrow and letter keys themselves.
      if (e.key !== "Escape" && (e.target as Element | null)?.closest?.("input, select")) return;
      if (e.key === "Escape") onClose();
      else if (kind === "epub" && e.key.startsWith("Arrow")) return; // turns the book's pages
      else if (e.key === "ArrowRight") go(1);
      else if (e.key === "ArrowLeft") go(-1);
      else if (e.key.toLowerCase() === "l") setLoop((v) => !v);
      else if (e.key.toLowerCase() === "s") toggleSlideshow();
      else if (e.key === "+" || e.key === "=") zoom.current?.zoomBy(1.5);
      else if (e.key === "-") zoom.current?.zoomBy(1 / 1.5);
      else if (e.key === "0") zoom.current?.reset();
      else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [go, onClose, toggleSlideshow, kind]);

  const tracks = items.filter((it) => mediaKind(it.name, it.isDir) === "audio");
  const DocView = kind && DOC_VIEWS[kind];
  const btn = "press inline-flex h-9 items-center justify-center gap-1.5 pointer-coarse:h-11 pointer-coarse:min-w-11 rounded-lg px-2.5 text-[13px] text-white/85 hover:bg-white/10 hover:text-white";
  const on = "bg-white/15 text-white";
  const pill = "press inline-flex h-11 min-w-11 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-3 text-[13px] text-white hover:bg-white/15";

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
        <button className={`${btn} ${loop ? on : ""}`} aria-pressed={loop} onClick={(e) => (pulse(e.currentTarget), setLoop((v) => !v))} title={show ? "Start the slideshow again after the last item (L)" : "Loop the current video or song (L)"}>
          <Repeat size={16} />
          <span className="hidden sm:inline">Loop</span>
        </button>
        {count > 1 && (
          <button className={`${btn} ${slideshow ? on : ""}`} aria-pressed={slideshow} onClick={(e) => (pulse(e.currentTarget), toggleSlideshow())} title={show ? "Play or pause the slideshow (S)" : "Play everything in this folder, on repeat (S)"}>
            <IconSwap show={slideshow ? "pause" : "play"} icons={{ pause: <Pause size={16} />, play: <Play size={16} /> }} />
            <span className="hidden sm:inline">Slideshow</span>
          </button>
        )}
        {onEdit && canEdit(item) && (
          <button className={btn} onClick={() => onEdit(item)} title="Edit this file">
            <Pencil size={16} /> Edit
          </button>
        )}
        <a className={btn} href={endpoints.downloadUrl(item.ref)} title="Download">
          <Download size={16} />
          <span className="hidden sm:inline">Download</span>
        </a>
      </header>

      <div ref={stage} data-stage className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden px-2 pb-4 md:px-16">
        {loading && !failed && kind !== "audio" && (
          <Loader2 size={28} className="absolute animate-spin text-white/50" aria-label="Loading" />
        )}
        {failed ? (
          <div className="max-w-sm text-center" role="alert">
            <p className="font-medium">{kind === "video" ? "This video can't play in your browser" : "This file can't be shown"}</p>
            <p className="mt-1 text-sm text-white/60">
              {kind === "video" ? "Browsers play MP4 (H.264) and WebM best. Download it to watch in another app." : `${failure ? `${failure} ` : ""}Download it to open it in another app.`}
            </p>
            <a href={endpoints.downloadUrl(item.ref)} className="press mt-4 inline-flex h-9 items-center gap-2 rounded-lg pointer-coarse:h-11 bg-white/15 px-3.5 text-sm hover:bg-white/25">
              <Download size={15} /> Download
            </a>
          </div>
        ) : kind === "video" || isPicture ? null : kind === "audio" ? (
          <AudioPlayer tracks={tracks} item={item} loop={loop} onLoop={() => setLoop((v) => !v)} wrap={slideshow} onPick={(t) => setIndex(items.indexOf(t))} onError={() => fail()} />
        ) : DocView ? (
          <Contain key={item.path} onError={() => fail()}>
            <Suspense fallback={null}>
              <DocView item={item} onReady={ready} onError={fail} />
            </Suspense>
          </Contain>
        ) : kind === "pdf" ? (
          <Suspense fallback={null}>
            <PdfView key={item.path} fileRef={item.ref} onReady={ready} onError={() => fail()} />
          </Suspense>
        ) : kind === "text" ? (
          <TextView key={item.path} fileRef={item.ref} onReady={ready} onError={() => fail()} />
        ) : null}

        {/* Keyed by file: the picture made ready while the last one was showing is the very one that appears. */}
        {[isPicture && !failed ? item : null, nextPicture !== item ? nextPicture : null].map(
          (p) =>
            p && (
              <Picture
                key={p.path}
                item={p}
                imgRef={p === item ? imgRef : undefined}
                look={p !== item ? "waiting" : loading ? "loading" : from ? `reveal-${from}` : ""}
                onReady={() => mark(p.path, null)}
                onError={(m = "") => mark(p.path, m)}
              />
            ),
        )}

        {([0, 1] as const).slice(0, videos).map((slot) => (
          <video
            key={slot}
            ref={players[slot]}
            hidden={kind !== "video" || failed || slot !== front}
            // Zoomed in, the player's own buttons would be off screen: tap plays and pauses instead.
            controls={!zoomed}
            playsInline
            loop={loop && !isShow}
            preload="metadata"
            // No background colour: Chromium painted it over the picture when zoomed.
            className="max-h-full max-w-full rounded-md"
            onClick={(e) => zoomed && togglePlay(e.currentTarget)}
            onLoadedData={() => held.current[slot] !== null && mark(held.current[slot], null)}
            onError={() => held.current[slot] !== null && mark(held.current[slot], "")}
            onTimeUpdate={(e) => e.currentTarget.duration - e.currentTarget.currentTime < PRELOAD_NEXT_S && setEnding(held.current[slot])}
            onPlay={() => slot === frontRef.current && setPlaying(true)}
            onPause={() => slot === frontRef.current && setPlaying(false)}
            onVolumeChange={(e) => slot === frontRef.current && !e.currentTarget.muted && setSilenced(false)}
            onEnded={() => slideshow && (isShow || !loop) && (nextReady ? advance() : setDue(true))}
          />
        ))}

        {(zoomed || (silenced && kind === "video" && !failed)) && (
          <div className="absolute left-1/2 top-2 z-10 flex -translate-x-1/2 gap-1 rounded-xl bg-black/70 p-1">
            {silenced && kind === "video" && (
              <button className={pill} onClick={() => video() && (video()!.muted = false)}>
                <VolumeX size={16} /> Turn on sound
              </button>
            )}
            {zoomed && kind === "video" && (
              <button className={pill} onClick={() => video() && togglePlay(video()!)} aria-label={playing ? "Pause video" : "Play video"}>
                {playing ? <Pause size={16} /> : <Play size={16} />}
              </button>
            )}
            {zoomed && (
              <button className={pill} onClick={() => zoom.current?.reset()} title="Back to normal size (0)">
                <ZoomOut size={16} /> <span className="tabular">{scale.toFixed(1)}×</span> Reset
              </button>
            )}
          </div>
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

/** One picture, on screen or waiting behind it, loaded and decoded, for its turn. */
function Picture({ item, look, imgRef, onReady, onError }: { item: FileItem; look: string; imgRef?: Ref<HTMLImageElement>; onReady: () => void; onError: (message?: string) => void }) {
  /** DSM has no preview of it: decoded here instead. */
  const [undrawn, setUndrawn] = useState(false);
  const thumb = mediaKind(item.name, item.isDir) === "image-thumb";
  const heic = thumb && /^hei[cf]$/.test(ext(item.name));
  // Transparent rather than hidden, or the browser would put off decoding it until it is shown.
  const cls = look === "waiting" ? "pointer-events-none absolute opacity-0" : look === "loading" ? "opacity-0" : look;
  const alt = look === "waiting" ? "" : item.name;
  if (heic && undrawn) {
    return (
      <Suspense fallback={null}>
        <HeicView item={item} imgRef={imgRef} className={cls} onReady={onReady} onError={onError} />
      </Suspense>
    );
  }
  return (
    <img
      ref={imgRef}
      src={thumb ? endpoints.thumbUrl(item.ref, "large", item.modifiedAt) : endpoints.streamUrl(item.ref)}
      alt={alt}
      className={`max-h-full max-w-full select-none object-contain ${cls}`}
      draggable={false}
      onLoad={(e) => {
        const img = e.currentTarget;
        if (img.decode) void img.decode().then(onReady, onReady);
        else onReady();
      }}
      onError={() => (heic ? setUndrawn(true) : onError())}
    />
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

const togglePlay = (v: HTMLVideoElement) => void (v.paused ? v.play().catch(() => undefined) : v.pause());

/**
 * Phones only let a player make sound once it has been started by a tap.
 * Asking it to play during the tap that starts a slideshow counts, even with
 * nothing loaded yet, so the videos later on can start by themselves.
 */
function unlockSound(v: HTMLVideoElement | null) {
  if (v && !v.getAttribute("src")) v.play().catch(() => undefined);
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
        className={`press absolute right-5 top-2 z-10 inline-flex h-8 pointer-coarse:h-10 items-center gap-1.5 rounded-lg bg-black/60 px-2.5 text-xs ${wrap ? "text-white" : "text-white/70"} hover:bg-black/80`}
        aria-pressed={wrap}
        onClick={() => setWrap((w) => !w)}
      >
        <WrapText size={14} /> Wrap
      </button>
      <pre
        tabIndex={0}
        className={`min-h-0 flex-1 overflow-auto rounded-md bg-[#15191c] p-4 pt-11 pointer-coarse:pt-14 font-mono text-[12.5px] leading-relaxed text-white/90 ${wrap ? "whitespace-pre-wrap break-words" : "whitespace-pre"}`}
      >
        {data.text}
      </pre>
      {data.truncated && <p className="mt-2 text-center text-xs text-white/50">Showing the first 512 KB. Download the file to see all of it.</p>}
    </div>
  );
}
