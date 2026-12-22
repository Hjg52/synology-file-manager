import { useEffect, useState, type Ref } from "react";
import { endpoints } from "../../api/client";
import { DocError } from "../../lib/docs/zip";
import { messageOf, type DocProps } from "./shared";

const MAX = 80 * 1024 * 1024;

/**
 * iPhone photos when the NAS has no preview of them: always in encrypted
 * folders, elsewhere when DSM lacks the HEIC add-on. Safari can show the file
 * itself; other browsers get it decoded in a worker, on this device.
 */
export default function HeicView({ item, onReady, onError, imgRef, className = "" }: DocProps & { imgRef?: Ref<HTMLImageElement>; className?: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const ctl = new AbortController();
    let worker: Worker | null = null;
    let made: string | null = null;
    const show = (blob: Blob) => {
      made = URL.createObjectURL(blob);
      return made;
    };
    (async () => {
      const src = await endpoints.openBytes(item.ref, ctl.signal);
      if (src.size > MAX) throw new DocError("This picture is too big to preview.");
      const bytes = await src.read(0, src.size);
      if (ctl.signal.aborted) return;
      const probe = new Image();
      probe.src = show(new Blob([bytes], { type: "image/heic" }));
      const native = await probe.decode().then(() => true, () => false);
      if (!native && !ctl.signal.aborted) {
        URL.revokeObjectURL(made!);
        made = null;
        const jpeg = await new Promise<Blob>((resolve, reject) => {
          worker = new Worker(new URL("../../lib/docs/heic.worker.ts", import.meta.url), { type: "module" });
          worker.onmessage = (e: MessageEvent<Blob | null>) => (e.data ? resolve(e.data) : reject(new Error("decode")));
          worker.onerror = () => reject(new Error("worker"));
          worker.postMessage(bytes);
        });
        worker!.terminate();
        if (ctl.signal.aborted) return;
        show(jpeg);
      }
      if (ctl.signal.aborted) return;
      setUrl(made);
      onReady();
    })().catch((e: unknown) => ctl.signal.aborted || onError(messageOf(e)));
    return () => {
      ctl.abort();
      worker?.terminate();
      if (made) URL.revokeObjectURL(made);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.ref]);
  return url ? <img ref={imgRef} src={url} alt={item.name} draggable={false} className={`max-h-full max-w-full select-none object-contain ${className}`} /> : null;
}
