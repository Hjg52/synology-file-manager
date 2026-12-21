import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Download, ListMusic, Loader2, Pause, Pencil, Play, Repeat, VolumeX, WrapText, X, ZoomOut } from "lucide-react";
import { endpoints, type FileItem } from "../api/client";
import { mediaKind } from "../lib/media";
import { pulse, rubberBand } from "../lib/motion";
import { IconSwap } from "./motion";
import { attachZoom, type Zoom } from "../lib/zoom";
import { keepScreenOn } from "../lib/wakeLock";
import { canEdit } from "../lib/textFile";

const SLIDE_MS = 5000;
const TEXT_MAX = 512 * 1024;
const PdfView = lazy(() => import("./PdfView"));

/**
 * Full-screen viewer for pictures, video, audio, PDFs and text in the current folder.
 * - Previous/next (arrows, swipe) wrap around the folder.
 * - Loop repeats the current video or song.
 * - Slideshow advances through every picture and video, looping back to the start.
 * - `show`: a slideshow of just the items picked in the list. It starts by
 *   itself, and Loop then means the whole slideshow, not one video.
 * - Pictures and videos can be pinch-zoomed; the page around them can't (lib/zoom.ts).
 * - Songs play one after another (the folder's audio files are the playlist).
 * Media streams from the NAS through /api/files/stream (seekable), never
 * downloaded in full first.
 */
export function Viewer({ items, startPath, show, onClose, onEdit }: { items: FileItem[]; startPath: string; show?: { loop: boolean }; onClose: () => void; onEdit?: (item: FileItem) => void }) {
  const [index, setIndex] = useState(() => Math.max(0, items.findIndex((i) => i.path === startPath)));
  const [loop, setLoop] = useState(() => (show ? show.loop : localStorage.getItem("viewer.loop") === "1"));
  const [slideshow, setSlideshow] = useState(Boolean(show));
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const touchX = useRef<number | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  /** Which way the last step went, so the next picture is revealed from that side. */
  const [from, setFrom] = useState<"left" | "right" | "center">("center");
  const imgRef = useRef<HTMLImageElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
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
  const hasVideo = items.some((i) => mediaKind(i.name, i.isDir) === "video");
  const zoomed = scale > 1;

  useEffect(() => {
    if (!isShow) localStorage.setItem("viewer.loop", loop ? "1" : "0");
  }, [loop, isShow]);
  useEffect(() => {
    setLoading(true);
    setFailed(false);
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
  useEffect(() => {
    if (!slideshow || count < 2 || !(failed || (isPicture && !loading && !zoomed))) return;
    const t = setTimeout(advance, SLIDE_MS);
    return () => clearTimeout(t);
  }, [slideshow, isPicture, loading, failed, zoomed, advance, count]);

  const toggleSlideshow = useCallback(() => {
    unlockSound(videoRef.current);
    if (!slideshow) {
      const v = kind === "video" ? videoRef.current : null;
      // Play again after the end starts from the first item.
      if (isShow && !loop && index === count - 1 && (!v || v.ended)) setIndex(0);
      // A video that ended or is paused would otherwise never move on.
      else if (v?.ended) go(1);
      else if (v?.paused) togglePlay(v);
    }
    setSlideshow(!slideshow);
  }, [slideshow, isShow, loop, index, count, kind, go]);

  useEffect(() => (slideshow ? keepScreenOn() : undefined), [slideshow]);

  // Runs inside the tap that opened the viewer (see unlockSound).
  useLayoutEffect(() => unlockSound(videoRef.current), []);

  // One player is reused for every video: phones only allow sound from a player
  // that was started by a tap, and a slideshow starts its later videos by itself.
  // Only a change of file restarts it. `ref` is new on every folder refresh.
  useEffect(() => {
    const v = videoRef.current;
    if (!v || kind !== "video") return;
    v.poster = endpoints.thumbUrl(item.ref, "large", item.modifiedAt);
    v.src = endpoints.streamUrl(item.ref);
    let current = true;
    v.play().catch((e: unknown) => {
      if (!current || (e as Error).name !== "NotAllowedError" || v.muted) return;
      v.muted = true;
      setSilenced(true);
      v.play().catch(() => undefined); // still refused (low power mode): the play button is there
    });
    return () => {
      current = false;
      // Stop the transfer from the NAS as well as the playback.
      v.pause();
      v.removeAttribute("src");
      v.removeAttribute("poster");
      v.load();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.path, kind]);

  useEffect(() => {
    const z = attachZoom(stage.current!, () => imgRef.current ?? (videoRef.current?.hidden === false ? videoRef.current : null), {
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
      if (e.key === "Escape") onClose();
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
  }, [go, onClose, toggleSlideshow]);

  // Audio playlist: the folder's songs in order; at the end of one, the next plays.
  const tracks = items.map((it, i) => ({ it, i })).filter(({ it }) => mediaKind(it.name, it.isDir) === "audio");
  const nextTrack = () => {
    const later = tracks.find((t) => t.i > index) ?? (slideshow ? tracks[0] : undefined);
    if (later && later.i !== index) setIndex(later.i);
  };

  const src = kind === "image-thumb" ? endpoints.thumbUrl(item.ref, "large", item.modifiedAt) : endpoints.streamUrl(item.ref);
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
      onTouchStart={(e) => (touchX.current = e.touches[0]?.clientX ?? null)}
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
              {kind === "video" ? "Browsers play MP4 (H.264) and WebM best. Download it to watch in another app." : "Download it to open it in another app."}
            </p>
            <a href={endpoints.downloadUrl(item.ref)} className="mt-4 inline-flex h-9 items-center gap-2 rounded-lg bg-white/15 px-3.5 text-sm hover:bg-white/25">
              <Download size={15} /> Download
            </a>
          </div>
        ) : kind === "video" ? null : kind === "audio" ? (
          <div className="flex max-h-full w-full max-w-md flex-col text-center">
            <p className="mb-4 truncate text-lg font-medium">{item.name}</p>
            <audio
              key={item.path}
              src={src}
              controls
              autoPlay
              loop={loop}
              className="w-full shrink-0"
              onError={() => setFailed(true)}
              onEnded={() => !loop && nextTrack()}
            />
            {tracks.length > 1 && (
              <ol className="mt-5 min-h-0 overflow-auto rounded-lg bg-white/5 py-1 text-left text-[13px]" aria-label="Playlist">
                <li className="flex items-center gap-2 px-3 py-1.5 text-xs text-white/50">
                  <ListMusic size={14} /> Plays through the folder ({tracks.length} songs)
                </li>
                {tracks.map((t, n) => (
                  <li key={t.it.path}>
                    <button
                      className={`flex w-full items-center gap-3 px-3 py-1.5 pointer-coarse:py-3 hover:bg-white/10 ${t.i === index ? "text-white" : "text-white/70"}`}
                      aria-current={t.i === index}
                      onClick={() => setIndex(t.i)}
                    >
                      <span className="tabular w-5 text-right text-white/40">{t.i === index ? "▶" : n + 1}</span>
                      <span className="truncate">{t.it.name}</span>
                    </button>
                  </li>
                ))}
              </ol>
            )}
          </div>
        ) : kind === "pdf" ? (
          <Suspense fallback={null}>
            <PdfView key={item.path} fileRef={item.ref} onReady={() => setLoading(false)} onError={() => setFailed(true)} />
          </Suspense>
        ) : kind === "text" ? (
          <TextView key={item.path} fileRef={item.ref} onReady={() => setLoading(false)} onError={() => setFailed(true)} />
        ) : (
          <img
            key={item.path}
            ref={imgRef}
            src={src}
            alt={item.name}
            className={`max-h-full max-w-full select-none object-contain ${loading ? "opacity-0" : `reveal-${from}`}`}
            draggable={false}
            onLoad={() => setLoading(false)}
            onError={() => setFailed(true)}
          />
        )}

        {hasVideo && (
          <video
            ref={videoRef}
            hidden={kind !== "video" || failed}
            // Zoomed in, the player's own buttons would be off screen: tap plays and pauses instead.
            controls={!zoomed}
            playsInline
            loop={loop && !isShow}
            preload="metadata"
            // No background colour: Chromium painted it over the picture when zoomed.
            className="max-h-full max-w-full rounded-md"
            onClick={(e) => zoomed && togglePlay(e.currentTarget)}
            onLoadedData={() => setLoading(false)}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onVolumeChange={(e) => !e.currentTarget.muted && setSilenced(false)}
            onError={() => kind === "video" && setFailed(true)}
            onEnded={() => slideshow && (isShow || !loop) && advance()}
          />
        )}

        {(zoomed || (silenced && kind === "video" && !failed)) && (
          <div className="absolute left-1/2 top-2 z-10 flex -translate-x-1/2 gap-1 rounded-xl bg-black/70 p-1">
            {silenced && kind === "video" && (
              <button className={pill} onClick={() => videoRef.current && (videoRef.current.muted = false)}>
                <VolumeX size={16} /> Turn on sound
              </button>
            )}
            {zoomed && kind === "video" && (
              <button className={pill} onClick={() => videoRef.current && togglePlay(videoRef.current)} aria-label={playing ? "Pause video" : "Play video"}>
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
