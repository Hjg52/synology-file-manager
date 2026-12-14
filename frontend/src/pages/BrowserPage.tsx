import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import {
  ArrowDown, ArrowUp, ChevronRight, Download, FolderOpen, HardDrive, Info, LayoutGrid, List, LogOut, Menu, Monitor, MoreHorizontal, Play, Eye, Moon, RefreshCw, Search, Sun, X,
} from "lucide-react";
import { ApiError, endpoints, type FileItem, type SortBy, type SortDir } from "../api/client";
import { useAuth } from "../lib/auth";
import { useTheme, type ThemePref } from "../lib/theme";
import { formatBytes, formatDate, formatDateFull, pathCrumbs, pathFromRoute, routeForPath } from "../lib/format";
import { FileIcon, fileKind } from "../components/FileIcon";
import { GridThumb, ListThumb } from "../components/Thumb";
import { Viewer } from "../components/Viewer";
import { mediaKind } from "../lib/media";
import { Button, IconButton, Logo } from "../components/ui";

const PAGE = 200;
type View = "list" | "grid";

export function BrowserPage() {
  const params = useParams();
  const path = pathFromRoute(params["*"]);
  const navigate = useNavigate();
  const [navOpen, setNavOpen] = useState(false);
  const [view, setView] = useState<View>(() => (localStorage.getItem("view") as View) || "list");
  const [sort, setSort] = useState<{ by: SortBy; dir: SortDir }>({ by: "name", dir: "asc" });
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [details, setDetails] = useState<FileItem | null>(null);
  const [menu, setMenu] = useState<{ item: FileItem; x: number; y: number } | null>(null);
  const [viewing, setViewing] = useState<string | null>(null);
  const filterRef = useRef<HTMLInputElement>(null);

  useEffect(() => localStorage.setItem("view", view), [view]);
  useEffect(() => {
    setFilter("");
    setSelected(null);
    setDetails(null);
    setNavOpen(false);
    setViewing(null);
  }, [path]);

  const shares = useQuery({ queryKey: ["shares"], queryFn: endpoints.shares });
  const listing = useInfiniteQuery({
    queryKey: ["list", path, sort.by, sort.dir],
    enabled: path !== null,
    initialPageParam: 0,
    queryFn: ({ pageParam }) => endpoints.list({ path: path!, offset: pageParam, limit: PAGE, sortBy: sort.by, sortDir: sort.dir }),
    getNextPageParam: (last) => (last.offset + last.items.length < last.total ? last.offset + last.items.length : undefined),
  });

  const allItems: FileItem[] = useMemo(() => {
    if (path === null) return shares.data?.items ?? [];
    return listing.data?.pages.flatMap((p) => p.items) ?? [];
  }, [path, shares.data, listing.data]);

  const items = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return f ? allItems.filter((i) => i.name.toLowerCase().includes(f)) : allItems;
  }, [allItems, filter]);

  const total = path === null ? shares.data?.total : listing.data?.pages[0]?.total;
  const loading = path === null ? shares.isLoading : listing.isLoading;
  const error = (path === null ? shares.error : listing.error) as ApiError | null;

  const viewable = useMemo(() => items.filter((i) => mediaKind(i.name, i.isDir)), [items]);

  const open = useCallback(
    (item: FileItem) => {
      if (item.isDir) navigate(routeForPath(item.path));
      else if (mediaKind(item.name, item.isDir)) setViewing(item.path);
      else download(item);
    },
    [navigate],
  );

  // Keyboard: arrows move, Enter opens, Backspace goes up, "/" filters, "i" details.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (viewing) return;
      const target = e.target as HTMLElement;
      const typing = target.tagName === "INPUT" || target.tagName === "TEXTAREA";
      if (e.key === "Escape") {
        setMenu(null);
        if (typing) (target as HTMLInputElement).blur();
        else setSelected(null);
        return;
      }
      if (typing) return;
      if (e.key === "/") {
        e.preventDefault();
        filterRef.current?.focus();
        return;
      }
      const idx = items.findIndex((i) => i.path === selected);
      if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "ArrowRight" || e.key === "ArrowLeft") {
        if (!items.length) return;
        e.preventDefault();
        const step = e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : -1;
        const next = items[Math.max(0, Math.min(items.length - 1, idx === -1 ? 0 : idx + step))]!;
        setSelected(next.path);
        document.getElementById(rowId(next.path))?.scrollIntoView({ block: "nearest" });
      } else if (e.key === "Enter" && idx >= 0) {
        open(items[idx]!);
      } else if (e.key === "Backspace" && path) {
        e.preventDefault();
        const parent = path.slice(0, path.lastIndexOf("/"));
        navigate(parent ? routeForPath(parent) : "/browse");
      } else if (e.key === "i" && idx >= 0) {
        setDetails(items[idx]!);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [items, selected, open, path, navigate, viewing]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener("click", close);
    window.addEventListener("scroll", close, true);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [menu]);

  const currentShare = path?.split("/")[1];

  return (
    <div className="flex h-full">
      {/* Sidebar */}
      <div className={`fixed inset-0 z-30 bg-black/30 md:hidden ${navOpen ? "" : "hidden"}`} onClick={() => setNavOpen(false)} aria-hidden />
      <aside
        className={`fixed inset-y-0 left-0 z-40 flex w-64 flex-col border-r border-line bg-surface transition-transform md:static md:translate-x-0 ${
          navOpen ? "translate-x-0" : "-translate-x-full"
        }`}
        aria-label="Navigation"
      >
        <div className="flex h-14 items-center justify-between px-4">
          <Link to="/browse" aria-label="All folders">
            <Logo />
          </Link>
          <IconButton label="Close menu" className="md:hidden" onClick={() => setNavOpen(false)}>
            <X size={18} />
          </IconButton>
        </div>
        <nav className="flex-1 overflow-y-auto px-2 pb-4">
          <Link
            to="/browse"
            className={`flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-[13.5px] ${path === null ? "bg-accent-soft font-medium text-ink" : "text-ink-2 hover:bg-surface-2 hover:text-ink"}`}
          >
            <HardDrive size={16} strokeWidth={1.75} aria-hidden /> All folders
          </Link>
          <p className="mb-1 mt-5 px-2.5 text-xs font-medium text-ink-3">Shared folders</p>
          {shares.isLoading && (
            <div className="space-y-2 px-2.5 pt-1">
              {[0, 1, 2].map((i) => (
                <div key={i} className="skeleton h-5" style={{ width: `${70 - i * 12}%` }} />
              ))}
            </div>
          )}
          {shares.data?.items.map((s) => (
            <Link
              key={s.path}
              to={routeForPath(s.path)}
              className={`flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-[13.5px] ${
                currentShare === s.name ? "bg-accent-soft font-medium text-ink" : "text-ink-2 hover:bg-surface-2 hover:text-ink"
              }`}
            >
              <FileIcon name={s.name} isDir size="sm" />
              <span className="truncate">{s.name}</span>
            </Link>
          ))}
          {shares.data && shares.data.items.length === 0 && <p className="px-2.5 text-[13px] text-ink-3">Your account can't see any shared folders.</p>}
        </nav>
        <UserFooter />
      </aside>

      {/* Main */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-2 border-b border-line bg-surface/80 px-3 backdrop-blur md:px-5">
          <IconButton label="Open menu" className="md:hidden" onClick={() => setNavOpen(true)}>
            <Menu size={18} />
          </IconButton>
          <Breadcrumbs path={path} />
          <div className="ml-auto flex items-center gap-1.5">
            <label className="relative hidden sm:block">
              <span className="sr-only">Filter this folder</span>
              <Search size={15} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-3" aria-hidden />
              <input
                ref={filterRef}
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="Filter this folder"
                className="h-8 w-56 rounded-lg border border-line bg-surface-2 pl-8 pr-8 text-[13px] text-ink placeholder:text-ink-3 focus:border-accent focus:bg-surface focus:outline-none lg:w-64"
              />
              <kbd className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded border border-line px-1 text-[11px] text-ink-3">/</kbd>
            </label>
            <div className="flex rounded-lg border border-line p-0.5" role="group" aria-label="View">
              <IconButton label="List view" active={view === "list"} onClick={() => setView("list")} className="h-7 w-7">
                <List size={16} />
              </IconButton>
              <IconButton label="Grid view" active={view === "grid"} onClick={() => setView("grid")} className="h-7 w-7">
                <LayoutGrid size={15} />
              </IconButton>
            </div>
            <IconButton label="Refresh" onClick={() => (path === null ? shares.refetch() : listing.refetch())}>
              <RefreshCw size={15} className={listing.isFetching || shares.isFetching ? "animate-spin" : ""} />
            </IconButton>
          </div>
        </header>

        <div className="flex min-h-0 flex-1">
          <main className="min-w-0 flex-1 overflow-y-auto" onClick={() => setSelected(null)}>
            {error ? (
              <ErrorState error={error} onRetry={() => (path === null ? shares.refetch() : listing.refetch())} />
            ) : loading ? (
              <LoadingState view={view} />
            ) : items.length === 0 ? (
              <EmptyState filtered={Boolean(filter)} root={path === null} />
            ) : view === "list" ? (
              <FileTable
                items={items}
                selected={selected}
                sort={sort}
                sortable={path !== null}
                onSort={(by) => setSort((s) => ({ by, dir: s.by === by && s.dir === "asc" ? "desc" : "asc" }))}
                onSelect={setSelected}
                onOpen={open}
                onMenu={(item, x, y) => {
                  setSelected(item.path);
                  setMenu({ item, x, y });
                }}
              />
            ) : (
              <FileGrid
                items={items}
                selected={selected}
                onSelect={setSelected}
                onOpen={open}
                onMenu={(item, x, y) => {
                  setSelected(item.path);
                  setMenu({ item, x, y });
                }}
              />
            )}
            {path !== null && listing.hasNextPage && !filter && (
              <div className="flex justify-center py-6">
                <Button onClick={(e) => (e.stopPropagation(), listing.fetchNextPage())} loading={listing.isFetchingNextPage}>
                  Load more
                </Button>
              </div>
            )}
            {total !== undefined && !error && !loading && (
              <p className="tabular px-5 pb-6 pt-2 text-xs text-ink-3">
                {filter ? `${items.length} of ${allItems.length} shown` : `${total} ${total === 1 ? "item" : "items"}`}
                {path !== null && allItems.length < (total ?? 0) && !filter ? `, ${allItems.length} loaded` : ""}
              </p>
            )}
          </main>
          {details && <DetailsPanel item={details} onClose={() => setDetails(null)} />}
        </div>
      </div>

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          item={menu.item}
          onOpen={() => open(menu.item)}
          onDownload={() => download(menu.item)}
          onDetails={() => setDetails(menu.item)}
        />
      )}
      {viewing && viewable.length > 0 && <Viewer items={viewable} startPath={viewing} onClose={() => setViewing(null)} />}
    </div>
  );
}

function download(item: FileItem) {
  // A plain navigation: the browser streams the file straight to disk, so
  // large files never sit in page memory. The cookie authorises it.
  const a = document.createElement("a");
  a.href = endpoints.downloadUrl(item.path);
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

const rowId = (p: string) => "item-" + encodeURIComponent(p);

function Breadcrumbs({ path }: { path: string | null }) {
  const crumbs = path ? pathCrumbs(path) : [];
  return (
    <nav aria-label="Breadcrumb" className="flex min-w-0 items-center text-[13.5px]">
      <Link to="/browse" className={`shrink-0 rounded-md px-1.5 py-1 ${crumbs.length ? "text-ink-2 hover:bg-surface-2 hover:text-ink" : "font-medium text-ink"}`}>
        All folders
      </Link>
      {crumbs.map((c, i) => {
        const last = i === crumbs.length - 1;
        // On small screens show only the last two levels.
        const hideSm = i < crumbs.length - 2 ? "hidden sm:flex" : "flex";
        return (
          <span key={c.path} className={`${hideSm} min-w-0 items-center`}>
            <ChevronRight size={14} className="shrink-0 text-ink-3" aria-hidden />
            {last ? (
              <span aria-current="page" className="truncate rounded-md px-1.5 py-1 font-medium text-ink">
                {c.name}
              </span>
            ) : (
              <Link to={routeForPath(c.path)} className="truncate rounded-md px-1.5 py-1 text-ink-2 hover:bg-surface-2 hover:text-ink">
                {c.name}
              </Link>
            )}
          </span>
        );
      })}
    </nav>
  );
}

interface ItemHandlers {
  items: FileItem[];
  selected: string | null;
  onSelect: (p: string) => void;
  onOpen: (i: FileItem) => void;
  onMenu: (i: FileItem, x: number, y: number) => void;
}

function FileTable({ items, selected, onSelect, onOpen, onMenu, sort, onSort, sortable }: ItemHandlers & { sort: { by: SortBy; dir: SortDir }; onSort: (b: SortBy) => void; sortable: boolean }) {
  const Head = ({ by, label, className = "" }: { by: SortBy; label: string; className?: string }) => (
    <th scope="col" className={`h-9 px-3 font-medium ${className}`} aria-sort={sort.by === by ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}>
      {sortable ? (
        <button className="inline-flex items-center gap-1 hover:text-ink" onClick={(e) => (e.stopPropagation(), onSort(by))}>
          {label}
          {sort.by === by && (sort.dir === "asc" ? <ArrowUp size={12} /> : <ArrowDown size={12} />)}
        </button>
      ) : (
        label
      )}
    </th>
  );
  return (
    <table className="w-full table-fixed border-separate border-spacing-0 text-[13.5px]">
      <thead className="sticky top-0 z-10 bg-bg/95 text-left text-xs text-ink-3 backdrop-blur">
        <tr className="[&>th]:border-b [&>th]:border-line">
          <Head by="name" label="Name" className="pl-5" />
          <Head by="mtime" label="Modified" className="hidden w-36 sm:table-cell" />
          <Head by="size" label="Size" className="hidden w-28 text-right md:table-cell" />
          <Head by="type" label="Kind" className="hidden w-36 lg:table-cell" />
        </tr>
      </thead>
      <tbody>
        {items.map((item) => {
          const sel = item.path === selected;
          return (
            <tr
              key={item.path}
              id={rowId(item.path)}
              aria-selected={sel}
              tabIndex={-1}
              className={`group cursor-default select-none ${sel ? "bg-accent-soft" : "hover:bg-surface-2/70"}`}
              onClick={(e) => (e.stopPropagation(), onSelect(item.path))}
              onDoubleClick={() => onOpen(item)}
              onContextMenu={(e) => (e.preventDefault(), onMenu(item, e.clientX, e.clientY))}
            >
              <td className="border-b border-line py-1.5 pl-5 pr-3">
                <span className="flex min-w-0 items-center gap-3">
                  <ListThumb item={item} />
                  <span className="truncate text-ink" title={item.name}>
                    {item.name}
                  </span>
                  <button
                    className="ml-auto shrink-0 rounded-md p-1 text-ink-3 hover:bg-surface hover:text-ink sm:hidden"
                    aria-label={`Actions for ${item.name}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                      onMenu(item, r.left, r.bottom);
                    }}
                  >
                    <MoreHorizontal size={16} />
                  </button>
                </span>
              </td>
              <td className="tabular hidden border-b border-line px-3 text-ink-2 sm:table-cell">{formatDate(item.modifiedAt)}</td>
              <td className="tabular hidden border-b border-line px-3 text-right text-ink-2 md:table-cell">{item.isDir ? "" : formatBytes(item.size)}</td>
              <td className="hidden truncate border-b border-line px-3 text-ink-2 lg:table-cell">{fileKind(item.name, item.isDir).label}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function FileGrid({ items, selected, onSelect, onOpen, onMenu }: ItemHandlers) {
  return (
    <ul className="grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-2 p-4 md:p-5" role="listbox" aria-label="Files">
      {items.map((item) => {
        const sel = item.path === selected;
        return (
          <li
            key={item.path}
            id={rowId(item.path)}
            role="option"
            aria-selected={sel}
            className={`flex cursor-default select-none flex-col gap-2 rounded-xl border p-1.5 pb-2.5 ${
              sel ? "border-accent/40 bg-accent-soft" : "border-transparent hover:bg-surface-2/70"
            }`}
            onClick={(e) => (e.stopPropagation(), onSelect(item.path))}
            onDoubleClick={() => onOpen(item)}
            onContextMenu={(e) => (e.preventDefault(), onMenu(item, e.clientX, e.clientY))}
          >
            <GridThumb item={item} />
            <span className="px-1">
              <span className="line-clamp-2 break-words text-[13px] leading-snug text-ink" title={item.name}>
                {item.name}
              </span>
              <span className="tabular mt-0.5 block text-[11.5px] text-ink-3">{item.isDir ? formatDate(item.modifiedAt) : formatBytes(item.size)}</span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function ContextMenu({ x, y, item, onOpen, onDownload, onDetails }: { x: number; y: number; item: FileItem; onOpen: () => void; onDownload: () => void; onDetails: () => void }) {
  const left = Math.min(x, window.innerWidth - 210);
  const top = Math.min(y, window.innerHeight - 150);
  const btn = "flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-[13px] text-ink hover:bg-surface-2";
  const media = mediaKind(item.name, item.isDir);
  return (
    <div role="menu" className="fixed z-50 w-52 rounded-xl border border-line bg-surface p-1 shadow-pop" style={{ left, top }}>
      {(item.isDir || media) && (
        <button role="menuitem" className={btn} onClick={onOpen} autoFocus>
          {item.isDir ? <FolderOpen size={15} /> : media === "video" || media === "audio" ? <Play size={15} /> : <Eye size={15} />}
          {item.isDir ? "Open" : media === "video" || media === "audio" ? "Play" : "View"}
        </button>
      )}
      {!item.isDir && (
        <button role="menuitem" className={btn} onClick={onDownload} autoFocus={!media}>
          <Download size={15} /> Download
        </button>
      )}
      <button role="menuitem" className={btn} onClick={onDetails}>
        <Info size={15} /> Properties
      </button>
    </div>
  );
}

function DetailsPanel({ item, onClose }: { item: FileItem; onClose: () => void }) {
  const kind = fileKind(item.name, item.isDir);
  const rows: [string, string][] = [
    ["Kind", kind.label],
    ...(item.isDir ? [] : ([["Size", item.size !== undefined ? `${formatBytes(item.size)} (${item.size.toLocaleString()} bytes)` : "Unknown"]] as [string, string][])),
    ["Modified", formatDateFull(item.modifiedAt)],
    ["Created", formatDateFull(item.createdAt)],
    ["Location", item.path.slice(0, item.path.lastIndexOf("/")) || "/"],
  ];
  if (item.access) {
    const perms = [item.access.read && "read", item.access.write && "write", item.access.delete && "delete"].filter(Boolean).join(", ");
    rows.push(["Your access", perms ? `Can ${perms}` : "No access"]);
  }
  return (
    <aside className="fixed inset-y-0 right-0 z-40 w-80 max-w-full overflow-y-auto border-l border-line bg-surface p-5 shadow-pop lg:static lg:shadow-none" aria-label="Properties">
      <div className="flex items-start justify-between">
        <FileIcon name={item.name} isDir={item.isDir} size="lg" />
        <IconButton label="Close properties" onClick={onClose}>
          <X size={17} />
        </IconButton>
      </div>
      <h2 className="mt-3 break-words text-base font-semibold leading-snug">{item.name}</h2>
      <dl className="mt-4 space-y-3 text-[13px]">
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt className="text-ink-3">{k}</dt>
            <dd className="tabular mt-0.5 break-words text-ink">{v}</dd>
          </div>
        ))}
      </dl>
      {item.access && <p className="mt-4 text-xs text-ink-3">Access is decided by DSM each time you act.</p>}
      {!item.isDir && (
        <Button className="mt-5 w-full" onClick={() => download(item)}>
          <Download size={15} /> Download
        </Button>
      )}
    </aside>
  );
}

function LoadingState({ view }: { view: View }) {
  if (view === "grid")
    return (
      <div className="grid grid-cols-[repeat(auto-fill,minmax(132px,1fr))] gap-2 p-5" aria-busy="true" aria-label="Loading">
        {Array.from({ length: 12 }, (_, i) => (
          <div key={i} className="flex flex-col items-center gap-3 px-2 pb-3 pt-5">
            <div className="skeleton h-14 w-14 rounded-xl" />
            <div className="skeleton h-3 w-20" />
          </div>
        ))}
      </div>
    );
  return (
    <div className="px-5 pt-11" aria-busy="true" aria-label="Loading">
      {Array.from({ length: 9 }, (_, i) => (
        <div key={i} className="flex h-11 items-center gap-3 border-b border-line">
          <div className="skeleton h-8 w-8 rounded-lg" />
          <div className="skeleton h-3" style={{ width: `${30 + ((i * 37) % 35)}%` }} />
        </div>
      ))}
    </div>
  );
}

function EmptyState({ filtered, root }: { filtered: boolean; root: boolean }) {
  return (
    <div className="flex flex-col items-center px-6 py-24 text-center">
      <span className="mb-4 inline-flex h-14 w-14 items-center justify-center rounded-2xl bg-surface-2 text-ink-3">
        {filtered ? <Search size={24} strokeWidth={1.5} /> : <FolderOpen size={26} strokeWidth={1.5} />}
      </span>
      <p className="font-medium">{filtered ? "Nothing matches that filter" : root ? "No shared folders" : "This folder is empty"}</p>
      <p className="mt-1 max-w-xs text-sm text-ink-2">
        {filtered
          ? "The filter only checks names in this folder."
          : root
            ? "Your DSM account doesn't have access to any shared folders. Ask your NAS administrator to grant access."
            : "Files added to this folder on your NAS will appear here."}
      </p>
    </div>
  );
}

function ErrorState({ error, onRetry }: { error: ApiError; onRetry: () => void }) {
  const title =
    error.code === "FORBIDDEN" ? "You don't have access to this folder" : error.code === "NOT_FOUND" ? "This folder doesn't exist" : error.code === "DSM_UNREACHABLE" ? "Can't reach your NAS" : "Couldn't load this folder";
  return (
    <div className="flex flex-col items-center px-6 py-24 text-center" role="alert">
      <p className="font-medium">{title}</p>
      <p className="mt-1 max-w-sm text-sm text-ink-2">{error.message}</p>
      <div className="mt-5 flex gap-2">
        <Link to="/browse">
          <Button>All folders</Button>
        </Link>
        {error.code !== "FORBIDDEN" && error.code !== "NOT_FOUND" && (
          <Button variant="primary" onClick={onRetry}>
            Try again
          </Button>
        )}
      </div>
    </div>
  );
}

function UserFooter() {
  const { username, signOut } = useAuth();
  const [theme, setTheme] = useTheme();
  const [busy, setBusy] = useState(false);
  const info = useQuery({ queryKey: ["info"], queryFn: endpoints.info, staleTime: 5 * 60_000 });
  const opts: { v: ThemePref; icon: typeof Sun; label: string }[] = [
    { v: "light", icon: Sun, label: "Light theme" },
    { v: "dark", icon: Moon, label: "Dark theme" },
    { v: "system", icon: Monitor, label: "Match system" },
  ];
  return (
    <div className="border-t border-line p-3">
      <div className="flex items-center gap-2.5 px-1">
        <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent-soft text-[13px] font-semibold uppercase text-accent" aria-hidden>
          {username?.[0] ?? "?"}
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[13px] font-medium">{username}</p>
          <p className="truncate text-xs text-ink-3">{info.data?.hostname ?? "Synology NAS"}</p>
        </div>
        <IconButton
          label="Sign out"
          onClick={async () => {
            setBusy(true);
            await signOut();
          }}
          disabled={busy}
        >
          <LogOut size={16} />
        </IconButton>
      </div>
      <div className="mt-3 flex rounded-lg bg-surface-2 p-0.5" role="radiogroup" aria-label="Theme">
        {opts.map(({ v, icon: I, label }) => (
          <button
            key={v}
            role="radio"
            aria-checked={theme === v}
            aria-label={label}
            title={label}
            onClick={() => setTheme(v)}
            className={`flex h-7 flex-1 items-center justify-center rounded-md ${theme === v ? "bg-surface text-ink shadow-sm" : "text-ink-3 hover:text-ink"}`}
          >
            <I size={14} />
          </button>
        ))}
      </div>
    </div>
  );
}
