import { useState } from "react";
import { Play } from "lucide-react";
import { endpoints, type FileItem } from "../api/client";
import { hasThumb, mediaKind } from "../lib/media";
import { FileIcon } from "./FileIcon";

/**
 * Thumbnail with graceful fallback to the file-type icon. Lazy-loaded so only
 * visible rows ask DSM for thumbnails.
 */
export function ListThumb({ item }: { item: FileItem }) {
  const [failed, setFailed] = useState(false);
  if (item.lock) return <FileIcon name={item.name} isDir locked={item.lock.state === "locked"} />;
  if (!hasThumb(item.name, item.isDir) || failed) return <FileIcon name={item.name} isDir={item.isDir} />;
  return (
    <span className="relative inline-flex h-8 w-8 shrink-0 overflow-hidden rounded-lg bg-surface-2">
      <img
        src={endpoints.thumbUrl(item.ref, "small", item.modifiedAt)}
        alt=""
        loading="lazy"
        decoding="async"
        className="h-full w-full object-cover"
        onError={() => setFailed(true)}
      />
    </span>
  );
}

export function GridThumb({ item }: { item: FileItem }) {
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const isVideo = mediaKind(item.name, item.isDir) === "video";
  const show = !item.lock && hasThumb(item.name, item.isDir) && !failed;
  return (
    <span className="relative flex aspect-[4/3] w-full items-center justify-center overflow-hidden rounded-lg bg-surface-2">
      {show && (
        <img
          src={endpoints.thumbUrl(item.ref, "medium", item.modifiedAt)}
          alt=""
          loading="lazy"
          decoding="async"
          className={`h-full w-full object-cover transition-opacity duration-200 ${loaded ? "opacity-100" : "opacity-0"}`}
          onLoad={() => setLoaded(true)}
          onError={() => setFailed(true)}
        />
      )}
      {(!show || !loaded) && (
        <span className="absolute inset-0 flex items-center justify-center">
          <FileIcon name={item.name} isDir={item.isDir} size="lg" locked={item.lock?.state === "locked"} />
        </span>
      )}
      {isVideo && show && loaded && (
        <span className="absolute bottom-1.5 left-1.5 inline-flex h-6 w-6 items-center justify-center rounded-full bg-black/55 text-white" aria-hidden>
          <Play size={12} fill="currentColor" />
        </span>
      )}
    </span>
  );
}
