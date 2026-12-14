import type { DsmClient, DsmSession, DsmStreamResponse } from "./client.js";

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
    time?: { mtime?: number; crtime?: number };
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
}
