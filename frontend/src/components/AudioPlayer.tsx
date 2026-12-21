import { ListMusic, Music, Pause, Play, Repeat, RotateCcw, RotateCw, Shuffle, SkipBack, SkipForward, Volume2, VolumeX } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { endpoints, type FileItem } from "../api/client";
import { nextTrack, SPEEDS, timeLabel } from "../lib/audio";

interface Props {
  tracks: FileItem[];
  item: FileItem;
  loop: boolean;
  onLoop: () => void;
  /** Slideshow is on: start over after the last song. */
  wrap: boolean;
  onPick: (item: FileItem) => void;
  onError: () => void;
}

/**
 * Audio player with the folder's songs as playlist. One <audio> element is
 * reused for every song, so iPhones keep playing with the screen locked.
 * Song names are never handed to the system's lock-screen player: anyone
 * could read them there.
 */
export function AudioPlayer({ tracks, item, loop, onLoop, wrap, onPick, onError }: Props) {
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [length, setLength] = useState(0);
  const [speed, setSpeed] = useState(1);
  const [volume, setVolume] = useState(1);
  const [shuffle, setShuffle] = useState(false);
  const played = useRef(new Set<string>());
  const at = tracks.findIndex((t) => t.path === item.path);

  useEffect(() => {
    played.current.add(item.path);
    setTime(0);
    setLength(0);
    const a = audio.current;
    if (!a) return;
    a.playbackRate = speed;
    // Browsers may refuse to start without a tap; the play button is right there.
    a.play()?.catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.path]);
  useEffect(() => {
    if (audio.current) audio.current.playbackRate = speed;
  }, [speed]);

  const pick = (ended: boolean) => {
    const i = nextTrack(tracks.map((t) => t.path), at, { shuffle, wrap: wrap || !ended, played: played.current });
    if (i === null) return;
    if (i !== at) onPick(tracks[i]!);
    else if (!ended || wrap) {
      audio.current!.currentTime = 0;
      void audio.current!.play().catch(() => undefined);
    }
  };
  const toggle = () => {
    const a = audio.current;
    if (!a) return;
    if (a.paused) void a.play().catch(() => undefined);
    else a.pause();
  };
  const seek = (to: number) => {
    const a = audio.current;
    if (a && Number.isFinite(a.duration)) setTime((a.currentTime = Math.min(Math.max(to, 0), a.duration)));
  };
  const back = () => {
    // Like every music app: early in a song goes to the one before, later restarts it.
    if (tracks.length < 2 || (audio.current?.currentTime ?? 0) > 3) seek(0);
    else onPick(tracks[(at - 1 + tracks.length) % tracks.length]!);
  };

  // Lock-screen and headphone buttons.
  const act = useRef({ back, pick, seek });
  act.current = { back, pick, seek };
  useEffect(() => {
    const ms = navigator.mediaSession;
    if (!ms) return;
    const now = () => audio.current?.currentTime ?? 0;
    const on: [MediaSessionAction, () => void][] = [
      ["play", () => void audio.current?.play().catch(() => undefined)],
      ["pause", () => audio.current?.pause()],
      ["previoustrack", () => act.current.back()],
      ["nexttrack", () => act.current.pick(false)],
      ["seekbackward", () => act.current.seek(now() - 15)],
      ["seekforward", () => act.current.seek(now() + 15)],
    ];
    const set = (a: MediaSessionAction, f: (() => void) | null) => {
      try {
        ms.setActionHandler(a, f);
      } catch {
        /* not supported here */
      }
    };
    on.forEach(([a, f]) => set(a, f));
    return () => on.forEach(([a]) => set(a, null));
  }, []);

  const round = "inline-flex h-11 w-11 items-center justify-center rounded-full text-white/80 hover:bg-white/10 hover:text-white";
  const small = (active: boolean) => `inline-flex h-9 min-w-9 items-center justify-center rounded-lg px-2 text-xs pointer-coarse:h-11 pointer-coarse:min-w-11 ${active ? "bg-white/15 text-white" : "text-white/70 hover:bg-white/10"}`;
  return (
    <div className="flex max-h-full w-full max-w-md flex-col text-center">
      <audio
        ref={audio}
        src={endpoints.streamUrl(item.ref)}
        autoPlay
        loop={loop}
        preload="metadata"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
        onDurationChange={(e) => setLength(Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : 0)}
        onError={onError}
        onEnded={() => pick(true)}
      />
      <span className="mx-auto mb-4 hidden h-24 w-24 shrink-0 items-center justify-center rounded-3xl bg-white/10 text-white/70 [@media(min-height:640px)]:inline-flex" aria-hidden>
        <Music size={40} strokeWidth={1.5} />
      </span>
      <p className="mb-3 shrink-0 truncate text-lg font-medium">{item.name}</p>
      <input
        type="range"
        aria-label="Position"
        aria-valuetext={`${timeLabel(time)} of ${timeLabel(length)}`}
        min={0}
        max={length || 1}
        step={1}
        value={Math.min(time, length || 1)}
        disabled={!length}
        onChange={(e) => seek(Number(e.target.value))}
        data-own-swipe
        className="h-6 w-full shrink-0 accent-[#3fb7c1]"
      />
      <div className="tabular flex shrink-0 justify-between text-xs text-white/50">
        <span>{timeLabel(time)}</span>
        <span>{length ? `-${timeLabel(length - time)}` : ""}</span>
      </div>
      <div className="my-2 flex shrink-0 items-center justify-center gap-1.5">
        <button className={round} onClick={back} aria-label="Previous song"><SkipBack size={20} fill="currentColor" /></button>
        <button className={round} onClick={() => seek(time - 15)} aria-label="Back 15 seconds" title="Back 15 seconds"><RotateCcw size={19} /></button>
        <button className="mx-1 inline-flex h-16 w-16 items-center justify-center rounded-full bg-white text-[#0a0d0f] hover:bg-white/90" onClick={toggle} aria-label={playing ? "Pause" : "Play"}>
          {playing ? <Pause size={26} fill="currentColor" /> : <Play size={26} fill="currentColor" className="ml-1" />}
        </button>
        <button className={round} onClick={() => seek(time + 15)} aria-label="Forward 15 seconds" title="Forward 15 seconds"><RotateCw size={19} /></button>
        <button className={round} onClick={() => pick(false)} disabled={tracks.length < 2} aria-label="Next song"><SkipForward size={20} fill="currentColor" /></button>
      </div>
      <div className="flex shrink-0 items-center justify-center gap-1.5">
        {tracks.length > 1 && (
          <button className={small(shuffle)} aria-pressed={shuffle} aria-label="Shuffle" title="Shuffle" onClick={() => (played.current = new Set([item.path]), setShuffle((s) => !s))}><Shuffle size={16} /></button>
        )}
        <button className={small(loop)} aria-pressed={loop} aria-label="Repeat this song" title="Repeat this song" onClick={onLoop}><Repeat size={16} /></button>
        <button className={`${small(speed !== 1)} tabular w-14`} aria-label={`Speed ${speed}×`} title="Speed" onClick={() => setSpeed((s) => SPEEDS[(SPEEDS.indexOf(s) + 1) % SPEEDS.length]!)}>{speed}×</button>
        {/* iPhones only change volume with their own buttons. */}
        <span className="flex items-center gap-1.5 pl-1 text-white/70 pointer-coarse:hidden">
          {volume ? <Volume2 size={16} /> : <VolumeX size={16} />}
          <input type="range" aria-label="Volume" min={0} max={1} step={0.05} value={volume} className="w-24 accent-[#3fb7c1]" onChange={(e) => setVolume((audio.current!.volume = Number(e.target.value)))} />
        </span>
      </div>
      {tracks.length > 1 && (
        <ol className="mt-4 min-h-0 overflow-auto rounded-lg bg-white/5 py-1 text-left text-[13px]" aria-label="Playlist">
          <li className="flex items-center gap-2 px-3 py-1.5 text-xs text-white/50">
            <ListMusic size={14} /> Plays through the folder ({tracks.length} songs)
          </li>
          {tracks.map((t, n) => (
            <li key={t.path}>
              <button className={`flex w-full items-center gap-3 px-3 py-1.5 hover:bg-white/10 pointer-coarse:py-3 ${n === at ? "text-white" : "text-white/70"}`} aria-current={n === at} onClick={() => onPick(t)}>
                <span className="tabular w-5 text-right text-white/40">{n === at ? "▶" : n + 1}</span>
                <span className="truncate">{t.name}</span>
              </button>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
