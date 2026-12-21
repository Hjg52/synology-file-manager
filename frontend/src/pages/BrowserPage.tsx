import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown, ArrowUp, ChevronLeft, ChevronRight, Clock, Copy, Download, Eye, FileArchive, FolderInput, FolderLock, FolderOpen, FolderPlus, HardDrive, Info, KeyRound, LayoutGrid, List, Lock, LockOpen, LogOut, Menu, Monitor, Moon,
  MoreHorizontal, Pencil, Play, Plus, RefreshCw, Search, Star, StarOff, Sun, Trash2, Upload, X,
  ShieldCheck, EyeOff, PieChart,
} from "lucide-react";
import { ApiError, endpoints, isLocked, type FileItem, type SortBy, type SortDir } from "../api/client";
import { useAuth } from "../lib/auth";
import { useTheme, type ThemePref } from "../lib/theme";
import { forgetSealedPaths, formatBytes, formatDate, formatDateFull, pathCrumbs, pathFromState, stateFor } from "../lib/format";
import { LockDialog, LockSettingsDialog, UnlockDialog } from "../components/LockDialogs";
import { EncryptionDialog } from "../components/EncryptionDialog";
import { StorageDialog } from "../components/StorageDialog";
import { PasskeysDialog } from "../components/PasskeysDialog";
import { DevicesDialog } from "../components/DevicesDialog";
import { TrashDialog } from "../components/TrashDialog";
import { BatchRenameDialog } from "../components/BatchRenameDialog";
import { FileIcon, fileKind } from "../components/FileIcon";
import { GridThumb, ListThumb } from "../components/Thumb";
import { Viewer } from "../components/Viewer";
import { mediaKind } from "../lib/media";
import { Button, IconButton, Logo } from "../components/ui";
import { ConfirmDialog, FolderPicker, NameDialog } from "../components/Dialogs";
import { ActivityPanel } from "../components/ActivityPanel";
import { useActivity } from "../lib/activity";

const PAGE = 200;
type View = "list" | "grid";

export function BrowserPage() {
  const { panic } = useAuth();
  // The current folder lives in this tab's history entry (history.state), not
  // in the URL: the address bar always shows /browse, so folder names never
  // reach browser history, synced history, autocomplete or screenshots of the
  // address bar. Back/forward and reload still work.
  const location = useLocation();
  const path = pathFromState(location.state);
  const routerNavigate = useNavigate();
  // `secret`: a folder inside an unlocked locked folder. Its history entry
  // only resolves until the page reloads (which locks everything again).
  const navigate = useCallback((p: string | null, secret = false) => routerNavigate("/browse", { state: stateFor(p, secret), replace: false }), [routerNavigate]);
  const qc = useQueryClient();
  const activity = useActivity();
  const [navOpen, setNavOpen] = useState(false);
  const [view, setView] = useState<View>(() => (localStorage.getItem("view") as View) || "list");
  const [sort, setSort] = useState<{ by: SortBy; dir: SortDir }>({ by: "name", dir: "asc" });
  const [filter, setFilter] = useState("");
  // Phones: the filter box is hidden behind a search button to leave room for the folder name.
  const [mobileSearch, setMobileSearch] = useState(false);
  /** Keyboard cursor and range anchor. */
  const [cursor, setCursor] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [details, setDetails] = useState<FileItem | null>(null);
  const [menu, setMenu] = useState<{ items: FileItem[]; x: number; y: number } | null>(null);
  const [newMenu, setNewMenu] = useState(false);
  const [viewing, setViewing] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [search, setSearch] = useState<{ query: string; id: string; root: string } | null>(null);
  const [dragging, setDragging] = useState(false);
  /** Something was unlocked since the page loaded: offer "Lock all". */
  const [unlockedAny, setUnlockedAny] = useState(false);
  const [recents, pushRecent] = useRecents();
  const filterRef = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => localStorage.setItem("view", view), [view]);
  // The Recently deleted timer, if it's on, runs at most once a day while signed in (TD-039).
  useEffect(() => void endpoints.trashAuto().catch(() => undefined), []);
  useEffect(() => {
    setFilter("");
    setCursor(null);
    setPicked(new Set());
    setDetails(null);
    setNavOpen(false);
    setViewing(null);
    setSearch((s) => {
      if (s) void endpoints.searchClear(s.id).catch(() => undefined);
      return null;
    });
  }, [path]);

  const shares = useQuery({ queryKey: ["shares"], queryFn: endpoints.shares });
  const favs = useQuery({ queryKey: ["favourites"], queryFn: endpoints.favourites, staleTime: 60_000 });
  const listing = useInfiniteQuery({
    queryKey: ["list", path, sort.by, sort.dir],
    enabled: path !== null && !search,
    initialPageParam: 0,
    queryFn: ({ pageParam }) => endpoints.list({ path: path!, offset: pageParam, limit: PAGE, sortBy: sort.by, sortDir: sort.dir }),
    getNextPageParam: (last) => (last.offset + last.items.length < last.total ? last.offset + last.items.length : undefined),
  });
  const results = useQuery({
    queryKey: ["search", search?.id],
    enabled: Boolean(search),
    queryFn: () => endpoints.searchList(search!.id),
    refetchInterval: (q) => (q.state.data?.finished ? false : 1000),
    staleTime: Infinity,
  });

  const allItems: FileItem[] = useMemo(() => {
    if (search) return results.data?.items ?? [];
    if (path === null) return shares.data?.items ?? [];
    return listing.data?.pages.flatMap((p) => p.items) ?? [];
  }, [path, shares.data, listing.data, search, results.data]);

  const items = useMemo(() => {
    const f = search ? "" : filter.trim().toLowerCase();
    return f ? allItems.filter((i) => i.name.toLowerCase().includes(f)) : allItems;
  }, [allItems, filter, search]);

  const inLock = path !== null && !search && Boolean(listing.data?.pages[0]?.inLock);
  const lockedErr = (listing.error as ApiError | null)?.code === "LOCKED";
  // A history entry pointing inside a folder that is locked again: go to the top.
  useEffect(() => {
    if (lockedErr) routerNavigate("/browse", { state: null, replace: true });
  }, [lockedErr, routerNavigate]);

  const total = search ? results.data?.total : path === null ? shares.data?.total : listing.data?.pages[0]?.total;
  const loading = search ? results.isLoading : path === null ? shares.isLoading : listing.isLoading;
  const error = (search ? results.error : path === null ? shares.error : listing.error) as ApiError | null;
  const selection = useMemo(() => items.filter((i) => picked.has(i.path)), [items, picked]);
  const favPaths = useMemo(() => new Set(favs.data?.items.map((f) => f.path)), [favs.data]);
  const atRoot = path === null && !search;

  const viewable = useMemo(() => items.filter((i) => mediaKind(i.name, i.isDir)), [items]);

  const open = useCallback(
    (item: FileItem) => {
      if (isLocked(item)) return setDialog({ type: "unlock", item });
      if (item.isDir) return navigate(item.path, inLock || item.lock?.state === "unlocked");
      if (!inLock) pushRecent(item);
      if (mediaKind(item.name, item.isDir)) setViewing(item.path);
      else download(item);
    },
    [navigate, pushRecent, inLock],
  );

  const select = useCallback(
    (p: string, mods: { toggle?: boolean; range?: boolean } = {}) => {
      // Locked folders are placeholders: they can't be selected or acted on.
      if (p.startsWith("locked:")) return;
      if (mods.range && cursor) {
        const a = items.findIndex((i) => i.path === cursor);
        const b = items.findIndex((i) => i.path === p);
        if (a >= 0 && b >= 0) {
          const [lo, hi] = a < b ? [a, b] : [b, a];
          setPicked(new Set(items.slice(lo, hi + 1).filter((i) => !isLocked(i)).map((i) => i.path)));
          return;
        }
      }
      setCursor(p);
      if (mods.toggle) {
        setPicked((prev) => {
          const next = new Set(prev);
          if (next.has(p)) next.delete(p);
          else next.add(p);
          return next;
        });
      } else setPicked(new Set([p]));
    },
    [cursor, items],
  );
  const clearSelection = () => (setPicked(new Set()), setCursor(null));

  // --- Actions ----------------------------------------------------------------
  const refreshList = () => qc.invalidateQueries({ queryKey: ["list"] });
  const renameItems = (list: FileItem[]) => setDialog(list.length === 1 ? { type: "rename", item: list[0]! } : { type: "batchRename", items: list });
  const downloadItems = (list: FileItem[]) => {
    if (list.length === 1 && !list[0]!.isDir) return download(list[0]!);
    navigateTo(endpoints.archiveUrl(list.map((i) => i.ref)));
  };
  const toggleFavourite = async (item: FileItem) => {
    if (favPaths.has(item.path)) await endpoints.removeFavourite(item.path);
    else await endpoints.addFavourite(item.path, item.isDir);
    void qc.invalidateQueries({ queryKey: ["favourites"] });
  };
  const doDelete = (list: FileItem[]) =>
    void activity.runTask("delete", list.length === 1 ? `Delete ${list[0]!.name}` : `Delete ${list.length} items`, () => endpoints.remove(list.map((i) => i.path))).then(
      (ok) => ok && setPicked(new Set()),
    );
  const doTransfer = (mode: "copy" | "move", list: FileItem[], dest: string) => {
    const what = list.length === 1 ? list[0]!.name : `${list.length} items`;
    void activity.runTask(mode, `${mode === "copy" ? "Copy" : "Move"} ${what} to ${dest.slice(dest.lastIndexOf("/") + 1)}`, () =>
      endpoints.transfer({ paths: list.map((i) => i.path), dest, mode }),
    );
  };
  const startUpload = (files: FileList | File[] | null) => {
    if (!path || !files || !files.length) return;
    activity.upload(path, Array.from(files));
  };
  const runSearch = async () => {
    const q = filter.trim();
    if (!path || !q) return;
    if (search) void endpoints.searchClear(search.id).catch(() => undefined);
    try {
      const { searchId } = await endpoints.searchStart(path, q);
      clearSelection();
      setSearch({ query: q, id: searchId, root: path });
      setMobileSearch(false);
    } catch (e) {
      setDialog({ type: "error", message: (e as ApiError).message });
    }
  };
  const endSearch = () => {
    if (search) void endpoints.searchClear(search.id).catch(() => undefined);
    setSearch(null);
    setFilter("");
    clearSelection();
  };

  useEffect(() => setMobileSearch(false), [path]);

  // Keyboard: arrows move, Enter opens, Backspace goes up, "/" filters, "i" details,
  // Delete deletes, F2 renames, Ctrl/Cmd+A selects all.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (viewing || dialog) return;
      const target = e.target as HTMLElement;
      const typing = target.tagName === "INPUT" || target.tagName === "TEXTAREA";
      if (e.key === "Escape") {
        setMenu(null);
        setNewMenu(false);
        if (typing) (target as HTMLInputElement).blur();
        else clearSelection();
        return;
      }
      if (typing) return;
      if (e.key === "/") {
        e.preventDefault();
        filterRef.current?.focus();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
        e.preventDefault();
        setPicked(new Set(items.filter((i) => !isLocked(i)).map((i) => i.path)));
        return;
      }
      const idx = items.findIndex((i) => i.path === cursor);
      if (["ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft"].includes(e.key)) {
        if (!items.length) return;
        e.preventDefault();
        const step = e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : -1;
        const next = items[Math.max(0, Math.min(items.length - 1, idx === -1 ? 0 : idx + step))]!;
        if (isLocked(next)) setPicked(e.shiftKey ? (p) => p : new Set());
        else if (e.shiftKey) setPicked((p) => new Set([...p, next.path]));
        else setPicked(new Set([next.path]));
        setCursor(next.path);
        document.getElementById(rowId(next.path))?.scrollIntoView({ block: "nearest" });
      } else if (e.key === "Enter" && idx >= 0) {
        open(items[idx]!);
      } else if (e.key === "Backspace" && path && !search) {
        e.preventDefault();
        const parent = path.slice(0, path.lastIndexOf("/"));
        navigate(parent || null);
      } else if (e.key === "i" && idx >= 0) {
        setDetails(items[idx]!);
      } else if ((e.key === "Delete" || (e.key === "Backspace" && e.metaKey)) && selection.length && !atRoot) {
        e.preventDefault();
        setDialog({ type: "delete", items: selection });
      } else if (e.key === "F2" && selection.length && !atRoot) {
        e.preventDefault();
        renameItems(selection);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [items, cursor, open, path, navigate, viewing, dialog, selection, atRoot, search]);

  useEffect(() => {
    if (!menu && !newMenu) return;
    const close = () => (setMenu(null), setNewMenu(false));
    window.addEventListener("click", close);
    window.addEventListener("scroll", close, true);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [menu, newMenu]);

  const showMenu = (item: FileItem, x: number, y: number) => {
    if (isLocked(item)) return setMenu({ items: [item], x, y });
    // Right-clicking inside a multi-selection acts on the whole selection.
    if (picked.has(item.path) && picked.size > 1) setMenu({ items: selection, x, y });
    else {
      select(item.path);
      setMenu({ items: [item], x, y });
    }
  };

  const currentShare = (search?.root ?? path)?.split("/")[1];
  const afterLockChange = () => {
    void qc.invalidateQueries({ queryKey: ["list"] });
    void qc.invalidateQueries({ queryKey: ["shares"] });
    void qc.invalidateQueries({ queryKey: ["favourites"] });
    void qc.invalidateQueries({ queryKey: ["recents"] });
    void qc.invalidateQueries({ queryKey: ["picker"] });
  };
  const lockAllNow = async () => {
    await endpoints.lockAll().catch(() => undefined);
    setUnlockedAny(false);
    forgetSealedPaths();
    setViewing(null);
    setDetails(null);
    if (inLock) routerNavigate("/browse", { state: null, replace: true });
    afterLockChange();
  };
  const lockOneNow = async (item: FileItem) => {
    await endpoints.lockOne(item.lock!.id).catch(() => undefined);
    afterLockChange();
  };
  const canWrite = path !== null && !search;
  const handlers: ItemHandlers = {
    items,
    isSelected: (p) => picked.has(p),
    // One click opens folders and pictures/videos. Shift, Ctrl or Cmd click
    // (or right click, or the checkbox) selects. Other files select on one
    // click and download on a double click, so nothing downloads by accident.
    onClick: (item, e) => {
      if (e.detail > 1) return; // second click of a double click: already handled
      if (e.shiftKey || e.ctrlKey || e.metaKey) return select(item.path, { toggle: true });
      if (item.isDir || mediaKind(item.name, item.isDir)) return open(item);
      select(item.path);
    },
    onDoubleClick: (item) => {
      if (!item.isDir && !mediaKind(item.name, item.isDir)) open(item);
    },
    onToggle: (p) => select(p, { toggle: true }),
    onMenu: showMenu,
    showPath: Boolean(search),
  };

  return (
    <div className="flex h-full">
      {/* Sidebar */}
      <div className={`fixed inset-0 z-30 bg-black/30 md:hidden ${navOpen ? "" : "hidden"}`} onClick={() => setNavOpen(false)} aria-hidden />
      <aside
        className={`fixed inset-y-0 left-0 z-40 flex w-64 flex-col border-r border-line bg-surface pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pt-[env(safe-area-inset-top)] transition-transform md:static md:p-0 md:translate-x-0 ${
          navOpen ? "translate-x-0" : "-translate-x-full"
        }`}
        aria-label="Navigation"
      >
        <div className="flex h-14 items-center justify-between px-4">
          <Link replace={false} to="/browse" aria-label="All folders">
            <Logo />
          </Link>
          <IconButton label="Close menu" className="md:hidden" onClick={() => setNavOpen(false)}>
            <X size={18} />
          </IconButton>
        </div>
        <nav className="flex-1 overflow-y-auto px-2 pb-4">
          <Link replace={false} to="/browse" className={navCls(path === null && !search)}>
            <HardDrive size={16} strokeWidth={1.75} aria-hidden /> All folders
          </Link>
          <button className={`${navCls(false)} w-full`} onClick={() => (setNavOpen(false), setDialog({ type: "storage" }))}>
            <PieChart size={16} strokeWidth={1.75} aria-hidden /> Storage
          </button>
          <button className={`${navCls(false)} w-full`} onClick={() => (setNavOpen(false), setDialog({ type: "trash" }))}>
            <Trash2 size={16} strokeWidth={1.75} aria-hidden /> Recently deleted
          </button>
          <p className="mb-1 mt-5 px-2.5 text-xs font-medium text-ink-3">Shared folders</p>
          {shares.isLoading && (
            <div className="space-y-2 px-2.5 pt-1">
              {[0, 1, 2].map((i) => (
                <div key={i} className="skeleton h-5" style={{ width: `${70 - i * 12}%` }} />
              ))}
            </div>
          )}
          {shares.data?.items.map((s) =>
            isLocked(s) ? (
              <button key={s.path} className={`${navCls(false)} w-full`} onClick={() => setDialog({ type: "unlock", item: s })}>
                <FileIcon name={s.name} isDir size="sm" locked />
                <span className="truncate">{s.name}</span>
              </button>
            ) : (
            <Link key={s.path} replace={false} to="/browse" state={{ path: s.path }} className={navCls(currentShare === s.name)}>
              <FileIcon name={s.name} isDir size="sm" />
              <span className="truncate">{s.name}</span>
            </Link>
            ),
          )}
          {shares.data && shares.data.items.length === 0 && <p className="px-2.5 text-[13px] text-ink-3">Your account can't see any shared folders.</p>}

          {Boolean(favs.data?.items.length) && (
            <>
              <p className="mb-1 mt-5 px-2.5 text-xs font-medium text-ink-3">Favourites</p>
              {favs.data!.items.map((f) => (
                <button
                  key={f.path}
                  className={`${navCls(f.isDir && path === f.path)} w-full`}
                  title={isLocked(f) ? undefined : f.path}
                  onClick={() => (isLocked(f) ? setDialog({ type: "unlock", item: { ...f, isDir: true } }) : f.isDir ? navigate(f.path, f.lock?.state === "unlocked") : open({ name: f.name, path: f.path, ref: f.ref, isDir: false }))}
                >
                  <Star size={15} strokeWidth={1.75} className="shrink-0 text-accent" aria-hidden />
                  <span className="truncate">{f.name}</span>
                </button>
              ))}
            </>
          )}
          {recents.length > 0 && (
            <>
              <p className="mb-1 mt-5 px-2.5 text-xs font-medium text-ink-3">Recently opened</p>
              {recents.slice(0, 6).map((r) => (
                <button key={r.path} className={`${navCls(false)} w-full`} title={r.path} onClick={() => open(r)}>
                  <Clock size={15} strokeWidth={1.75} className="shrink-0 text-ink-3" aria-hidden />
                  <span className="truncate">{r.name}</span>
                </button>
              ))}
            </>
          )}
        </nav>
        <UserFooter />
      </aside>

      {/* Main */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="relative z-20 flex h-14 shrink-0 items-center gap-1 sm:gap-2 border-b border-line bg-surface/80 px-3 backdrop-blur md:px-5">
          <IconButton label="Open menu" className="shrink-0 md:hidden" onClick={() => setNavOpen(true)}>
            <Menu size={18} />
          </IconButton>
          {path !== null && !search && (
            <IconButton label="Up one level" className="-ml-1 shrink-0 sm:hidden" onClick={() => navigate(path.slice(0, path.lastIndexOf("/")) || null, inLock)}>
              <ChevronLeft size={18} />
            </IconButton>
          )}
          {search ? (
            <div className="flex min-w-0 items-center gap-2 text-[13.5px]">
              <span className="truncate">
                Results for <span className="font-medium">“{search.query}”</span> in {search.root}
              </span>
              <Button size="sm" variant="ghost" onClick={endSearch}>
                <X size={14} /> Close search
              </Button>
            </div>
          ) : (
            <>
              <Breadcrumbs path={lockedErr ? null : path} secret={inLock} />
              {inLock && listing.data?.pages[0]?.encrypted && (
                <span className="ml-2 inline-flex shrink-0 items-center gap-1 rounded-full bg-accent-soft px-2 py-0.5 text-[11.5px] font-medium text-ink" title="Stored encrypted on the NAS">
                  <ShieldCheck size={12} /> <span className="max-sm:sr-only">Encrypted</span>
                </span>
              )}
            </>
          )}
          <div className="ml-auto flex shrink-0 items-center gap-1 sm:gap-1.5">
            {path !== null && !search && (
              <IconButton
                label="Search this folder"
                className="sm:hidden"
                onClick={() => {
                  // Synchronous render so the field can be focused inside the tap (iOS only opens the keyboard then).
                  flushSync(() => setMobileSearch(true));
                  filterRef.current?.focus();
                }}
              >
                <Search size={16} />
              </IconButton>
            )}
            {path !== null && (
              <form
                className={
                  mobileSearch
                    ? "absolute inset-0 z-30 flex items-center gap-2 bg-surface px-3 sm:static sm:z-auto sm:block sm:bg-transparent sm:px-0"
                    : "hidden sm:block"
                }
                onSubmit={(e) => {
                  e.preventDefault();
                  void runSearch();
                }}
              >
                <label className="relative block min-w-0 flex-1">
                  <span className="sr-only">Filter this folder, or press Enter to search inside it</span>
                  <Search size={15} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-3" aria-hidden />
                  <input
                    ref={filterRef}
                    value={filter}
                    onChange={(e) => setFilter(e.target.value)}
                    onKeyDown={(e) => e.key === "Escape" && setMobileSearch(false)}
                    placeholder="Filter, or Enter to search"
                    enterKeyHint="search"
                    type="search"
                    className="h-9 w-full rounded-lg border border-line bg-surface-2 pl-8 pr-3 text-[13px] text-ink placeholder:text-ink-3 focus:border-accent focus:bg-surface focus:outline-none sm:h-8 sm:w-56 sm:pr-8 lg:w-64 [&::-webkit-search-cancel-button]:hidden"
                  />
                  <kbd className="pointer-events-none absolute right-2 top-1/2 hidden -translate-y-1/2 rounded border border-line px-1 text-[11px] text-ink-3 sm:block">/</kbd>
                </label>
                <Button
                  size="sm"
                  variant="ghost"
                  type="button"
                  className="shrink-0 sm:hidden"
                  onClick={() => {
                    setFilter("");
                    setMobileSearch(false);
                  }}
                >
                  Cancel
                </Button>
              </form>
            )}
            {canWrite && (
              <div className="relative">
                <Button size="sm" variant="primary" onClick={(e) => (e.stopPropagation(), setNewMenu((v) => !v))} aria-haspopup="menu" aria-expanded={newMenu}>
                  <Plus size={15} /> <span className="hidden sm:inline">New</span>
                </Button>
                {newMenu && (
                  <div role="menu" className="absolute right-0 top-10 z-50 w-48 rounded-xl border border-line bg-surface p-1 shadow-pop">
                    <button role="menuitem" className={MENU_BTN} onClick={() => setDialog({ type: "newFolder" })} autoFocus>
                      <FolderPlus size={15} /> New folder
                    </button>
                    <button role="menuitem" className={MENU_BTN} onClick={() => fileInput.current?.click()}>
                      <Upload size={15} /> Upload files
                    </button>
                  </div>
                )}
                <input ref={fileInput} type="file" multiple hidden onChange={(e) => (startUpload(e.target.files), (e.target.value = ""))} />
              </div>
            )}
            <IconButton label={view === "list" ? "Grid view" : "List view"} className="sm:hidden" onClick={() => setView(view === "list" ? "grid" : "list")}>
              {view === "list" ? <LayoutGrid size={15} /> : <List size={16} />}
            </IconButton>
            <div className="hidden rounded-lg border border-line p-0.5 sm:flex" role="group" aria-label="View">
              <IconButton label="List view" active={view === "list"} onClick={() => setView("list")} className="h-7 w-7">
                <List size={16} />
              </IconButton>
              <IconButton label="Grid view" active={view === "grid"} onClick={() => setView("grid")} className="h-7 w-7">
                <LayoutGrid size={15} />
              </IconButton>
            </div>
            {unlockedAny && (
              <IconButton label="Lock all unlocked folders now" onClick={() => void lockAllNow()}>
                <LockOpen size={15} />
              </IconButton>
            )}
            <IconButton label="Panic: hide everything and sign out (or press Esc three times)" onClick={panic} className="text-danger">
              <EyeOff size={15} />
            </IconButton>
            {/* Phones: lists refresh on their own when the app comes back to the front, and space is short. */}
            <IconButton label="Refresh" className="max-sm:hidden" onClick={() => (search ? results.refetch() : path === null ? shares.refetch() : listing.refetch())}>
              <RefreshCw size={15} className={listing.isFetching || shares.isFetching || (search && !results.data?.finished) ? "animate-spin" : ""} />
            </IconButton>
          </div>
        </header>

        {selection.length > 0 && (
          <SelectionBar
            count={selection.length}
            readOnly={atRoot}
            onClear={clearSelection}
            onDownload={() => downloadItems(selection)}
            onCopy={() => setDialog({ type: "transfer", mode: "copy", items: selection })}
            onMove={() => setDialog({ type: "transfer", mode: "move", items: selection })}
            onRename={() => renameItems(selection)}
            onDelete={() => setDialog({ type: "delete", items: selection })}
          />
        )}

        <div className="flex min-h-0 flex-1">
          <main
            className="relative min-w-0 flex-1 overflow-y-auto"
            onClick={clearSelection}
            onDragOver={(e) => {
              if (!canWrite || !e.dataTransfer.types.includes("Files")) return;
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={(e) => e.currentTarget === e.target && setDragging(false)}
            onDrop={(e) => {
              if (!canWrite) return;
              e.preventDefault();
              setDragging(false);
              startUpload(e.dataTransfer.files);
            }}
          >
            {dragging && (
              <div className="pointer-events-none absolute inset-3 z-20 flex items-center justify-center rounded-2xl border-2 border-dashed border-accent bg-accent-soft/80">
                <p className="flex items-center gap-2 text-sm font-medium text-ink">
                  <Upload size={18} /> Drop to upload to {path?.slice(path.lastIndexOf("/") + 1)}
                </p>
              </div>
            )}
            {error ? (
              <ErrorState error={error} onRetry={() => (search ? results.refetch() : path === null ? shares.refetch() : listing.refetch())} />
            ) : loading ? (
              <LoadingState view={view} />
            ) : items.length === 0 ? (
              search ? (
                results.data?.finished ? (
                  <EmptyState kind="search" />
                ) : (
                  <LoadingState view={view} />
                )
              ) : (
                <EmptyState kind={filter ? "filtered" : path === null ? "root" : "empty"} />
              )
            ) : view === "list" ? (
              <FileTable
                {...handlers}
                sort={sort}
                sortable={path !== null && !search}
                onSort={(by) => setSort((s) => ({ by, dir: s.by === by && s.dir === "asc" ? "desc" : "asc" }))}
                allSelected={selection.length > 0 && selection.length === items.filter((i) => !isLocked(i)).length}
                onSelectAll={(on) => setPicked(on ? new Set(items.filter((i) => !isLocked(i)).map((i) => i.path)) : new Set())}
              />
            ) : (
              <FileGrid {...handlers} />
            )}
            {path !== null && !search && listing.hasNextPage && !filter && (
              <div className="flex justify-center py-6">
                <Button onClick={(e) => (e.stopPropagation(), listing.fetchNextPage())} loading={listing.isFetchingNextPage}>
                  Load more
                </Button>
              </div>
            )}
            {total !== undefined && !error && !loading && (
              <p className="tabular px-5 pb-6 pt-2 text-xs text-ink-3">
                {search
                  ? `${total} ${total === 1 ? "match" : "matches"}${results.data?.finished ? "" : ", still searching"}`
                  : filter
                    ? `${items.length} of ${allItems.length} shown. Press Enter to search subfolders too.`
                    : `${total} ${total === 1 ? "item" : "items"}`}
                {path !== null && !search && allItems.length < (total ?? 0) && !filter ? `, ${allItems.length} loaded` : ""}
              </p>
            )}
          </main>
          {details && <DetailsPanel item={details} favourite={favPaths.has(details.path)} onFavourite={() => void toggleFavourite(details)} onClose={() => setDetails(null)} />}
        </div>
      </div>

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={menu.items}
          readOnly={atRoot}
          favourite={menu.items.length === 1 && favPaths.has(menu.items[0]!.path)}
          onOpen={() => open(menu.items[0]!)}
          onDownload={() => downloadItems(menu.items)}
          onDetails={() => setDetails(menu.items[0]!)}
          onRename={() => renameItems(menu.items)}
          onCopy={() => setDialog({ type: "transfer", mode: "copy", items: menu.items })}
          onMove={() => setDialog({ type: "transfer", mode: "move", items: menu.items })}
          onDelete={() => setDialog({ type: "delete", items: menu.items })}
          onFavourite={() => void toggleFavourite(menu.items[0]!)}
          onShowInFolder={search ? () => navigate(parentOf(menu.items[0]!.path)) : undefined}
          onLock={search ? undefined : () => setDialog({ type: "lock", item: menu.items[0]! })}
          onUnlock={() => setDialog({ type: "unlock", item: menu.items[0]! })}
          onLockNow={() => void lockOneNow(menu.items[0]!)}
          onLockSettings={() => setDialog({ type: "lockSettings", item: menu.items[0]! })}
          onEncryption={() => setDialog({ type: "encryption", item: menu.items[0]! })}
        />
      )}

      {dialog?.type === "newFolder" && path && (
        <NameDialog
          title="New folder"
          label={`Name for the new folder in ${path.slice(path.lastIndexOf("/") + 1)}`}
          action="Create folder"
          onClose={() => setDialog(null)}
          onSubmit={async (name) => {
            await endpoints.createFolder(path, name);
            await refreshList();
          }}
        />
      )}
      {dialog?.type === "rename" && (
        <NameDialog
          title={`Rename ${dialog.item.isDir ? "folder" : "file"}`}
          label="New name"
          initial={dialog.item.name}
          action="Rename"
          onClose={() => setDialog(null)}
          onSubmit={async (name) => {
            await endpoints.rename(dialog.item.path, name);
            clearSelection();
            await refreshList();
            if (search) void results.refetch();
            if (favPaths.has(dialog.item.path)) {
              await endpoints.removeFavourite(dialog.item.path);
              await endpoints.addFavourite(parentOf(dialog.item.path) + "/" + name, dialog.item.isDir);
              void qc.invalidateQueries({ queryKey: ["favourites"] });
            }
          }}
        />
      )}
      {dialog?.type === "batchRename" && (
        <BatchRenameDialog
          items={dialog.items}
          onRenamed={() => {
            clearSelection();
            if (search) void results.refetch();
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.type === "delete" && (
        <ConfirmDialog
          title={dialog.items.length === 1 ? `Delete ${dialog.items[0]!.isDir ? "folder" : "file"}?` : `Delete ${dialog.items.length} items?`}
          action="Delete"
          danger
          onConfirm={() => doDelete(dialog.items)}
          onClose={() => setDialog(null)}
        >
          {dialog.items.length === 1 ? (
            <p>
              <span className="font-medium text-ink">{dialog.items[0]!.name}</span>
              {dialog.items[0]!.isDir ? " and everything inside it" : ""} will be deleted from your NAS.
            </p>
          ) : (
            <p>{dialog.items.length} items, including everything inside any folders, will be deleted from your NAS.</p>
          )}
          <p className="mt-2">If the shared folder has a Recycle Bin enabled in DSM, you can restore deleted items from Recently deleted.</p>
        </ConfirmDialog>
      )}
      {dialog?.type === "transfer" && (
        <FolderPicker
          title={`${dialog.mode === "copy" ? "Copy" : "Move"} ${dialog.items.length === 1 ? dialog.items[0]!.name : `${dialog.items.length} items`} to…`}
          action={dialog.mode === "copy" ? "Copy here" : "Move here"}
          start={search ? search.root : path}
          exclude={dialog.items.filter((i) => i.isDir).map((i) => i.path)}
          onPick={(dest) => doTransfer(dialog.mode, dialog.items, dest)}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.type === "error" && (
        <ConfirmDialog title="That didn't work" action="OK" onConfirm={() => undefined} onClose={() => setDialog(null)}>
          {dialog.message}
        </ConfirmDialog>
      )}

      {dialog?.type === "lock" && <LockDialog item={dialog.item} onDone={() => (clearSelection(), afterLockChange())} onClose={() => setDialog(null)} />}
      {dialog?.type === "unlock" && (
        <UnlockDialog
          item={dialog.item}
          onClose={() => setDialog(null)}
          onUnlocked={(real) => {
            setUnlockedAny(true);
            afterLockChange();
            navigate(real, true);
          }}
        />
      )}
      {dialog?.type === "lockSettings" && <LockSettingsDialog item={dialog.item} onDone={afterLockChange} onClose={() => setDialog(null)} />}
      {dialog?.type === "trash" && <TrashDialog onClose={() => setDialog(null)} />}
      {dialog?.type === "storage" && (
        <StorageDialog
          onClose={() => setDialog(null)}
          onShowFolder={(p) => {
            setDialog(null);
            // Sealed: the folder may be inside an unlocked folder, so it isn't kept after a reload.
            navigate(p, true);
          }}
        />
      )}
      {dialog?.type === "encryption" && <EncryptionDialog item={dialog.item} onChanged={afterLockChange} onClose={() => setDialog(null)} />}

      {viewing && viewable.length > 0 && <Viewer items={viewable} startPath={viewing} onClose={() => setViewing(null)} />}
      <ActivityPanel />
    </div>
  );
}

type Dialog =
  | { type: "newFolder" }
  | { type: "rename"; item: FileItem }
  | { type: "batchRename"; items: FileItem[] }
  | { type: "delete"; items: FileItem[] }
  | { type: "transfer"; mode: "copy" | "move"; items: FileItem[] }
  | { type: "error"; message: string }
  | { type: "lock"; item: FileItem }
  | { type: "unlock"; item: FileItem }
  | { type: "lockSettings"; item: FileItem }
  | { type: "encryption"; item: FileItem }
  | { type: "storage" }
  | { type: "trash" };

const MENU_BTN = "flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-[13px] text-ink hover:bg-surface-2 disabled:opacity-40";
const navCls = (active: boolean) =>
  `flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-left text-[13.5px] ${active ? "bg-accent-soft font-medium text-ink" : "text-ink-2 hover:bg-surface-2 hover:text-ink"}`;
const parentOf = (p: string) => p.slice(0, p.lastIndexOf("/"));

/**
 * Recently opened files, kept per user on the server (not in browser storage,
 * so names don't stay behind on a shared computer after sign-out).
 */
function useRecents(): [FileItem[], (i: FileItem) => void] {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["recents"], queryFn: endpoints.recents, staleTime: 60_000 });
  const push = useCallback(
    (i: FileItem) => {
      // Optimistic: show it at the top straight away.
      qc.setQueryData<{ items: FileItem[] }>(["recents"], (d) => ({ items: [{ ...i, isDir: false }, ...(d?.items ?? []).filter((x) => x.path !== i.path)].slice(0, 12) }));
      void endpoints
        .addRecent(i.path, i.modifiedAt)
        .catch(() => undefined)
        .finally(() => void qc.invalidateQueries({ queryKey: ["recents"] }));
    },
    [qc],
  );
  return [q.data?.items ?? [], push];
}

function navigateTo(url: string) {
  const a = document.createElement("a");
  a.href = url;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function SelectionBar(p: {
  count: number;
  readOnly: boolean;
  onClear: () => void;
  onDownload: () => void;
  onCopy: () => void;
  onMove: () => void;
  onRename: () => void;
  onDelete: () => void;
}) {
  return (
    <div className="flex h-11 shrink-0 items-center gap-1 overflow-x-auto border-b border-line bg-accent-soft/60 px-3 md:px-5" role="toolbar" aria-label="Selection actions">
      <IconButton label="Clear selection" onClick={p.onClear} className="h-7 w-7">
        <X size={15} />
      </IconButton>
      <p className="tabular mr-2 shrink-0 text-[13px] font-medium" aria-live="polite">
        {p.count} selected
      </p>
      <Button size="sm" variant="ghost" onClick={p.onDownload}>
        <Download size={15} /> <span className="hidden sm:inline">Download</span>
      </Button>
      {!p.readOnly && (
        <>
          <Button size="sm" variant="ghost" onClick={p.onCopy}>
            <Copy size={15} /> <span className="hidden sm:inline">Copy to</span>
          </Button>
          <Button size="sm" variant="ghost" onClick={p.onMove}>
            <FolderInput size={15} /> <span className="hidden sm:inline">Move to</span>
          </Button>
          <Button size="sm" variant="ghost" onClick={p.onRename}>
            <Pencil size={15} /> <span className="hidden sm:inline">Rename</span>
          </Button>
          <Button size="sm" variant="ghost" onClick={p.onDelete} className="text-danger hover:text-danger">
            <Trash2 size={15} /> <span className="hidden sm:inline">Delete</span>
          </Button>
        </>
      )}
    </div>
  );
}

function download(item: FileItem) {
  // A plain navigation: the browser streams the file straight to disk, so
  // large files never sit in page memory. The cookie authorises it.
  const a = document.createElement("a");
  a.href = endpoints.downloadUrl(item.ref);
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

const rowId = (p: string) => "item-" + encodeURIComponent(p);

function Breadcrumbs({ path, secret }: { path: string | null; secret: boolean }) {
  const crumbs = path ? pathCrumbs(path) : [];
  return (
    <nav aria-label="Breadcrumb" className="flex min-w-0 items-center text-[13.5px]">
      <Link replace={false} to="/browse" className={`shrink-0 rounded-md px-1.5 py-1 ${crumbs.length ? "hidden sm:inline text-ink-2 hover:bg-surface-2 hover:text-ink" : "font-medium text-ink"}`}>
        All folders
      </Link>
      {crumbs.map((c, i) => {
        const last = i === crumbs.length - 1;
        // On phones show only the current folder (the back button goes up).
        const hideSm = last ? "flex" : "hidden sm:flex";
        return (
          <span key={c.path} className={`${hideSm} min-w-0 items-center`}>
            <ChevronRight size={14} className="shrink-0 text-ink-3 max-sm:hidden" aria-hidden />
            {last ? (
              <span aria-current="page" className="truncate rounded-md px-1.5 py-1 font-medium text-ink">
                {c.name}
              </span>
            ) : (
              <Link replace={false} to="/browse" state={stateFor(c.path, secret)} className="truncate rounded-md px-1.5 py-1 text-ink-2 hover:bg-surface-2 hover:text-ink">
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
  isSelected: (p: string) => boolean;
  onClick: (i: FileItem, e: React.MouseEvent) => void;
  onDoubleClick: (i: FileItem) => void;
  onToggle: (p: string) => void;
  onMenu: (i: FileItem, x: number, y: number) => void;
  /** Search results: show where each item lives. */
  showPath?: boolean;
}

function Check({ checked, label, onChange, className = "" }: { checked: boolean; label: string; onChange: () => void; className?: string }) {
  return (
    <input
      type="checkbox"
      checked={checked}
      aria-label={label}
      onChange={onChange}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      className={`h-4 w-4 shrink-0 cursor-pointer rounded border-line accent-[var(--accent)] ${className}`}
    />
  );
}

function FileTable({
  items, isSelected, onClick, onDoubleClick, onToggle, onMenu, showPath, sort, onSort, sortable, allSelected, onSelectAll,
}: ItemHandlers & { sort: { by: SortBy; dir: SortDir }; onSort: (b: SortBy) => void; sortable: boolean; allSelected: boolean; onSelectAll: (on: boolean) => void }) {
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
  const any = items.some((i) => isSelected(i.path));
  return (
    <table className="w-full table-fixed border-separate border-spacing-0 text-[13.5px]">
      <thead className="sticky top-0 z-10 bg-bg/95 text-left text-xs text-ink-3 backdrop-blur">
        <tr className="[&>th]:border-b [&>th]:border-line">
          <th scope="col" className="h-9 w-10 pl-4">
            <Check checked={allSelected} label="Select all" onChange={() => onSelectAll(!allSelected)} />
          </th>
          <Head by="name" label="Name" className="pl-1" />
          <Head by="mtime" label="Modified" className="hidden w-36 sm:table-cell" />
          <Head by="size" label="Size" className="hidden w-28 text-right md:table-cell" />
          <Head by="type" label="Kind" className="hidden w-36 lg:table-cell" />
        </tr>
      </thead>
      <tbody>
        {items.map((item) => {
          const sel = isSelected(item.path);
          return (
            <tr
              key={item.path}
              id={rowId(item.path)}
              aria-selected={sel}
              tabIndex={-1}
              className={`group cursor-pointer select-none ${sel ? "bg-accent-soft" : "hover:bg-surface-2/70"}`}
              onClick={(e) => (e.stopPropagation(), onClick(item, e))}
              onDoubleClick={() => onDoubleClick(item)}
              onContextMenu={(e) => (e.preventDefault(), e.stopPropagation(), onMenu(item, e.clientX, e.clientY))}
            >
              <td className="border-b border-line py-1.5 pl-4">
                {!isLocked(item) && <Check
                  checked={sel}
                  label={`Select ${item.name}`}
                  onChange={() => onToggle(item.path)}
                  className={sel || any ? "" : "opacity-0 focus:opacity-100 group-hover:opacity-100 max-sm:opacity-100"}
                />}
              </td>
              <td className="border-b border-line py-1.5 pl-1 pr-3">
                <span className="flex min-w-0 items-center gap-3">
                  <ListThumb item={item} />
                  <span className="min-w-0">
                    <span className="block truncate text-ink" title={item.name}>
                      {item.name}
                    </span>
                    {showPath && <span className="block truncate text-xs text-ink-3">{item.path.slice(0, item.path.lastIndexOf("/"))}</span>}
                  </span>
                  <button
                    className="ml-auto shrink-0 rounded-md p-1 text-ink-3 hover:bg-surface hover:text-ink sm:opacity-0 sm:group-hover:opacity-100 sm:focus:opacity-100"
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
              <td className="hidden truncate border-b border-line px-3 text-ink-2 lg:table-cell">{item.lock ? (isLocked(item) ? "Locked folder" : "Unlocked folder") : fileKind(item.name, item.isDir).label}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function FileGrid({ items, isSelected, onClick, onDoubleClick, onToggle, onMenu, showPath }: ItemHandlers) {
  const any = items.some((i) => isSelected(i.path));
  return (
    <ul className="grid grid-cols-[repeat(auto-fill,minmax(130px,1fr))] gap-2 p-3 sm:grid-cols-[repeat(auto-fill,minmax(150px,1fr))] sm:p-4 md:p-5" role="listbox" aria-label="Files" aria-multiselectable="true">
      {items.map((item) => {
        const sel = isSelected(item.path);
        return (
          <li
            key={item.path}
            id={rowId(item.path)}
            role="option"
            aria-selected={sel}
            className={`group relative flex cursor-pointer select-none flex-col gap-2 rounded-xl border p-1.5 pb-2.5 ${
              sel ? "border-accent/40 bg-accent-soft" : "border-transparent hover:bg-surface-2/70"
            }`}
            onClick={(e) => (e.stopPropagation(), onClick(item, e))}
            onDoubleClick={() => onDoubleClick(item)}
            onContextMenu={(e) => (e.preventDefault(), e.stopPropagation(), onMenu(item, e.clientX, e.clientY))}
          >
            {!isLocked(item) && <Check
              checked={sel}
              label={`Select ${item.name}`}
              onChange={() => onToggle(item.path)}
              className={`absolute left-3 top-3 z-10 ${sel || any ? "" : "opacity-0 focus:opacity-100 group-hover:opacity-100"}`}
            />}
            <GridThumb item={item} />
            <span className="px-1">
              <span className="line-clamp-2 break-words text-[13px] leading-snug text-ink" title={item.name}>
                {item.name}
              </span>
              <span className="tabular mt-0.5 block truncate text-[11.5px] text-ink-3">
                {showPath ? item.path.slice(0, item.path.lastIndexOf("/")) : item.isDir ? formatDate(item.modifiedAt) : formatBytes(item.size)}
              </span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function ContextMenu(p: {
  x: number;
  y: number;
  items: FileItem[];
  readOnly: boolean;
  favourite: boolean;
  onOpen: () => void;
  onDownload: () => void;
  onDetails: () => void;
  onRename: () => void;
  onCopy: () => void;
  onMove: () => void;
  onDelete: () => void;
  onFavourite: () => void;
  onShowInFolder?: () => void;
  onLock?: () => void;
  onUnlock: () => void;
  onLockNow: () => void;
  onLockSettings: () => void;
  onEncryption: () => void;
}) {
  const one = p.items.length === 1 ? p.items[0]! : null;
  if (one && isLocked(one)) {
    return (
      <div role="menu" className="fixed z-50 w-52 rounded-xl border border-line bg-surface p-1 shadow-pop" style={{ left: Math.max(4, Math.min(p.x, window.innerWidth - 220)), top: Math.max(4, Math.min(p.y, window.innerHeight - 60)) }}>
        <button role="menuitem" className={MENU_BTN} onClick={p.onUnlock} autoFocus>
          <KeyRound size={15} /> Unlock…
        </button>
      </div>
    );
  }
  const left = Math.min(p.x, window.innerWidth - 220);
  const top = Math.min(p.y, window.innerHeight - (p.readOnly ? 220 : 400));
  const media = one ? mediaKind(one.name, one.isDir) : null;
  const play = media === "video" || media === "audio";
  return (
    <div role="menu" className="fixed z-50 w-52 rounded-xl border border-line bg-surface p-1 shadow-pop" style={{ left: Math.max(4, left), top: Math.max(4, top) }}>
      {one && (one.isDir || media) && (
        <button role="menuitem" className={MENU_BTN} onClick={p.onOpen} autoFocus>
          {one.isDir ? <FolderOpen size={15} /> : play ? <Play size={15} /> : <Eye size={15} />}
          {one.isDir ? "Open" : play ? "Play" : "View"}
        </button>
      )}
      {p.onShowInFolder && (
        <button role="menuitem" className={MENU_BTN} onClick={p.onShowInFolder}>
          <FolderOpen size={15} /> Show in folder
        </button>
      )}
      <button role="menuitem" className={MENU_BTN} onClick={p.onDownload} autoFocus={Boolean(one && !one.isDir && !media)}>
        {one && !one.isDir ? <Download size={15} /> : <FileArchive size={15} />}
        {one && !one.isDir ? "Download" : "Download as zip"}
      </button>
      {!p.readOnly && (
        <>
          <div className="my-1 border-t border-line" />
          <button role="menuitem" className={MENU_BTN} onClick={p.onRename}>
            <Pencil size={15} /> {one ? "Rename" : `Rename ${p.items.length} items…`}
          </button>
          <button role="menuitem" className={MENU_BTN} onClick={p.onCopy}>
            <Copy size={15} /> Copy to…
          </button>
          <button role="menuitem" className={MENU_BTN} onClick={p.onMove}>
            <FolderInput size={15} /> Move to…
          </button>
          <button role="menuitem" className={`${MENU_BTN} text-danger`} onClick={p.onDelete}>
            <Trash2 size={15} /> Delete{p.items.length > 1 ? ` ${p.items.length} items` : ""}
          </button>
        </>
      )}
      {one && (
        <>
          <div className="my-1 border-t border-line" />
          <button role="menuitem" className={MENU_BTN} onClick={p.onFavourite}>
            {p.favourite ? <StarOff size={15} /> : <Star size={15} />} {p.favourite ? "Remove from favourites" : "Add to favourites"}
          </button>
          <button role="menuitem" className={MENU_BTN} onClick={p.onDetails}>
            <Info size={15} /> Properties
          </button>
        </>
      )}
      {one?.lock?.state === "unlocked" ? (
        <>
          <div className="my-1 border-t border-line" />
          <button role="menuitem" className={MENU_BTN} onClick={p.onLockNow}>
            <Lock size={15} /> Lock now
          </button>
          <button role="menuitem" className={MENU_BTN} onClick={p.onLockSettings}>
            <KeyRound size={15} /> Lock settings…
          </button>
          <button role="menuitem" className={MENU_BTN} onClick={p.onEncryption}>
            <ShieldCheck size={15} /> Encryption…
          </button>
        </>
      ) : (
        one?.isDir &&
        p.onLock && (
          <>
            <div className="my-1 border-t border-line" />
            <button role="menuitem" className={MENU_BTN} onClick={p.onLock}>
              <FolderLock size={15} /> Lock with password…
            </button>
          </>
        )
      )}
    </div>
  );
}

function DetailsPanel({ item, favourite, onFavourite, onClose }: { item: FileItem; favourite: boolean; onFavourite: () => void; onClose: () => void }) {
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
    <aside className="fixed inset-y-0 right-0 z-40 w-80 max-w-full overflow-y-auto border-l border-line bg-surface p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom))] pt-[calc(1.25rem+env(safe-area-inset-top))] shadow-pop lg:static lg:p-5 lg:shadow-none" aria-label="Properties">
      <div className="flex items-start justify-between">
        <FileIcon name={item.name} isDir={item.isDir} size="lg" />
        <div className="flex">
          <IconButton label={favourite ? "Remove from favourites" : "Add to favourites"} onClick={onFavourite} active={favourite}>
            <Star size={16} className={favourite ? "fill-current text-accent" : ""} />
          </IconButton>
          <IconButton label="Close properties" onClick={onClose}>
            <X size={17} />
          </IconButton>
        </div>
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
      <Button className="mt-5 w-full" onClick={() => (item.isDir ? navigateTo(endpoints.archiveUrl([item.ref])) : download(item))}>
        {item.isDir ? <FileArchive size={15} /> : <Download size={15} />} {item.isDir ? "Download as zip" : "Download"}
      </Button>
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

function EmptyState({ kind }: { kind: "filtered" | "root" | "empty" | "search" }) {
  const copy = {
    filtered: ["Nothing matches that filter", "The filter only checks names in this folder. Press Enter to search subfolders too."],
    search: ["No matches", "Nothing in this folder or its subfolders has that in its name."],
    root: ["No shared folders", "Your DSM account doesn't have access to any shared folders. Ask your NAS administrator to grant access."],
    empty: ["This folder is empty", "Drop files here, or use New to upload or create a folder."],
  }[kind];
  return (
    <div className="flex flex-col items-center px-6 py-24 text-center">
      <span className="mb-4 inline-flex h-14 w-14 items-center justify-center rounded-2xl bg-surface-2 text-ink-3">
        {kind === "filtered" || kind === "search" ? <Search size={24} strokeWidth={1.5} /> : <FolderOpen size={26} strokeWidth={1.5} />}
      </span>
      <p className="font-medium">{copy[0]}</p>
      <p className="mt-1 max-w-xs text-sm text-ink-2">{copy[1]}</p>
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
        <Link replace={false} to="/browse">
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
  const { username, signOut, signOutEverywhere } = useAuth();
  const activity = useActivity();
  const [theme, setTheme] = useTheme();
  const [busy, setBusy] = useState(false);
  const [showPasskeys, setShowPasskeys] = useState(false);
  const [showDevices, setShowDevices] = useState(false);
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
            if (activity.busy && !window.confirm("Uploads or file operations are still running. Signing out will stop them. Sign out anyway?")) return;
            setBusy(true);
            await signOut();
          }}
          disabled={busy}
        >
          <LogOut size={16} />
        </IconButton>
      </div>
      <button
        className="mt-2 w-full rounded-md px-1 py-1 text-left text-xs text-ink-3 hover:text-ink disabled:opacity-40"
        disabled={busy}
        onClick={async () => {
          if (!window.confirm("Sign out on every browser and device where you're signed in?")) return;
          setBusy(true);
          await signOutEverywhere();
        }}
      >
        Sign out everywhere
      </button>
      <button className="w-full rounded-md px-1 py-1 text-left text-xs text-ink-3 hover:text-ink" onClick={() => setShowDevices(true)}>
        Signed-in devices
      </button>
      <button className="w-full rounded-md px-1 py-1 text-left text-xs text-ink-3 hover:text-ink" onClick={() => setShowPasskeys(true)}>
        Passkeys
      </button>
      {showDevices && createPortal(<DevicesDialog onClose={() => setShowDevices(false)} />, document.body)}
      {/* Portal: the sidebar is a transformed drawer on phones, which would trap a fixed dialog inside it. */}
      {showPasskeys && createPortal(<PasskeysDialog onClose={() => setShowPasskeys(false)} />, document.body)}
      <div className="mt-2 flex rounded-lg bg-surface-2 p-0.5" role="radiogroup" aria-label="Theme">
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
