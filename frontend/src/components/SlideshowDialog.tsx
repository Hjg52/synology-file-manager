import { useState } from "react";
import { Play, Repeat } from "lucide-react";
import type { FileItem } from "../api/client";
import { mediaKind } from "../lib/media";
import { Modal } from "./Dialogs";
import { Button } from "./ui";

const many = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** Asked before a slideshow of picked photos and videos: what will play, and whether it repeats. */
export function SlideshowDialog({ items, skipped, onStart, onClose }: { items: FileItem[]; skipped: number; onStart: (loop: boolean) => void; onClose: () => void }) {
  const [loop, setLoop] = useState(() => localStorage.getItem("slideshow.loop") === "1");
  const videos = items.filter((i) => mediaKind(i.name, i.isDir) === "video").length;
  const photos = items.length - videos;
  const what = [photos && many(photos, "photo"), videos && many(videos, "video")].filter(Boolean).join(" and ");
  return (
    <Modal
      title="Slideshow"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            onClick={() => {
              localStorage.setItem("slideshow.loop", loop ? "1" : "0");
              onStart(loop);
            }}
          >
            <Play size={15} /> Start
          </Button>
        </>
      }
    >
      <p className="text-sm text-ink-2">
        {what}, in the order of the list.
        {videos > 0 && " Videos start by themselves and play to the end."}
        {skipped > 0 && ` ${many(skipped, "other item")} you selected will be left out.`}
      </p>
      <label className="mt-3 flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border border-line px-3 text-sm">
        <Repeat size={16} className="shrink-0 text-ink-3" aria-hidden />
        <span className="flex-1">Loop until I stop it</span>
        <input type="checkbox" checked={loop} onChange={(e) => setLoop(e.target.checked)} className="h-5 w-5 accent-[var(--accent)]" />
      </label>
    </Modal>
  );
}
