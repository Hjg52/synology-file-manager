import type { Readable } from "node:stream";
import type { DsmClient, DsmSession, DsmStreamResponse } from "./client.js";
import { AppError } from "../errors.js";
import { mapFileStationError, throwIfTaskError } from "./errors.js";

/**
 * File Station operations. Every method requires the caller's own DSM
 * session; permissions are enforced by DSM, not here. This module only
 * shapes requests and normalises responses.
 */

export interface FileItem {
  name: string;
  path: string;
  isDir: boolean;
  size?: number;
  modifiedAt?: number;
  createdAt?: number;
  /** Inode change time. For items in a Recycle Bin: when they were put there. */
  changedAt?: number;
  ext?: string;
  /** DSM's ACL summary for the current user, when DSM provides it. Display hint only. */
  access?: { read: boolean; write: boolean; delete: boolean };
}

export interface Listing {
  items: FileItem[];
  total: number;
  offset: number;
}

interface DsmFile {
  path: string;
  name: string;
  isdir: boolean;
  additional?: {
    size?: number;
    type?: string;
    time?: { mtime?: number; crtime?: number; ctime?: number };
    perm?: { acl?: { read?: boolean; write?: boolean; del?: boolean }; is_acl_mode?: boolean; posix?: number };
  };
}

export type SortField = "name" | "size" | "mtime" | "type";
export type SortDir = "asc" | "desc";

const j = (v: unknown) => JSON.stringify(v);

function normalise(f: DsmFile): FileItem {
  const a = f.additional;
  const acl = a?.perm?.acl;
  return {
    name: f.name,
    path: f.path,
    isDir: Boolean(f.isdir),
    size: f.isdir ? undefined : a?.size,
    modifiedAt: a?.time?.mtime,
    createdAt: a?.time?.crtime,
    changedAt: a?.time?.ctime,
    ext: f.isdir ? undefined : (a?.type || extOf(f.name)) || undefined,
    access: acl ? { read: Boolean(acl.read), write: Boolean(acl.write), delete: Boolean(acl.del) } : undefined,
  };
}

function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i + 1).toLowerCase() : "";
}

export class FileStation {
  constructor(private readonly dsm: DsmClient) {}

  async info(session: DsmSession): Promise<{ hostname?: string; isManager: boolean; supportSharing: boolean }> {
    const d = await this.dsm.call<{ hostname?: string; is_manager?: boolean; support_sharing?: boolean }>(
      "SYNO.FileStation.Info",
      "get",
      {},
      session,
    );
    return { hostname: d.hostname, isManager: Boolean(d.is_manager), supportSharing: Boolean(d.support_sharing) };
  }

  async listShares(session: DsmSession, opts: { offset: number; limit: number; sortBy: SortField; sortDir: SortDir }): Promise<Listing> {
    const d = await this.dsm.call<{ shares: DsmFile[]; total: number; offset: number }>(
      "SYNO.FileStation.List",
      "list_share",
      {
        offset: opts.offset,
        limit: opts.limit,
        sort_by: j(opts.sortBy === "size" || opts.sortBy === "type" ? "name" : opts.sortBy),
        sort_direction: j(opts.sortDir),
        additional: j(["time", "perm"]),
      },
      session,
    );
    return { items: (d.shares ?? []).map((s) => ({ ...normalise({ ...s, isdir: true }) })), total: d.total ?? 0, offset: d.offset ?? opts.offset };
  }

  async list(
    session: DsmSession,
    opts: { folderPath: string; offset: number; limit: number; sortBy: SortField; sortDir: SortDir },
  ): Promise<Listing> {
    const d = await this.dsm.call<{ files: DsmFile[]; total: number; offset: number }>(
      "SYNO.FileStation.List",
      "list",
      {
        folder_path: j(opts.folderPath),
        offset: opts.offset,
        limit: opts.limit,
        sort_by: j(opts.sortBy),
        sort_direction: j(opts.sortDir),
        additional: j(["size", "time", "perm", "type"]),
      },
      session,
    );
    return { items: (d.files ?? []).map(normalise), total: d.total ?? 0, offset: d.offset ?? opts.offset };
  }

  /** DSM-generated thumbnail (JPEG). Works for images, and for videos DSM has indexed. */
  thumb(session: DsmSession, path: string, size: "small" | "medium" | "large"): Promise<DsmStreamResponse> {
    return this.dsm.stream("SYNO.FileStation.Thumb", "get", { path: j(path), size: j(size) }, session);
  }

  /** Stream a single file. Range is forwarded so media can seek later. */
  download(session: DsmSession, path: string, range?: string): Promise<DsmStreamResponse> {
    return this.dsm.stream(
      "SYNO.FileStation.Download",
      "download",
      { path: j([path]), mode: j("download") },
      session,
      range ? { range } : {},
    );
  }

  /** Download several items (or a folder) as one zip, built by DSM. */
  downloadZip(session: DsmSession, paths: string[]): Promise<DsmStreamResponse> {
    return this.dsm.stream("SYNO.FileStation.Download", "download", { path: j(paths), mode: j("download") }, session);
  }

  async createFolder(session: DsmSession, parent: string, name: string): Promise<FileItem> {
    const d = await this.dsm.call<{ folders?: DsmFile[] }>(
      "SYNO.FileStation.CreateFolder",
      "create",
      { folder_path: j([parent]), name: j([name]), force_parent: "false", additional: j(["time", "perm"]) },
      session,
    );
    const f = d.folders?.[0];
    return f ? normalise({ ...f, isdir: true }) : { name, path: `${parent}/${name}`, isDir: true };
  }

  async rename(session: DsmSession, path: string, name: string): Promise<FileItem> {
    const d = await this.dsm.call<{ files?: DsmFile[] }>(
      "SYNO.FileStation.Rename",
      "rename",
      { path: j([path]), name: j([name]), additional: j(["size", "time", "perm", "type"]) },
      session,
    );
    const f = d.files?.[0];
    return f ? normalise(f) : { name, path: path.slice(0, path.lastIndexOf("/") + 1) + name, isDir: false };
  }

  async copyMoveStart(session: DsmSession, paths: string[], dest: string, move: boolean, overwrite: boolean): Promise<string> {
    const d = await this.dsm.call<{ taskid: string }>(
      "SYNO.FileStation.CopyMove",
      "start",
      {
        path: j(paths),
        dest_folder_path: j(dest),
        // Omitted => DSM fails with 1003 when a name exists, which we surface as a conflict.
        overwrite: overwrite ? "true" : undefined,
        remove_src: move ? "true" : "false",
        accurate_progress: "true",
      },
      session,
    );
    return d.taskid;
  }

  async copyMoveStatus(session: DsmSession, taskId: string): Promise<TaskProgress> {
    const d = await this.dsm.call<{ finished?: boolean; progress?: number; processing_path?: string; path?: string; error?: { code?: number; errors?: unknown } }>(
      "SYNO.FileStation.CopyMove",
      "status",
      { taskid: j(taskId) },
      session,
    );
    throwIfTaskError(d);
    return { finished: Boolean(d.finished), progress: clamp01(d.progress), current: d.processing_path ?? d.path };
  }

  async deleteStart(session: DsmSession, paths: string[]): Promise<string> {
    const d = await this.dsm.call<{ taskid: string }>(
      "SYNO.FileStation.Delete",
      "start",
      { path: j(paths), accurate_progress: "true", recursive: "true" },
      session,
    );
    return d.taskid;
  }

  async deleteStatus(session: DsmSession, taskId: string): Promise<TaskProgress> {
    const d = await this.dsm.call<{ finished?: boolean; progress?: number; processing_path?: string; error?: { code?: number; errors?: unknown } }>(
      "SYNO.FileStation.Delete",
      "status",
      { taskid: j(taskId) },
      session,
    );
    throwIfTaskError(d);
    return { finished: Boolean(d.finished), progress: clamp01(d.progress), current: d.processing_path };
  }

  async stopTask(session: DsmSession, kind: "copymove" | "delete", taskId: string): Promise<void> {
    await this.dsm.call(kind === "delete" ? "SYNO.FileStation.Delete" : "SYNO.FileStation.CopyMove", "stop", { taskid: j(taskId) }, session);
  }

  async searchStart(session: DsmSession, folder: string, pattern: string): Promise<string> {
    const d = await this.dsm.call<{ taskid: string }>(
      "SYNO.FileStation.Search",
      "start",
      { folder_path: j([folder]), recursive: "true", pattern: j(pattern) },
      session,
    );
    return d.taskid;
  }

  async searchList(session: DsmSession, taskId: string, offset: number, limit: number, sort: { by: SortField; dir: SortDir } = { by: "name", dir: "asc" }): Promise<Listing & { finished: boolean }> {
    const d = await this.dsm.call<{ finished?: boolean; files?: DsmFile[]; total?: number; offset?: number }>(
      "SYNO.FileStation.Search",
      "list",
      { taskid: j(taskId), offset, limit, sort_by: j(sort.by), sort_direction: j(sort.dir), additional: j(["size", "time", "perm", "type"]) },
      session,
    );
    return { finished: Boolean(d.finished), items: (d.files ?? []).map(normalise), total: d.total ?? 0, offset: d.offset ?? offset };
  }

  /** Free/total space of the volume behind each share the user can see. */
  async shareSpace(session: DsmSession): Promise<{ name: string; path: string; free: number; total: number; readonly: boolean }[]> {
    const d = await this.dsm.call<{ shares?: (DsmFile & { additional?: { volume_status?: { freespace?: number; totalspace?: number; readonly?: boolean } } })[] }>(
      "SYNO.FileStation.List",
      "list_share",
      { offset: 0, limit: 500, additional: j(["volume_status"]) },
      session,
    );
    return (d.shares ?? []).map((s) => ({
      name: s.name,
      path: s.path,
      free: Number(s.additional?.volume_status?.freespace ?? 0),
      total: Number(s.additional?.volume_status?.totalspace ?? 0),
      readonly: Boolean(s.additional?.volume_status?.readonly),
    }));
  }

  async dirSizeStart(session: DsmSession, path: string): Promise<string> {
    const d = await this.dsm.call<{ taskid: string }>("SYNO.FileStation.DirSize", "start", { path: j([path]) }, session);
    return d.taskid;
  }

  async dirSizeStatus(session: DsmSession, taskId: string): Promise<{ finished: boolean; size: number; files: number; dirs: number }> {
    const d = await this.dsm.call<{ finished?: boolean; total_size?: number; num_file?: number; num_dir?: number }>(
      "SYNO.FileStation.DirSize",
      "status",
      { taskid: j(taskId) },
      session,
    );
    return { finished: Boolean(d.finished), size: Number(d.total_size ?? 0), files: Number(d.num_file ?? 0), dirs: Number(d.num_dir ?? 0) };
  }

  async dirSizeStop(session: DsmSession, taskId: string): Promise<void> {
    await this.dsm.call("SYNO.FileStation.DirSize", "stop", { taskid: j(taskId) }, session).catch(() => undefined);
  }

  /** Recursive search for files of at least `minSize` bytes. */
  async bigFilesStart(session: DsmSession, folder: string, minSize: number): Promise<string> {
    const d = await this.dsm.call<{ taskid: string }>(
      "SYNO.FileStation.Search",
      "start",
      { folder_path: j([folder]), recursive: "true", filetype: j("file"), size_from: minSize },
      session,
    );
    return d.taskid;
  }

  async searchClean(session: DsmSession, taskId: string): Promise<void> {
    await this.dsm.call("SYNO.FileStation.Search", "stop", { taskid: j(taskId) }, session).catch(() => undefined);
    await this.dsm.call("SYNO.FileStation.Search", "clean", { taskid: j(taskId) }, session).catch(() => undefined);
  }

  /** One item's size and times (List.getinfo). DSM checks the caller may see it. */
  async getInfo(session: DsmSession, path: string): Promise<FileItem> {
    const d = await this.dsm.call<{ files?: (DsmFile & { code?: number })[] }>(
      "SYNO.FileStation.List",
      "getinfo",
      { path: j([path]), additional: j(["size", "time"]) },
      session,
    );
    const f = d.files?.[0];
    // getinfo reports a missing item per file (code 408) rather than failing the call.
    if (!f || f.code) throw new AppError("NOT_FOUND", "That file doesn't exist.");
    return normalise(f);
  }

  /**
   * Which of these paths exist, by path (List.getinfo with several paths).
   * Only DSM's "no such file" counts as absent; any other per-item error is
   * thrown, so "can't tell" is never mistaken for "the name is free".
   */
  async existing(session: DsmSession, paths: string[]): Promise<Map<string, FileItem>> {
    const out = new Map<string, FileItem>();
    for (let i = 0; i < paths.length; i += 100) {
      const part = paths.slice(i, i + 100);
      const d = await this.dsm.call<{ files?: (DsmFile & { code?: number })[] }>(
        "SYNO.FileStation.List",
        "getinfo",
        { path: j(part), additional: j(["size", "time"]) },
        session,
      );
      const files = d.files ?? [];
      if (files.length !== part.length) throw new AppError("DSM_ERROR", "The NAS gave an incomplete answer. Try again.");
      files.forEach((f, n) => {
        if (f.code === 408) return;
        if (f.code) throw mapFileStationError(f.code);
        out.set(part[n]!, normalise(f));
      });
    }
    return out;
  }

  /** Size and times of those of these items that exist, as far as this user can see. Missing and hidden ones are left out. */
  async getInfos(session: DsmSession, paths: string[]): Promise<FileItem[]> {
    const d = await this.dsm.call<{ files?: (DsmFile & { code?: number })[] }>(
      "SYNO.FileStation.List",
      "getinfo",
      { path: j(paths), additional: j(["size", "time"]) },
      session,
    );
    return (d.files ?? []).filter((f) => !f.code).map(normalise);
  }

  /** Start DSM computing a file's MD5 on the NAS (SYNO.FileStation.MD5). */
  async md5Start(session: DsmSession, path: string): Promise<string> {
    const d = await this.dsm.call<{ taskid: string }>("SYNO.FileStation.MD5", "start", { file_path: j(path) }, session);
    return d.taskid;
  }

  async md5Status(session: DsmSession, taskId: string): Promise<{ finished: boolean; md5?: string }> {
    const d = await this.dsm.call<{ finished?: boolean; md5?: string }>("SYNO.FileStation.MD5", "status", { taskid: j(taskId) }, session);
    return { finished: Boolean(d.finished), md5: typeof d.md5 === "string" ? d.md5.toLowerCase() : undefined };
  }

  async md5Stop(session: DsmSession, taskId: string): Promise<void> {
    await this.dsm.call("SYNO.FileStation.MD5", "stop", { taskid: j(taskId) }, session).catch(() => undefined);
  }

  /** Push a fully staged file to DSM in one streamed multipart request. */
  async upload(
    session: DsmSession,
    opts: { dest: string; name: string; size: number; mtime?: number; overwrite: boolean; open: () => Readable; timeoutMs: number },
  ): Promise<void> {
    await this.dsm.upload(
      {
        path: opts.dest,
        create_parents: "false",
        // Omitted => DSM fails with 1805 when the file exists (surfaced as a conflict).
        overwrite: opts.overwrite ? "true" : undefined,
        mtime: opts.mtime ? String(Math.trunc(opts.mtime)) : undefined,
      },
      { name: opts.name, size: opts.size, open: opts.open },
      session,
      opts.timeoutMs,
    );
  }
}

export interface TaskProgress {
  finished: boolean;
  progress: number;
  current?: string;
}

function clamp01(n: unknown): number {
  const v = typeof n === "number" && Number.isFinite(n) ? n : 0;
  return Math.max(0, Math.min(1, v));
}
