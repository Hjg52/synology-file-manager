import { ChevronRight, CornerLeftUp, Lock } from "lucide-react";
import { useMemo, useState } from "react";
import { formatBytes, formatDate } from "../../lib/format";
import { listFolder } from "../../lib/docs/ziplist";
import { FileIcon } from "../FileIcon";
import { Notice, useZip, type DocProps } from "./shared";

const STEP = 300;

/** What's inside a zip. Only the zip's own table of contents is read; nothing is unpacked. */
export default function ZipView(props: DocProps) {
  const zip = useZip(props, async (z) => z)?.zip;
  const [folder, setFolder] = useState("");
  const [shown, setShown] = useState(STEP);
  const rows = useMemo(() => (zip ? listFolder(zip.entries, folder) : []), [zip, folder]);
  const total = useMemo(() => {
    const files = zip?.entries.filter((e) => !e.isDir) ?? [];
    return { files: files.length, size: files.reduce((n, e) => n + e.size, 0), locked: files.some((e) => e.encrypted) };
  }, [zip]);
  if (!zip) return null;
  const go = (f: string) => (setFolder(f), setShown(STEP));
  const crumbs = folder.split("/").filter(Boolean);
  const row = "flex min-h-11 w-full items-center gap-3 px-3 py-1.5 text-left";
  return (
    <div className="flex h-full w-full max-w-3xl flex-col">
      <nav aria-label="Folder in the zip" data-own-swipe className="flex shrink-0 items-center gap-0.5 overflow-x-auto whitespace-nowrap pb-2 text-[13px] text-white/70">
        <button className="rounded px-1.5 py-1 hover:bg-white/10" onClick={() => go("")}>All files</button>
        {crumbs.map((c, i) => (
          <span key={i} className="flex items-center">
            <ChevronRight size={14} className="text-white/30" />
            <button className="rounded px-1.5 py-1 hover:bg-white/10" onClick={() => go(crumbs.slice(0, i + 1).join("/") + "/")}>{c}</button>
          </span>
        ))}
      </nav>
      <ul className="min-h-0 flex-1 overflow-auto rounded-md bg-white/5 text-[13px]" aria-label="Files in the zip" tabIndex={0}>
        {folder && (
          <li>
            <button className={`${row} text-white/70 hover:bg-white/10`} onClick={() => go(crumbs.slice(0, -1).map((c) => c + "/").join(""))}>
              <CornerLeftUp size={16} className="mx-2" /> Up one folder
            </button>
          </li>
        )}
        {rows.slice(0, shown).map((r) => {
          const body = (
            <>
              <FileIcon name={r.name} isDir={r.isDir} />
              <span className="min-w-0 flex-1 truncate">{r.name}</span>
              {r.encrypted && <Lock size={13} className="shrink-0 text-white/50" aria-label="Password-protected" />}
              <span className="hidden w-40 shrink-0 text-right text-xs text-white/50 sm:block">{r.modified ? formatDate(Math.floor(r.modified.getTime() / 1000)) : ""}</span>
              <span className="tabular w-20 shrink-0 text-right text-xs text-white/50">{r.isDir ? `${r.files.toLocaleString()} ${r.files === 1 ? "file" : "files"}` : formatBytes(r.size)}</span>
            </>
          );
          return <li key={(r.isDir ? "d" : "f") + r.key}>{r.isDir ? <button className={`${row} hover:bg-white/10`} onClick={() => go(r.key)}>{body}</button> : <div className={row}>{body}</div>}</li>;
        })}
        {rows.length === 0 && <li className="p-6 text-center text-white/50">Nothing in here.</li>}
        {rows.length > shown && (
          <li>
            <button className={`${row} justify-center text-white/80 hover:bg-white/10`} onClick={() => setShown((n) => n + STEP * 2)}>
              Show more ({(rows.length - shown).toLocaleString()} left)
            </button>
          </li>
        )}
      </ul>
      <Notice>
        {total.files.toLocaleString()} {total.files === 1 ? "file" : "files"}, {formatBytes(total.size)} unpacked{total.locked ? ", password-protected" : ""}. Download the zip to open what's inside.
      </Notice>
    </div>
  );
}
