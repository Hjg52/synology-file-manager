import { useEffect, useRef, useState, type ReactNode } from "react";
import { endpoints, type FileItem } from "../../api/client";
import { DocError, rasterType, Zip } from "../../lib/docs/zip";

/** What every document preview gets from the viewer. */
export interface DocProps {
  item: FileItem;
  onReady: () => void;
  /** With a message when there is something useful to say. */
  onError: (message?: string) => void;
}

/** Opens the file as a zip and reads it with `read`. Everything stops when the viewer moves on. */
export function useZip<T>({ item, onReady, onError }: DocProps, read: (zip: Zip) => Promise<T>): { zip: Zip; doc: T } | null {
  const [state, setState] = useState<{ zip: Zip; doc: T } | null>(null);
  useEffect(() => {
    const ctl = new AbortController();
    (async () => {
      const zip = await Zip.open(await endpoints.openBytes(item.ref, ctl.signal));
      const doc = await read(zip);
      if (ctl.signal.aborted) return;
      setState({ zip, doc });
      onReady();
    })().catch((e: unknown) => ctl.signal.aborted || onError(messageOf(e)));
    return () => ctl.abort();
    // The viewer remounts previews per file.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.ref]);
  return state;
}

export const messageOf = (e: unknown) => (e instanceof DocError ? e.message : undefined);

/** One part of a document that loads on demand (a sheet, slide or chapter). */
export function usePart<T>(load: () => Promise<T>, key: unknown): { value: T | null; error: string | null } {
  const [state, setState] = useState<{ key: unknown; value: T | null; error: string | null }>({ key, value: null, error: null });
  useEffect(() => {
    let alive = true;
    load().then(
      (value) => alive && setState({ key, value, error: null }),
      (e: unknown) => alive && setState({ key, value: null, error: messageOf(e) ?? "This part can't be shown." }),
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return state.key === key ? state : { value: null, error: null };
}

/** A picture stored in the document, read when it scrolls near. The type is taken from its bytes. */
export function ZipImage({ zip, part, alt = "", className, style }: { zip: Zip; part: string; alt?: string; className?: string; style?: React.CSSProperties }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    let alive = true;
    let made: string | null = null;
    const io = new IntersectionObserver(
      (es) => {
        if (!es.some((e) => e.isIntersecting)) return;
        io.disconnect();
        zip.read(part).then(
          (b) => {
            const type = b && rasterType(b);
            if (!alive) return;
            if (!b || !type) return setFailed(true);
            made = URL.createObjectURL(new Blob([b], { type }));
            setUrl(made);
          },
          () => alive && setFailed(true),
        );
      },
      { rootMargin: "800px" },
    );
    if (ref.current) io.observe(ref.current);
    return () => {
      alive = false;
      io.disconnect();
      if (made) URL.revokeObjectURL(made);
    };
  }, [zip, part]);
  if (url) return <img src={url} alt={alt} className={className} style={style} draggable={false} onError={() => (setUrl(null), setFailed(true))} />;
  return (
    <span ref={ref} className={`inline-block min-h-6 min-w-6 ${className ?? ""}`} style={style}>
      {failed && <span className="text-xs text-neutral-500">[{alt || "picture that can't be shown"}]</span>}
    </span>
  );
}

/** Links in documents show where they go and tell the site nothing about where they came from. */
export function DocLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} title={href} target="_blank" rel="noopener noreferrer" className="text-[#0b6e78] underline">
      {children}
    </a>
  );
}

export const TOOL = "inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs text-white/85 hover:bg-white/10 hover:text-white disabled:opacity-30 pointer-coarse:h-10 pointer-coarse:min-w-10 pointer-coarse:justify-center";

export function Notice({ children }: { children: ReactNode }) {
  return <p className="mt-2 shrink-0 text-center text-xs text-white/50">{children}</p>;
}
