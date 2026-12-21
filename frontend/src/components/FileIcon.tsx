import {
  File, FileArchive, FileAudio, FileCode, FileImage, FileSpreadsheet, FileText, FileVideo, Folder, FolderLock, Presentation, BookOpen, Disc,
  type LucideIcon,
} from "lucide-react";

type Kind = { icon: LucideIcon; color: string; label: string };

const KINDS: Record<string, Kind> = {
  image: { icon: FileImage, color: "#8b5cf6", label: "Image" },
  video: { icon: FileVideo, color: "#e11d48", label: "Video" },
  audio: { icon: FileAudio, color: "#d97706", label: "Audio" },
  pdf: { icon: BookOpen, color: "#dc2626", label: "PDF document" },
  book: { icon: BookOpen, color: "#0d9488", label: "Book" },
  doc: { icon: FileText, color: "#2563eb", label: "Document" },
  sheet: { icon: FileSpreadsheet, color: "#16a34a", label: "Spreadsheet" },
  slides: { icon: Presentation, color: "#ea580c", label: "Presentation" },
  archive: { icon: FileArchive, color: "#78716c", label: "Archive" },
  code: { icon: FileCode, color: "#0891b2", label: "Code" },
  disk: { icon: Disc, color: "#64748b", label: "Disk image" },
  text: { icon: FileText, color: "#64748b", label: "Text" },
  other: { icon: File, color: "#7b878f", label: "File" },
};

const EXT: Record<string, keyof typeof KINDS> = {};
const add = (k: keyof typeof KINDS, exts: string) => exts.split(" ").forEach((e) => (EXT[e] = k));
add("image", "jpg jpeg png gif webp heic heif bmp tif tiff svg raw cr2 cr3 nef arw dng avif");
add("video", "mp4 mkv mov avi wmv m4v webm mpg mpeg ts m2ts 3gp");
add("audio", "mp3 flac wav aac m4a ogg opus wma aiff alac");
add("pdf", "pdf");
add("book", "epub");
add("doc", "doc docx docm odt rtf pages");
add("sheet", "xls xlsx xlsm ods csv tsv numbers");
add("slides", "ppt pptx pptm odp key");
add("archive", "zip cbz rar 7z tar gz tgz bz2 xz zst");
add("code", "js ts tsx jsx json py rb go rs java c cpp h cs php html css scss sh yml yaml toml xml sql");
add("disk", "iso img dmg vhd vmdk");
add("text", "txt md markdown log ini conf nfo");

export function fileKind(name: string, isDir: boolean): Kind {
  if (isDir) return { icon: Folder, color: "var(--accent)", label: "Folder" };
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
  return KINDS[EXT[ext] ?? "other"]!;
}

export function FileIcon({ name, isDir, size = "md", locked }: { name: string; isDir: boolean; size?: "sm" | "md" | "lg"; locked?: boolean }) {
  const k = fileKind(name, isDir);
  const Icon = locked && isDir ? FolderLock : k.icon;
  const box = size === "lg" ? "h-14 w-14 rounded-xl" : size === "md" ? "h-8 w-8 rounded-lg" : "h-6 w-6 rounded-md";
  const icon = size === "lg" ? 28 : size === "md" ? 17 : 14;
  return (
    <span
      aria-hidden
      className={`${box} inline-flex shrink-0 items-center justify-center`}
      style={{ color: k.color, background: `color-mix(in oklab, ${k.color} 13%, transparent)` }}
    >
      <Icon size={icon} strokeWidth={1.75} fill={isDir ? `color-mix(in oklab, ${k.color} 22%, transparent)` : "none"} />
    </span>
  );
}
