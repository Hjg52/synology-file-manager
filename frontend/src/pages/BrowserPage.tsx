import { memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal, flushSync } from "react-dom";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown, ArrowUp, Check as CheckMark, ChevronDown, ChevronLeft, ChevronRight, Clock, Copy, Download, Eye, FileArchive, FolderInput, FolderLock, FolderOpen, FolderPlus, HardDrive, Info, KeyRound, LayoutGrid, List, Lock, LockOpen, LogOut, Menu, Monitor, Moon,
  MoreHorizontal, Pencil, Play, Plus, RefreshCw, Search, Star, Sun, Trash2, Upload, X,
  ShieldCheck, EyeOff, PieChart, CopyCheck,
} from "lucide-react";
import { ApiError, endpoints, isLocked, type FileItem, type SortBy, type SortDir } from "../api/client";
import { useAuth } from "../lib/auth";
import { useTheme, type ThemePref } from "../lib/theme";
import { forgetSealedPaths, formatBytes, formatDate, formatDateFull, pathCrumbs, pathFromState, stateFor } from "../lib/format";
import { LockDialog, LockSettingsDialog, UnlockDialog } from "../components/LockDialogs";
import { EncryptionDialog } from "../components/EncryptionDialog";
import { StorageDialog } from "../components/StorageDialog";
import { DuplicatesDialog, type DuplicateRun } from "../components/DuplicatesDialog";
import { PasskeysDialog } from "../components/PasskeysDialog";
import { DevicesDialog } from "../components/DevicesDialog";
import { TrashDialog } from "../components/TrashDialog";
import { BatchRenameDialog } from "../components/BatchRenameDialog";
import { FileIcon, fileKind } from "../components/FileIcon";
import { GridThumb, ListThumb } from "../components/Thumb";
import { TextEditor } from "../components/TextEditor";
import { Viewer } from "../components/Viewer";
import { SlideshowDialog } from "../components/SlideshowDialog";
import { canSlideshow, mediaKind } from "../lib/media";
import { CHUNK_ROWS, RowChunk, revealItem } from "../components/RowChunk";
import { Button, IconButton, Logo } from "../components/ui";
import { ConfirmDialog, FolderPicker, NameDialog } from "../components/Dialogs";
import { ActivityPanel } from "../components/ActivityPanel";
import { useActivity, useActivityActions } from "../lib/activity";
import { useFavourites } from "../lib/favourites";
import { pulse, spotlight } from "../lib/motion";
import { Collapse, IconSwap } from "../components/motion";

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
  // Only the actions: progress ticks several times a second during uploads and must not re-render the list.
  const activity = useActivityActions();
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
  /** A slideshow of picked items. Kept apart from the list, so a refresh doesn't disturb it. */
  const [show, setShow] = useState<{ items: FileItem[]; loop: boolean } | null>(null);
  /** Text file open in the editor. Kept when the folder underneath changes (browser Back), so edits aren't lost. */
  const [editing, setEditing] = useState<FileItem | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  /** Outlives the dialog, so looking at a file in its folder doesn't lose the results. */
  const duplicateRun = useRef<DuplicateRun | null>(null);
  const [search, setSearch] = useState<{ query: string; id: string; root: string } | null>(null);
  const [dragging, setDragging] = useState(false);
  /** Something was unlocked since the page loaded: offer "Lock all". */
  const [unlockedAny, setUnlockedAny] = useState(false);
  /** Being deleted or moved right now: dimmed, and only gone once the NAS says so. */
  const [working, setWorking] = useState<Set<string>>(() => new Set());
  /** Item to point out once it shows up in the list (just created, renamed or looked up). */
  const pointOut = useRef<{ path: string; until: number } | null>(null);
  const [recents, pushRecent] = useRecents();
  const mainRef = useRef<HTMLElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => localStorage.setItem("view", view), [view]);
  // The Recently deleted timer, if it's on, runs at most once a day while signed in (TD-041).
  useEffect(() => void endpoints.trashAuto().catch(() => undefined), []);
  useEffect(() => {
    setFilter("");
    setCursor(null);
    setPicked(new Set());
    setDetails(null);
    setNavOpen(false);
    setViewing(null);
    setWorking(new Set());
    setShow(null);
    setSearch((s) => {
      if (s) void endpoints.searchClear(s.id).catch(() => undefined);
      return null;
    });
  }, [path]);

  const shares = useQuery({ queryKey: ["shares"], queryFn: endpoints.shares });
  const favs = useFavourites(useCallback((e: Error) => setDialog({ type: "error", message: e.message }), []));
  const listing = useInfiniteQuery({
    queryKey: ["list", path, sort.by, sort.dir],
    enabled: path !== null && !search,
    initialPageParam: 0,
    queryFn: ({ pageParam }) => endpoints.list({ path: path!, offset: pageParam, limit: PAGE, sortBy: sort.by, sortDir: sort.dir }),
    getNextPageParam: (last) => (last.offset + last.items.length < last.total ? last.offset + last.items.length : undefined),
    // Changing the sort keeps the current rows (dimmed) until the new order
    // arrives. Only within one folder: another folder's rows must never show.
    placeholderData: (prev, prevQuery) => (prevQuery?.queryKey[1] === path ? prev : undefined),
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

  // Deferred: typing stays immediate while a long list catches up.
  const listFilter = useDeferredValue(filter);
  const items = useMemo(() => {
    const f = search ? "" : listFilter.trim().toLowerCase();
    return f ? allItems.filter((i) => i.name.toLowerCase().includes(f)) : allItems;
  }, [allItems, listFilter, search]);

  const inLock = path !== null && !search && Boolean(listing.data?.pages[0]?.inLock);
  // Not while fetching: the error may be left over from before the folder was unlocked again.
  const lockedErr = (listing.error as ApiError | null)?.code === "LOCKED" && !listing.isFetching;
  // A history entry pointing inside a folder that is locked again: go to the top.
  useEffect(() => {
    if (!lockedErr) return;
    // Locked (perhaps from another device): nothing from inside stays on screen.
    setEditing(null);
    routerNavigate("/browse", { state: null, replace: true });
  }, [lockedErr, routerNavigate]);

  const total = search ? results.data?.total : path === null ? shares.data?.total : listing.data?.pages[0]?.total;
  const loading = search ? results.isLoading : path === null ? shares.isLoading : listing.isLoading;
  const error = (search ? results.error : path === null ? shares.error : listing.error) as ApiError | null;
  const selection = useMemo(() => items.filter((i) => picked.has(i.path)), [items, picked]);
  const favPaths = favs.paths;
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

  // Stage the focus: after creating, renaming or looking up an item, bring its
  // row into view and light it up once, so nobody has to hunt for it.
  useEffect(() => {
    const want = pointOut.current;
    if (!want || !items.some((i) => i.path === want.path)) return;
    pointOut.current = null;
    if (Date.now() > want.until) return;
    const el = document.getElementById(rowId(want.path));
    revealItem(el);
    spotlight(el);
  }, [items]);
  const pointOutNext = (p: string) => (pointOut.current = { path: p, until: Date.now() + 10_000 });

  // Load the next page shortly before the end of the list is reached. The
  // button stays for keyboards, and takes over if a page fails to load.
  const moreRef = useRef<HTMLDivElement>(null);
  const canAutoLoad = listing.hasNextPage && !listing.isFetchingNextPage && !listing.isFetchNextPageError && !listing.isPlaceholderData;
  const { fetchNextPage } = listing;
  useEffect(() => {
    if (!canAutoLoad || !moreRef.current || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && void fetchNextPage(), { root: mainRef.current, rootMargin: "800px 0px" });
    io.observe(moreRef.current);
    return () => io.disconnect();
  }, [canAutoLoad, fetchNextPage, filter, search]);

  // --- Actions ----------------------------------------------------------------
  const refreshList = () => qc.invalidateQueries({ queryKey: ["list"] });
  const renameItems = (list: FileItem[]) => setDialog(list.length === 1 ? { type: "rename", item: list[0]! } : { type: "batchRename", items: list });
  const downloadItems = (list: FileItem[]) => {
    if (list.length === 1 && !list[0]!.isDir) return download(list[0]!);
    navigateTo(endpoints.archiveUrl(list.map((i) => i.ref)));
  };
  const slideshowOf = (list: FileItem[]) => {
    const slides = list.filter(canSlideshow);
    return slides.length > 1 ? () => setDialog({ type: "slideshow", items: slides, skipped: list.length - slides.length }) : undefined;
  };
  const toggleFavourite = (item: FileItem) => {
    pulse(document.getElementById(rowId(item.path))?.querySelector("[data-thumb]"));
    void favs.toggle(item);
  };
  /** Dim the items while the NAS works on them; bring them back if it fails. */
  const whileWorking = async (list: FileItem[], task: Promise<boolean>) => {
    const mark = (on: boolean) =>
      setWorking((w) => {
        const next = new Set(w);
        for (const i of list) on ? next.add(i.path) : next.delete(i.path);
        return next;
      });
    mark(true);
    clearSelection();
    setDetails(null);
    const ok = await task;
    // Search results aren't re-read from the NAS, so finished items stay dimmed there.
    if (ok && search) return;
    // Joins the refresh the task already started, rather than asking the NAS twice.
    await qc.refetchQueries({ queryKey: ["list"], type: "active" }, { cancelRefetch: false });
    mark(false);
  };
  const doDelete = (list: FileItem[]) =>
    void whileWorking(
      list,
      activity.runTask("delete", list.length === 1 ? `Delete ${list[0]!.name}` : `Delete ${list.length} items`, () => endpoints.remove(list.map((i) => i.path))),
    );
  const doTransfer = (mode: "copy" | "move", list: FileItem[], dest: string) => {
    const what = list.length === 1 ? list[0]!.name : `${list.length} items`;
    const task = activity.runTask(mode, `${mode === "copy" ? "Copy" : "Move"} ${what} to ${dest.slice(dest.lastIndexOf("/") + 1)}`, () =>
      endpoints.transfer({ paths: list.map((i) => i.path), dest, mode }),
    );
    if (mode === "move") void whileWorking(list, task);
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
    setWorking(new Set());
    setFilter("");
    clearSelection();
  };

  useEffect(() => setMobileSearch(false), [path]);

  const toggleDetails = (item: FileItem) => setDetails((d) => (d?.path === item.path ? null : item));

  // Keyboard: arrows move, Enter opens, Backspace goes up, "/" filters, "i" details,
  // Delete deletes, F2 renames, Ctrl/Cmd+A selects all.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (viewing || editing || show || dialog) return;
      const target = e.target as HTMLElement;
      // A ticked checkbox keeps focus but takes no text, so shortcuts still apply.
      const typing = (target.tagName === "INPUT" && (target as HTMLInputElement).type !== "checkbox") || target.tagName === "TEXTAREA";
      if (e.key === "Escape") {
        setMenu(null);
        setNewMenu(false);
        if (typing) (target as HTMLInputElement).blur();
        else {
          clearSelection();
          setDetails(null);
        }
        return;
      }
      if (typing) return;
      // Enter on a focused button or link belongs to that control, not to the list.
      if (e.key === "Enter" && target.closest("button, a")) return;
      if (e.key === "/") {
        e.preventDefault();
        flushSync(() => setMobileSearch(true)); // folded away on narrow screens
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
        revealItem(document.getElementById(rowId(next.path)));
      } else if (e.key === "Enter" && idx >= 0) {
        open(items[idx]!);
      } else if (e.key === "Backspace" && path && !search) {
        e.preventDefault();
        const parent = path.slice(0, path.lastIndexOf("/"));
        navigate(parent || null);
      } else if (e.key === "i" && idx >= 0) {
        if (!isLocked(items[idx]!)) toggleDetails(items[idx]!);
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
  }, [items, cursor, open, path, navigate, viewing, editing, show, dialog, selection, atRoot, search]);

  useEffect(() => {
    if (!menu && !newMenu) return;
    const close = (e: Event) => {
      // Scrolling inside a tall menu isn't a reason to close it.
      if (e.type === "scroll" && e.target instanceof Element && e.target.closest("[role=menu]")) return;
      // On phones the menu is a sheet that doesn't hang on a row. A list still
      // coasting after a flick used to close it the moment it opened.
      if (e.type === "scroll" && window.matchMedia("(width < 40rem)").matches) return;
      setMenu(null);
      setNewMenu(false);
    };
    window.addEventListener("click", close);
    window.addEventListener("scroll", close, true);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [menu, newMenu]);

  const showMenu = (item: FileItem, x: number, y: number, viaButton = false) => {
    if (isLocked(item)) return setMenu({ items: [item], x, y });
    // Right-clicking inside a multi-selection acts on the whole selection.
    if (picked.has(item.path) && picked.size > 1) return setMenu({ items: selection, x, y });
    // The three dots only open the menu. Selecting as well left the item ticked
    // after the menu closed, with the selection toolbar in place of New.
    if (!viaButton) select(item.path);
    setMenu({ items: [item], x, y });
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
    setShow(null);
    setEditing(null);
    setDetails(null);
    if (inLock) routerNavigate("/browse", { state: null, replace: true });
    // Names from unlocked folders shouldn't linger in memory for a quick way back.
    qc.removeQueries({ queryKey: ["list"], type: "inactive" });
    afterLockChange();
  };
  const lockOneNow = async (item: FileItem) => {
    setDetails(null); // its properties must not stay on screen once it's locked
    await endpoints.lockOne(item.lock!.id).catch(() => undefined);
    afterLockChange();
  };
  const canWrite = path !== null && !search;
  // Rows are memoised, so what they are given must not change on every render:
  // `rowActions` is created once and always calls the newest version of these.
  const latest = useRef<RowActions>(null!);
  latest.current = {
    // One click opens folders and pictures/videos. Shift, Ctrl or Cmd click
    // (or right click, or the checkbox) selects. Other files select on one
    // click and download on a double click, so nothing downloads by accident.
    onClick: (item, e) => {
      if (e.detail > 1) return; // second click of a double click: already handled
      if (e.shiftKey || e.ctrlKey || e.metaKey) return select(item.path, { toggle: true });
      if (item.isDir || mediaKind(item.name, item.isDir)) return open(item);
      select(item.path);
      // Nothing to open in the app, so the row itself opens to show what it is
      // and offer the download (there is no double click on a phone).
      if (view === "list") toggleDetails(item);
    },
    onDoubleClick: (item) => {
      if (!item.isDir && !mediaKind(item.name, item.isDir)) open(item);
    },
    onToggle: (p) => select(p, { toggle: true }),
    onMenu: showMenu,
    onExpand: toggleDetails,
  };
  const [rowActions] = useState<RowActions>(() => ({
    onClick: (i, e) => latest.current.onClick(i, e),
    onDoubleClick: (i) => latest.current.onDoubleClick(i),
    onToggle: (p) => latest.current.onToggle(p),
    onMenu: (i, x, y, viaButton) => latest.current.onMenu(i, x, y, viaButton),
    onExpand: (i) => latest.current.onExpand(i),
  }));
  const listProps: ListProps = { items, picked, actions: rowActions, showPath: Boolean(search), working, favourites: favPaths };
  const refreshAll = () => (search ? results.refetch() : path === null ? shares.refetch() : listing.refetch());
  const selectable = items.filter((i) => !isLocked(i));
  const allSelected = selection.length > 0 && selection.length === selectable.length;
  const selectAll = (on: boolean) => setPicked(on ? new Set(selectable.map((i) => i.path)) : new Set());
  const sorting = {
    sort,
    sortable: path !== null && !search,
    onSort: (by: SortBy) => setSort((s) => ({ by, dir: s.by === by && s.dir === "asc" ? "desc" : "asc" })),
    allSelected,
    onSelectAll: selectAll,
  };
  const newMenuItems = (
    <>
      <button role="menuitem" className={MENU_BTN} onClick={() => setDialog({ type: "newFolder" })} autoFocus>
        <FolderPlus size={15} /> New folder
      </button>
      <button role="menuitem" className={MENU_BTN} onClick={() => fileInput.current?.click()}>
        <Upload size={15} /> Upload files
      </button>
    </>
  );

  return (
    <div className="flex h-full">
      {/* Sidebar */}
      <div className={`fixed inset-0 z-30 bg-black/30 transition-opacity duration-200 md:hidden ${navOpen ? "" : "pointer-events-none opacity-0"}`} onClick={() => setNavOpen(false)} aria-hidden />
      <aside
        className={`fixed inset-y-0 left-0 z-40 flex w-64 flex-col border-r border-line bg-surface pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pt-[env(safe-area-inset-top)] transition-[translate,visibility] duration-[240ms] ease-[var(--ease-out-soft)] md:static md:p-0 md:translate-x-0 ${
          navOpen ? "translate-x-0" : "-translate-x-full max-md:invisible" // invisible: off-screen links can't be tabbed to
        }`}
        aria-label="Navigation"
      >
        <div className="flex h-14 items-center justify-between px-4">
          <Link replace={false} to="/browse" aria-label="All folders" className="inline-flex items-center pointer-coarse:min-h-11">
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
          <button className={`${navCls(false)} w-full`} onClick={() => (setNavOpen(false), setDialog({ type: "duplicates" }))}>
            <CopyCheck size={16} strokeWidth={1.75} aria-hidden /> Find duplicates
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
          {shares.isError && !shares.data && <p className="px-2.5 text-[13px] text-danger">Couldn't load your shared folders.</p>}
          {shares.data && shares.data.items.length === 0 && <p className="px-2.5 text-[13px] text-ink-3">Your account can't see any shared folders.</p>}

          {favs.items.length > 0 && (
            <>
              <p className="mb-1 mt-5 px-2.5 text-xs font-medium text-ink-3">Favourites</p>
              {favs.items.map((f) => (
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
        <header className="relative z-20 flex h-14 shrink-0 items-center gap-1 sm:gap-2 border-b border-line bg-surface px-3 max-sm:gap-0 max-sm:px-1.5 md:px-5">
          <IconButton label="Open menu" className="shrink-0 md:hidden" onClick={() => setNavOpen(true)}>
            <Menu size={18} />
          </IconButton>
          {path !== null && !search && (
            <IconButton label="Up one level" className="shrink-0 sm:not-pointer-coarse:hidden lg:hidden" onClick={() => navigate(path.slice(0, path.lastIndexOf("/")) || null, inLock)}>
              <ChevronLeft size={18} />
            </IconButton>
          )}
          {search ? (
            <div className="flex min-w-0 items-center gap-2 text-[13.5px]">
              <span className="truncate">
                Results for <span className="font-medium">“{search.query}”</span> in {search.root}
              </span>
              <Button size="sm" variant="ghost" className="shrink-0 whitespace-nowrap" onClick={endSearch}>
                <X size={14} className="shrink-0" /> Close search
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
          <div className="ml-auto flex shrink-0 items-center gap-1 max-sm:gap-0 sm:gap-1.5">
            {path !== null && !search && (
              <IconButton
                label="Search this folder"
                // Phones and upright tablets: folded away, to leave room for the folder's name.
                className="sm:not-pointer-coarse:hidden lg:hidden"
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
                    ? "absolute inset-0 z-30 flex items-center gap-2 bg-surface px-3 sm:not-pointer-coarse:static sm:not-pointer-coarse:block sm:not-pointer-coarse:px-0 lg:static lg:block lg:px-0"
                    : "hidden sm:not-pointer-coarse:block lg:block"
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
                    className="h-9 w-full rounded-lg border border-line bg-surface-2 pl-8 pr-3 text-[13px] text-ink placeholder:text-ink-3 focus:border-accent focus:bg-surface focus:outline-none sm:h-8 sm:not-pointer-coarse:w-56 sm:pr-8 pointer-coarse:h-10 lg:w-64! [&::-webkit-search-cancel-button]:hidden"
                  />
                  <kbd className="pointer-events-none absolute right-2 top-1/2 hidden -translate-y-1/2 rounded border border-line px-1 text-[11px] text-ink-3 sm:block pointer-coarse:hidden">/</kbd>
                </label>
                <Button
                  size="sm"
                  variant="ghost"
                  type="button"
                  className="shrink-0 sm:not-pointer-coarse:hidden lg:hidden"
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
              <div className="relative max-sm:hidden">
                <Button size="sm" variant="primary" onClick={(e) => (e.stopPropagation(), setNewMenu((v) => !v))} aria-haspopup="menu" aria-expanded={newMenu}>
                  <PlusSwap open={newMenu} size={15} /> New
                </Button>
                {newMenu && (
                  <div role="menu" className="menu-in absolute right-0 top-full z-50 mt-1.5 w-48 rounded-xl border border-line bg-surface p-1 shadow-pop">
                    {newMenuItems}
                  </div>
                )}
              </div>
            )}
            <input ref={fileInput} type="file" multiple hidden onChange={(e) => (startUpload(e.target.files), (e.target.value = ""))} />
            <IconButton label={view === "list" ? "Grid view" : "List view"} className="sm:hidden" onClick={() => setView(view === "list" ? "grid" : "list")}>
              <IconSwap show={view === "list" ? "grid" : "list"} icons={{ grid: <LayoutGrid size={16} />, list: <List size={16} /> }} />
            </IconButton>
            <div className="hidden rounded-lg border border-line p-0.5 sm:flex" role="group" aria-label="View">
              <IconButton label="List view" active={view === "list"} onClick={(e) => (pulse(e.currentTarget), setView("list"))} className="h-7 w-7">
                <List size={16} />
              </IconButton>
              <IconButton label="Grid view" active={view === "grid"} onClick={(e) => (pulse(e.currentTarget), setView("grid"))} className="h-7 w-7">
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
            <RefreshButton busy={listing.isFetching || shares.isFetching || Boolean(search && !results.data?.finished)} onRefresh={async () => (await refreshAll()).isSuccess} />
          </div>
        </header>

        <div className="flex min-h-0 flex-1">
          <div className="relative flex min-w-0 flex-1 flex-col">
            <main
              ref={mainRef}
              className="relative min-h-0 min-w-0 flex-1 overflow-y-auto"
              onClick={clearSelection}
              onDragOver={(e) => {
                if (!canWrite || !e.dataTransfer.types.includes("Files")) return;
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setDragging(false)}
              onDrop={(e) => {
                if (!canWrite) return;
                e.preventDefault();
                setDragging(false);
                startUpload(e.dataTransfer.files);
              }}
            >
              <div className="elastic-y">
                {error ? (
                  <ErrorState error={error} onRetry={refreshAll} />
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
                    <EmptyState kind={filter ? "filtered" : path === null ? "root" : "empty"}>
                      {canWrite && !filter && (
                        <>
                          <Button variant="primary" onClick={(e) => (e.stopPropagation(), fileInput.current?.click())}>
                            <Upload size={15} /> Upload files
                          </Button>
                          <Button onClick={(e) => (e.stopPropagation(), setDialog({ type: "newFolder" }))}>
                            <FolderPlus size={15} /> New folder
                          </Button>
                        </>
                      )}
                    </EmptyState>
                  )
                ) : (
                  // Keyed by place and view: the reveal plays when you arrive, not on every refresh.
                  // While a new sort loads, the old rows stay readable but quieter.
                  <div key={`${view}:${search?.id ?? path ?? ""}`} className={`fade-in transition-opacity ${listing.isPlaceholderData ? "opacity-55" : ""}`} aria-busy={listing.isPlaceholderData}>
                    {view === "list" ? (
                      <FileTable
                        {...listProps}
                        {...sorting}
                        expanded={details?.path ?? null}
                        renderDetails={(item) => <ItemDetails item={item} inline favourite={favPaths.has(item.path)} onFavourite={() => toggleFavourite(item)} />}
                      />
                    ) : (
                      <FileGrid {...listProps} {...sorting} />
                    )}
                  </div>
                )}
                {path !== null && !search && listing.hasNextPage && !filter && (
                  <div ref={moreRef} className="flex justify-center py-6">
                    <Button onClick={(e) => (e.stopPropagation(), void fetchNextPage())} loading={listing.isFetchingNextPage}>
                      Load more
                    </Button>
                  </div>
                )}
                {total !== undefined && !error && !loading && (items.length > 0 || Boolean(search)) && (
                  <p className="list-end tabular px-5 pt-2 text-xs text-ink-3">
                    {search
                      ? `${total} ${total === 1 ? "match" : "matches"}${results.data?.finished ? "" : ", still searching"}`
                      : filter
                        ? `${items.length} of ${allItems.length} shown. Press Enter to search subfolders too.`
                        : `${total} ${total === 1 ? "item" : "items"}`}
                    {path !== null && !search && allItems.length < (total ?? 0) && !filter ? `, ${allItems.length} loaded` : ""}
                  </p>
                )}
              </div>
            </main>
            {dragging && (
              <div className="pointer-events-none absolute inset-3 z-20 flex items-center justify-center rounded-2xl border-2 border-dashed border-accent bg-accent-soft/80">
                <p className="flex items-center gap-2 text-sm font-medium text-ink">
                  <Upload size={18} /> Drop to upload to {path?.slice(path.lastIndexOf("/") + 1)}
                </p>
              </div>
            )}
            {selection.length > 0 && (
              <SelectionBar
                count={selection.length}
                allSelected={allSelected}
                onSelectAll={selectAll}
                readOnly={atRoot}
                onClear={clearSelection}
                onSlideshow={slideshowOf(selection)}
                onDownload={() => downloadItems(selection)}
                onCopy={() => setDialog({ type: "transfer", mode: "copy", items: selection })}
                onMove={() => setDialog({ type: "transfer", mode: "move", items: selection })}
                onRename={() => renameItems(selection)}
                onDelete={() => setDialog({ type: "delete", items: selection })}
              />
            )}
            {/* Phones: the main action sits under the thumb instead of in the far top corner. */}
            {canWrite && !lockedErr && selection.length === 0 && (
              <div className={`absolute bottom-4 right-4 sm:hidden ${newMenu ? "z-50" /* above the activity panel */ : "z-20"}`}>
                <button
                  className="press flex h-14 w-14 items-center justify-center rounded-2xl bg-accent text-accent-ink shadow-pop"
                  aria-label="New"
                  aria-haspopup="menu"
                  aria-expanded={newMenu}
                  onClick={(e) => (e.stopPropagation(), setNewMenu((v) => !v))}
                >
                  <PlusSwap open={newMenu} size={22} />
                </button>
                {newMenu && (
                  <div role="menu" className="reveal-up absolute bottom-full right-0 mb-2 w-52 rounded-xl border border-line bg-surface p-1 shadow-pop">
                    {newMenuItems}
                  </div>
                )}
              </div>
            )}
          </div>
          {/* The list shows properties inside the row; tiles have no room, so the grid keeps the side panel. */}
          {details && view === "grid" && <DetailsPanel item={details} favourite={favPaths.has(details.path)} onFavourite={() => toggleFavourite(details)} onClose={() => setDetails(null)} />}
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
          onSlideshow={slideshowOf(menu.items)}
          onDownload={() => downloadItems(menu.items)}
          detailsOpen={menu.items.length === 1 && details?.path === menu.items[0]!.path}
          onDetails={() => toggleDetails(menu.items[0]!)}
          onRename={() => renameItems(menu.items)}
          onCopy={() => setDialog({ type: "transfer", mode: "copy", items: menu.items })}
          onMove={() => setDialog({ type: "transfer", mode: "move", items: menu.items })}
          onDelete={() => setDialog({ type: "delete", items: menu.items })}
          onFavourite={() => toggleFavourite(menu.items[0]!)}
          onShowInFolder={search ? () => (pointOutNext(menu.items[0]!.path), navigate(parentOf(menu.items[0]!.path))) : undefined}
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
            pointOutNext(`${path}/${name}`);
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
            setDetails(null);
            pointOutNext(`${parentOf(dialog.item.path)}/${name}`);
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
      {dialog?.type === "duplicates" && (
        <DuplicatesDialog
          start={path}
          run={duplicateRun}
          onClose={() => setDialog(null)}
          onShowFolder={(p) => {
            setDialog(null);
            // Sealed, as above.
            navigate(p, true);
          }}
        />
      )}
      {dialog?.type === "encryption" && <EncryptionDialog item={dialog.item} onChanged={afterLockChange} onClose={() => setDialog(null)} />}

      {dialog?.type === "slideshow" && (
        <SlideshowDialog
          items={dialog.items}
          skipped={dialog.skipped}
          onClose={() => setDialog(null)}
          // Synchronous, so the player exists while the tap on Start still counts (sound on phones).
          onStart={(loop) =>
            flushSync(() => {
              setShow({ items: dialog.items, loop });
              setDialog(null);
            })
          }
        />
      )}
      {show && <Viewer items={show.items} startPath={show.items[0]!.path} show={show} onClose={() => setShow(null)} />}
      {viewing && viewable.length > 0 && <Viewer items={viewable} startPath={viewing} onClose={() => setViewing(null)} onEdit={(i) => (setViewing(null), setEditing(i))} />}
      {editing && (
        <TextEditor
          key={editing.path}
          item={editing}
          onSaved={() => void refreshList()}
          onClose={() => {
            // Back to the preview, if that file is still in the folder on screen.
            if (viewable.some((i) => i.path === editing.path)) setViewing(editing.path);
            setEditing(null);
          }}
        />
      )}
      <ActivityPanel lifted={canWrite || selection.length > 0} />
    </div>
  );
}

type Dialog =
  | { type: "newFolder" }
  | { type: "rename"; item: FileItem }
  | { type: "batchRename"; items: FileItem[] }
  | { type: "delete"; items: FileItem[] }
  | { type: "transfer"; mode: "copy" | "move"; items: FileItem[] }
  | { type: "slideshow"; items: FileItem[]; skipped: number }
  | { type: "error"; message: string }
  | { type: "lock"; item: FileItem }
  | { type: "unlock"; item: FileItem }
  | { type: "lockSettings"; item: FileItem }
  | { type: "encryption"; item: FileItem }
  | { type: "storage" }
  | { type: "duplicates" }
  | { type: "trash" };

const MENU_BTN = "press flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-[13px] text-ink pointer-coarse:min-h-11 hover:bg-surface-2 disabled:opacity-40";
const navCls = (active: boolean) =>
  `press flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-left text-[13.5px] pointer-coarse:h-11 ${active ? "bg-accent-soft font-medium text-ink" : "text-ink-2 hover:bg-surface-2 hover:text-ink"}`;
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

/** The plus turns into a cross while the New menu is open. */
const PlusSwap = ({ open, size }: { open: boolean; size: number }) => <IconSwap show={open ? "close" : "plus"} icons={{ plus: <Plus size={size} />, close: <X size={size} /> }} />;

/** Spins while loading, then shows a tick, but only if the refresh really worked. */
function RefreshButton({ busy, onRefresh }: { busy: boolean; onRefresh: () => Promise<boolean> }) {
  const [ok, setOk] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!ok) return;
    pulse(ref.current);
    const t = setTimeout(() => setOk(false), 1000);
    return () => clearTimeout(t);
  }, [ok]);
  return (
    // Phones and upright tablets: lists refresh on their own when the app comes back to the front, and space is short.
    <IconButton ref={ref} label="Refresh" className="max-sm:hidden max-lg:pointer-coarse:hidden" onClick={async () => setOk(await onRefresh())}>
      <IconSwap show={ok ? "ok" : "idle"} icons={{ idle: <RefreshCw size={15} className={busy ? "animate-spin" : ""} />, ok: <CheckMark size={16} className="text-ok" /> }} />
    </IconButton>
  );
}

/**
 * Actions for the selected items. It lies over the column headings on larger
 * screens, so selecting never pushes the rows down under the pointer (a double
 * click used to land on the row above). On phones it docks at the bottom,
 * within reach of a thumb.
 */
function SelectionBar(p: {
  count: number;
  readOnly: boolean;
  allSelected: boolean;
  onSelectAll: (on: boolean) => void;
  onClear: () => void;
  onSlideshow?: () => void;
  onDownload: () => void;
  onCopy: () => void;
  onMove: () => void;
  onRename: () => void;
  onDelete: () => void;
}) {
  const actions = [
    ...(p.onSlideshow ? [{ label: "Slideshow", icon: Play, run: p.onSlideshow }] : []),
    { label: "Download", icon: Download, run: p.onDownload },
    ...(p.readOnly
      ? []
      : [
          { label: "Copy to", icon: Copy, run: p.onCopy },
          { label: "Move to", icon: FolderInput, run: p.onMove },
          { label: "Rename", icon: Pencil, run: p.onRename },
          { label: "Delete", icon: Trash2, run: p.onDelete, danger: true },
        ]),
  ];
  return (
    <div
      className="selection-bar z-15 shrink-0 border-line bg-[color-mix(in_oklab,var(--accent-soft)_75%,var(--surface))] max-sm:border-t sm:absolute sm:inset-x-0 sm:top-0 sm:flex sm:h-11 sm:items-center sm:gap-1 sm:border-b sm:pr-2 md:pr-4"
      role="toolbar"
      aria-label="Selection actions"
    >
      <div className="flex items-center max-sm:h-10 max-sm:pl-4 max-sm:pr-1.5">
        <Check checked={p.allSelected} label="Select all" onChange={() => p.onSelectAll(!p.allSelected)} className="h-11 w-10 pl-4 max-sm:hidden" />
        <p className="tabular mr-2 shrink-0 text-[13px] font-medium sm:pl-1" aria-live="polite">
          {p.count} selected
        </p>
        <IconButton label="Clear selection" onClick={p.onClear} className="ml-auto sm:hidden">
          <X size={17} />
        </IconButton>
      </div>
      <div className="flex min-w-0 sm:flex-1 sm:gap-1">
        {actions.map(({ label, icon: I, run, danger }) => (
          <button
            key={label}
            onClick={run}
            title={label}
            className={`press inline-flex items-center justify-center gap-1.5 rounded-lg text-[13px] font-medium hover:bg-surface max-sm:h-14 max-sm:min-w-0 max-sm:flex-1 max-sm:flex-col max-sm:gap-1 max-sm:text-[11px] sm:h-8 sm:px-2.5 sm:pointer-coarse:h-10 sm:pointer-coarse:min-w-10 ${danger ? "text-danger sm:ml-auto" : "text-ink-2 hover:text-ink"}`}
          >
            <I size={16} aria-hidden /> <span className="sm:max-lg:sr-only">{label}</span>
          </button>
        ))}
      </div>
      <IconButton label="Clear selection" onClick={p.onClear} className="max-sm:hidden">
        <X size={16} />
      </IconButton>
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
      <Link replace={false} to="/browse" className={`shrink-0 rounded-md px-1.5 py-1 pointer-coarse:py-2.5 ${crumbs.length ? "hidden sm:inline sm:max-lg:pointer-coarse:hidden text-ink-2 hover:bg-surface-2 hover:text-ink" : "font-medium text-ink"}`}>
        All folders
      </Link>
      {crumbs.map((c, i) => {
        const last = i === crumbs.length - 1;
        // On phones and upright tablets show only the current folder (the back button goes up).
        const hideSm = last ? "flex" : "hidden sm:flex sm:max-lg:pointer-coarse:hidden";
        return (
          <span key={c.path} className={`${hideSm} min-w-0 items-center`}>
            <ChevronRight size={14} className="shrink-0 text-ink-3 max-sm:hidden max-lg:pointer-coarse:hidden" aria-hidden />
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

interface RowActions {
  onClick: (i: FileItem, e: React.MouseEvent) => void;
  onDoubleClick: (i: FileItem) => void;
  onToggle: (p: string) => void;
  onMenu: (i: FileItem, x: number, y: number, viaButton?: boolean) => void;
  onExpand: (i: FileItem) => void;
}

interface ListProps {
  items: FileItem[];
  picked: Set<string>;
  /** Never changes, so it doesn't undo the rows' memo. */
  actions: RowActions;
  /** Search results: show where each item lives. */
  showPath: boolean;
  /** Being deleted or moved: shown dimmed until the NAS confirms. */
  working: Set<string>;
  favourites: Set<string>;
}

/** Everything one row or tile shows. Only plain values, so a row re-renders only when something in it changed. */
interface RowProps {
  item: FileItem;
  sel: boolean;
  busy: boolean;
  favourite: boolean;
  showPath: boolean;
  actions: RowActions;
}

interface Sorting {
  sort: { by: SortBy; dir: SortDir };
  onSort: (b: SortBy) => void;
  sortable: boolean;
  allSelected: boolean;
  onSelectAll: (on: boolean) => void;
}

function SortButton({ by, label, sort, onSort }: { by: SortBy; label: string } & Pick<Sorting, "sort" | "onSort">) {
  const on = sort.by === by;
  return (
    <button className={`press inline-flex items-center gap-1 hover:text-ink pointer-coarse:min-h-11 ${on ? "font-semibold text-ink-2" : ""}`} onClick={(e) => (e.stopPropagation(), onSort(by))}>
      {label}
      <IconSwap show={on ? sort.dir : "none"} icons={{ none: null, asc: <ArrowUp size={12} />, desc: <ArrowDown size={12} /> }} />
    </button>
  );
}

/**
 * Checkbox whose whole surrounding area is the target. Missing a 16px box used
 * to open the item instead, so `className` sets how far the area reaches.
 */
function Check({ checked, label, onChange, className = "", hidden }: { checked: boolean; label: string; onChange: () => void; className?: string; hidden?: boolean }) {
  return (
    <label className={`flex shrink-0 cursor-pointer items-center ${className}`} onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      <input
        type="checkbox"
        checked={checked}
        aria-label={label}
        onChange={(e) => (pulse(e.currentTarget), onChange())}
        className={`h-4 w-4 shrink-0 cursor-pointer rounded border-line accent-[var(--accent)] transition-opacity pointer-coarse:h-5 pointer-coarse:w-5 ${hidden ? "opacity-0 focus:opacity-100 group-hover:opacity-100 group-data-picking/list:opacity-100 pointer-coarse:opacity-100" : ""}`}
      />
    </label>
  );
}

/** Three dots: the same menu as a right click, for touch and for discovery. */
function ItemMenuButton({ item, onMenu, className = "" }: { item: FileItem; onMenu: RowActions["onMenu"]; className?: string }) {
  return (
    <button
      className={`press inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-ink-3 hover:bg-surface hover:text-ink pointer-coarse:h-11 pointer-coarse:w-10 ${className}`}
      aria-label={`Actions for ${item.name}`}
      aria-haspopup="menu"
      onClick={(e) => {
        e.stopPropagation();
        const r = e.currentTarget.getBoundingClientRect();
        onMenu(item, r.left, r.bottom, true);
      }}
    >
      <MoreHorizontal size={16} />
    </button>
  );
}

function FileTable({
  items, picked, actions, showPath, working, favourites, sort, onSort, sortable, allSelected, onSelectAll, expanded, renderDetails,
}: ListProps & Sorting & { expanded: string | null; renderDetails: (i: FileItem) => ReactNode }) {
  const head = (by: SortBy, label: string, className = "") => (
    <th scope="col" className={`h-11 px-3 font-medium ${className}`} aria-sort={sort.by === by ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}>
      {sortable ? <SortButton by={by} label={label} sort={sort} onSort={onSort} /> : label}
    </th>
  );
  const chunks = useMemo(() => Array.from({ length: Math.ceil(items.length / CHUNK_ROWS) }, (_, n) => items.slice(n * CHUNK_ROWS, (n + 1) * CHUNK_ROWS)), [items]);
  return (
    <table data-picking={picked.size > 0 || undefined} className="group/list w-full table-fixed border-separate border-spacing-0 text-[13.5px]">
      <thead className="sticky top-0 z-10 bg-bg text-left text-xs text-ink-3">
        <tr className="[&>th]:border-b [&>th]:border-line">
          <th scope="col" className="w-10 p-0">
            <Check checked={allSelected} label="Select all" onChange={() => onSelectAll(!allSelected)} className="h-11 w-10 pl-4" />
          </th>
          {head("name", "Name", "pl-1")}
          {head("mtime", "Modified", "hidden w-36 sm:table-cell")}
          {head("size", "Size", "hidden w-28 text-right md:table-cell")}
          {head("type", "Kind", "hidden w-36 lg:table-cell")}
        </tr>
      </thead>
      {chunks.map((rows, n) => (
        <RowChunk key={n}>
          {rows.map((item) => (
            <FileRow
              key={item.path}
              item={item}
              sel={picked.has(item.path)}
              busy={working.has(item.path)}
              favourite={favourites.has(item.path)}
              showPath={showPath}
              actions={actions}
              details={expanded === item.path ? renderDetails(item) : null}
            />
          ))}
        </RowChunk>
      ))}
    </table>
  );
}

const FileRow = memo(function FileRow({ item, sel, busy, favourite, showPath, actions, details }: RowProps & { details: ReactNode }) {
  const open = details !== null;
  // Rows that open into their own details get a chevron; folders and media open elsewhere.
  const expands = open || (!item.isDir && !mediaKind(item.name, item.isDir));
  return (
    <>
      <tr
        id={rowId(item.path)}
        aria-selected={sel}
        aria-busy={busy}
        inert={busy}
        tabIndex={-1}
        className={`group cursor-pointer select-none transition-[background-color,opacity] duration-100 ${busy ? "opacity-45" : ""} ${sel ? "bg-accent-soft" : "hover:bg-surface-2/70"}`}
        onClick={(e) => (e.stopPropagation(), actions.onClick(item, e))}
        onDoubleClick={() => actions.onDoubleClick(item)}
        onContextMenu={(e) => (e.preventDefault(), e.stopPropagation(), actions.onMenu(item, e.clientX, e.clientY))}
      >
        <td className="border-b border-line p-0">
          {!isLocked(item) && (
            <Check checked={sel} label={`Select ${item.name}`} onChange={() => actions.onToggle(item.path)} hidden={!sel} className="h-11 w-10 pl-4" />
          )}
        </td>
        <td className="border-b border-line py-1.5 pl-1 pr-3 max-sm:pr-1">
          <span className="flex min-w-0 items-center gap-3">
            <span data-thumb className="inline-flex rounded-lg">
              <ListThumb item={item} />
            </span>
            <span className="min-w-0">
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="truncate text-ink" title={item.name}>
                  {item.name}
                </span>
                {favourite && <Star size={12} className="shrink-0 fill-current text-accent" aria-label="Favourite" />}
              </span>
              {showPath && <span className="block truncate text-xs text-ink-3">{item.path.slice(0, item.path.lastIndexOf("/"))}</span>}
            </span>
            <span className="ml-auto flex shrink-0 items-center">
              {expands && (
                <button
                  className="press inline-flex h-8 w-8 items-center justify-center rounded-md text-ink-3 hover:bg-surface hover:text-ink pointer-coarse:h-11 pointer-coarse:w-10"
                  aria-label={`Properties of ${item.name}`}
                  aria-expanded={open}
                  aria-controls={`${rowId(item.path)}-details`}
                  onClick={(e) => (e.stopPropagation(), actions.onExpand(item))}
                >
                  <ChevronDown size={16} className={`transition-[rotate] duration-200 ${open ? "rotate-180" : ""}`} />
                </button>
              )}
              <ItemMenuButton item={item} onMenu={actions.onMenu} className={open ? "" : "sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100 pointer-coarse:opacity-100"} />
            </span>
          </span>
        </td>
        <td className="tabular hidden border-b border-line px-3 text-ink-2 sm:table-cell">{formatDate(item.modifiedAt)}</td>
        <td className="tabular hidden border-b border-line px-3 text-right text-ink-2 md:table-cell">{item.isDir ? "" : formatBytes(item.size)}</td>
        <td className="hidden truncate border-b border-line px-3 text-ink-2 lg:table-cell">{item.lock ? (isLocked(item) ? "Locked folder" : "Unlocked folder") : fileKind(item.name, item.isDir).label}</td>
      </tr>
      <DetailsRow open={open && !isLocked(item)} id={`${rowId(item.path)}-details`}>
        {details}
      </DetailsRow>
    </>
  );
});

/** How many table columns are showing: a cell spanning hidden ones would add phantom columns. Matches the sm/md/lg classes on the headings. */
const WIDTHS = ["(width >= 40rem)", "(width >= 48rem)", "(width >= 64rem)"];
const subscribeWidths = (fn: () => void) => {
  const lists = WIDTHS.map((w) => window.matchMedia(w));
  lists.forEach((m) => m.addEventListener("change", fn));
  return () => lists.forEach((m) => m.removeEventListener("change", fn));
};
const useColumnCount = () => useSyncExternalStore(subscribeWidths, () => 2 + WIDTHS.filter((w) => window.matchMedia(w).matches).length);

const WideCell = ({ children }: { children: ReactNode }) => (
  <td colSpan={useColumnCount()} className="p-0">
    {children}
  </td>
);

/** Properties unfold under their own row, so the file keeps its place in the list. */
function DetailsRow({ open, id, children }: { open: boolean; id: string; children: ReactNode }) {
  // The table row itself is only there while needed: hundreds of empty rows would slow big folders.
  const [present, setPresent] = useState(open);
  if (open && !present) setPresent(true);
  useEffect(() => {
    if (open) return;
    const t = setTimeout(() => setPresent(false), 300);
    return () => clearTimeout(t);
  }, [open]);
  if (!present) return null;
  return (
    <tr onClick={(e) => e.stopPropagation()}>
      <WideCell>
        <Collapse open={open} id={id} appear>
          {children}
        </Collapse>
      </WideCell>
    </tr>
  );
}

function FileGrid({ items, picked, actions, showPath, working, favourites, sort, onSort, sortable, allSelected, onSelectAll }: ListProps & Sorting) {
  return (
    <>
      <div className="sticky top-0 z-10 flex h-11 items-center gap-5 border-b border-line bg-bg text-xs font-medium text-ink-3" role="group" aria-label="Sort">
        <Check checked={allSelected} label="Select all" onChange={() => onSelectAll(!allSelected)} className="-mr-4 h-11 w-10 pl-4" />
        {sortable ? (
          <>
            <SortButton by="name" label="Name" sort={sort} onSort={onSort} />
            <SortButton by="mtime" label="Modified" sort={sort} onSort={onSort} />
            <SortButton by="size" label="Size" sort={sort} onSort={onSort} />
          </>
        ) : (
          <span>Name</span>
        )}
      </div>
      <ul data-picking={picked.size > 0 || undefined} className="group/list grid grid-cols-[repeat(auto-fill,minmax(130px,1fr))] gap-2 p-3 sm:grid-cols-[repeat(auto-fill,minmax(150px,1fr))] sm:p-4 md:p-5" role="listbox" aria-label="Files" aria-multiselectable="true">
        {items.map((item) => (
          <FileTile
            key={item.path}
            item={item}
            sel={picked.has(item.path)}
            busy={working.has(item.path)}
            favourite={favourites.has(item.path)}
            showPath={showPath}
            actions={actions}
          />
        ))}
      </ul>
    </>
  );
}

const FileTile = memo(function FileTile({ item, sel, busy, favourite, showPath, actions }: RowProps) {
  return (
    <li
      id={rowId(item.path)}
      role="option"
      aria-selected={sel}
      aria-busy={busy}
      inert={busy}
      className={`tile group relative flex cursor-pointer select-none flex-col gap-2 rounded-xl border p-1.5 pb-2.5 transition-[background-color,border-color,opacity] duration-100 ${busy ? "opacity-45" : ""} ${
        sel ? "border-accent/40 bg-accent-soft" : "border-transparent hover:bg-surface-2/70"
      }`}
      onClick={(e) => (e.stopPropagation(), actions.onClick(item, e))}
      onDoubleClick={() => actions.onDoubleClick(item)}
      onContextMenu={(e) => (e.preventDefault(), e.stopPropagation(), actions.onMenu(item, e.clientX, e.clientY))}
    >
      {!isLocked(item) && (
        <Check checked={sel} label={`Select ${item.name}`} onChange={() => actions.onToggle(item.path)} hidden={!sel} className="absolute left-0 top-0 z-10 h-10 w-10 justify-center pointer-coarse:h-11 pointer-coarse:w-11" />
      )}
      <span data-thumb className="block rounded-lg">
        <GridThumb item={item} />
      </span>
      <span className="flex min-w-0 items-start gap-0.5 px-1">
        <span className="min-w-0 flex-1">
        <span className="line-clamp-2 break-words text-[13px] leading-snug text-ink" title={item.name}>
          {item.name}
          {favourite && <Star size={11} className="ml-1 inline fill-current text-accent" aria-label="Favourite" />}
        </span>
        <span className="tabular mt-0.5 block truncate text-[11.5px] text-ink-3">
          {showPath ? item.path.slice(0, item.path.lastIndexOf("/")) : item.isDir ? formatDate(item.modifiedAt) : formatBytes(item.size)}
        </span>
        </span>
        <ItemMenuButton item={item} onMenu={actions.onMenu} className="-mr-1 pointer-coarse:-my-1 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100 pointer-coarse:opacity-100" />
      </span>
    </li>
  );
});

/**
 * Menu for one or more items. Opens at the pointer on larger screens and as a
 * bottom sheet on phones. Groups go from most to least used, and Delete sits
 * alone at the end so it isn't hit by accident.
 */
function ContextMenu(p: {
  x: number;
  y: number;
  items: FileItem[];
  readOnly: boolean;
  favourite: boolean;
  detailsOpen: boolean;
  onOpen: () => void;
  onSlideshow?: () => void;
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
  const ref = useRef<HTMLDivElement>(null);
  const [lockMore, setLockMore] = useState(false);
  // Keep the whole menu on screen, also when it grows because a group opened.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const place = () => {
      el.style.left = `${Math.max(4, Math.min(p.x, window.innerWidth - el.offsetWidth - 8))}px`;
      el.style.top = `${Math.max(4, Math.min(p.y, window.innerHeight - el.offsetHeight - 8))}px`;
    };
    place();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(place);
    ro.observe(el);
    return () => ro.disconnect();
  }, [p.x, p.y]);

  const one = p.items.length === 1 ? p.items[0]! : null;
  const media = one ? mediaKind(one.name, one.isDir) : null;
  const play = media === "video" || media === "audio";
  const rule = <div className="my-1 border-t border-line" />;
  const unlocked = one?.lock?.state === "unlocked";

  let body: ReactNode;
  if (one && isLocked(one)) {
    body = (
      <button role="menuitem" className={MENU_BTN} onClick={p.onUnlock} autoFocus>
        <KeyRound size={15} /> Unlock…
      </button>
    );
  } else {
    body = (
      <>
        {one && (one.isDir || media) && (
          <button role="menuitem" className={`${MENU_BTN} font-medium`} onClick={p.onOpen} autoFocus>
            {one.isDir ? <FolderOpen size={15} /> : play ? <Play size={15} /> : <Eye size={15} />}
            {one.isDir ? "Open" : play ? "Play" : "View"}
          </button>
        )}
        {p.onShowInFolder && (
          <button role="menuitem" className={MENU_BTN} onClick={p.onShowInFolder}>
            <FolderOpen size={15} /> Show in folder
          </button>
        )}
        {p.onSlideshow && (
          <button role="menuitem" className={MENU_BTN} onClick={p.onSlideshow}>
            <Play size={15} /> Slideshow…
          </button>
        )}
        <button role="menuitem" className={MENU_BTN} onClick={p.onDownload} autoFocus={Boolean(one && !one.isDir && !media)}>
          {one && !one.isDir ? <Download size={15} /> : <FileArchive size={15} />}
          {one && !one.isDir ? "Download" : "Download as zip"}
        </button>
        {one && (
          <>
            <button role="menuitem" className={MENU_BTN} onClick={p.onFavourite}>
              <Star size={15} className={p.favourite ? "fill-current text-accent" : ""} /> {p.favourite ? "Remove from favourites" : "Add to favourites"}
            </button>
            <button role="menuitem" className={MENU_BTN} onClick={p.onDetails}>
              <Info size={15} /> {p.detailsOpen ? "Hide properties" : "Properties"}
            </button>
          </>
        )}
        {!p.readOnly && (
          <>
            {rule}
            <button role="menuitem" className={MENU_BTN} onClick={p.onRename}>
              <Pencil size={15} /> {one ? "Rename" : `Rename ${p.items.length} items…`}
            </button>
            <button role="menuitem" className={MENU_BTN} onClick={p.onCopy}>
              <Copy size={15} /> Copy to…
            </button>
            <button role="menuitem" className={MENU_BTN} onClick={p.onMove}>
              <FolderInput size={15} /> Move to…
            </button>
          </>
        )}
        {unlocked && (
          <>
            {rule}
            {/* Lock now stays one tap away; the rarely used settings unfold below it. */}
            <button role="menuitem" className={MENU_BTN} onClick={p.onLockNow}>
              <Lock size={15} /> Lock now
            </button>
            <button role="menuitem" className={MENU_BTN} aria-expanded={lockMore} onClick={(e) => (e.stopPropagation(), setLockMore((v) => !v))}>
              <ChevronDown size={15} className={`transition-[rotate] duration-200 ${lockMore ? "" : "-rotate-90"}`} /> Lock options
            </button>
            <Collapse open={lockMore} className="pl-4">
              <button role="menuitem" className={MENU_BTN} onClick={p.onLockSettings}>
                <KeyRound size={15} /> Lock settings…
              </button>
              <button role="menuitem" className={MENU_BTN} onClick={p.onEncryption}>
                <ShieldCheck size={15} /> Encryption…
              </button>
            </Collapse>
          </>
        )}
        {!unlocked && one?.isDir && p.onLock && (
          <>
            {rule}
            <button role="menuitem" className={MENU_BTN} onClick={p.onLock}>
              <FolderLock size={15} /> Lock with password…
            </button>
          </>
        )}
        {!p.readOnly && (
          <>
            {rule}
            <button role="menuitem" className={`${MENU_BTN} text-danger!`} onClick={p.onDelete}>
              <Trash2 size={15} /> Delete{p.items.length > 1 ? ` ${p.items.length} items` : ""}
            </button>
          </>
        )}
      </>
    );
  }
  return (
    <>
      {/* Phones: takes the closing tap, so it can't open the row behind the menu. */}
      <div className="fade-in fixed inset-0 z-50 bg-black/40 sm:hidden" aria-hidden />
      <div
        ref={ref}
        role="menu"
        aria-label={one ? `Actions for ${one.name}` : `Actions for ${p.items.length} items`}
        className="menu-in fixed z-50 max-h-[calc(100dvh-8px)] w-56 overflow-y-auto rounded-xl border border-line bg-surface p-1 shadow-pop max-sm:inset-x-0! max-sm:bottom-0! max-sm:top-auto! max-sm:max-h-[85dvh] max-sm:w-auto max-sm:rounded-b-none max-sm:px-2 max-sm:pt-2 max-sm:pb-[calc(0.5rem+env(safe-area-inset-bottom))] max-sm:text-sm"
      >
        <p className="truncate px-2.5 pb-1.5 pt-1 text-[13px] font-medium text-ink-2 sm:hidden">{one ? one.name : `${p.items.length} items`}</p>
        {body}
      </div>
    </>
  );
}

/** Properties of one item: unfolded inside its row in the list, or in the grid's side panel. */
function ItemDetails({ item, favourite, onFavourite, inline }: { item: FileItem; favourite: boolean; onFavourite: () => void; inline?: boolean }) {
  const rows: [string, string][] = [
    ["Kind", fileKind(item.name, item.isDir).label],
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
    <div className={inline ? "border-b border-line bg-surface-2/50 px-4 pb-4 pt-3 sm:pl-[5.25rem] sm:pr-5" : ""}>
      <dl className={inline ? "grid grid-cols-2 gap-x-6 gap-y-3 text-[13px] sm:grid-cols-3" : "mt-4 space-y-3 text-[13px]"}>
        {rows.map(([k, v]) => (
          <div key={k} className="min-w-0">
            <dt className="text-ink-3">{k}</dt>
            <dd className="tabular mt-0.5 break-words text-ink">{v}</dd>
          </div>
        ))}
      </dl>
      {item.access && <p className="mt-4 text-xs text-ink-3">Access is decided by DSM each time you act.</p>}
      <div className={`flex flex-wrap gap-2 ${inline ? "mt-4" : "mt-5"}`}>
        <Button
          variant={inline ? "primary" : "secondary"}
          className={inline ? "max-sm:flex-1" : "w-full"}
          onClick={(e) => (pulse(e.currentTarget), item.isDir ? navigateTo(endpoints.archiveUrl([item.ref])) : download(item))}
        >
          {item.isDir ? <FileArchive size={15} /> : <Download size={15} />} {item.isDir ? "Download as zip" : "Download"}
        </Button>
        {inline && (
          <Button className="max-sm:flex-1" aria-pressed={favourite} onClick={(e) => (pulse(e.currentTarget), onFavourite())}>
            <StarSwap on={favourite} /> Favourite
          </Button>
        )}
      </div>
    </div>
  );
}

const StarSwap = ({ on }: { on: boolean }) => <IconSwap show={on ? "on" : "off"} icons={{ off: <Star size={16} />, on: <Star size={16} className="fill-current text-accent" /> }} />;

function DetailsPanel({ item, favourite, onFavourite, onClose }: { item: FileItem; favourite: boolean; onFavourite: () => void; onClose: () => void }) {
  return (
    <aside className="reveal-left fixed inset-y-0 right-0 z-40 w-80 max-w-full overflow-y-auto border-l border-line bg-surface p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom))] pt-[calc(1.25rem+env(safe-area-inset-top))] shadow-pop lg:static lg:p-5 lg:shadow-none" aria-label="Properties">
      <div className="flex items-start justify-between">
        <FileIcon name={item.name} isDir={item.isDir} size="lg" />
        <div className="flex">
          <IconButton label={favourite ? "Remove from favourites" : "Add to favourites"} aria-pressed={favourite} onClick={(e) => (pulse(e.currentTarget), onFavourite())} active={favourite}>
            <StarSwap on={favourite} />
          </IconButton>
          <IconButton label="Close properties" onClick={onClose}>
            <X size={17} />
          </IconButton>
        </div>
      </div>
      <h2 className="mt-3 break-words text-base font-semibold leading-snug">{item.name}</h2>
      <ItemDetails item={item} favourite={favourite} onFavourite={onFavourite} />
    </aside>
  );
}

/** Waking disks can take several seconds. Saying so beats a skeleton that seems stuck. */
function SlowHint() {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setSlow(true), 4000);
    return () => clearTimeout(t);
  }, []);
  return (
    <p className="h-6 px-5 pt-3 text-[13px] text-ink-3" role="status">
      {slow && <span className="fade-in">Still loading. If your NAS's disks were asleep, they need a few seconds to start.</span>}
    </p>
  );
}

function LoadingState({ view }: { view: View }) {
  if (view === "grid")
    return (
      // Same grid as the real tiles, so nothing jumps when they arrive.
      <div className="pt-11" aria-busy="true" aria-label="Loading">
        <div className="grid grid-cols-[repeat(auto-fill,minmax(130px,1fr))] gap-2 p-3 sm:grid-cols-[repeat(auto-fill,minmax(150px,1fr))] sm:p-4 md:p-5">
          {Array.from({ length: 12 }, (_, i) => (
            <div key={i} className="flex flex-col gap-2 p-1.5 pb-2.5">
              <div className="skeleton aspect-[4/3] w-full rounded-lg" />
              <div className="skeleton mx-1 h-3 w-3/5" />
              <div className="skeleton mx-1 h-2.5 w-2/5" />
            </div>
          ))}
        </div>
        <SlowHint />
      </div>
    );
  return (
    <div className="pt-11" aria-busy="true" aria-label="Loading">
      {Array.from({ length: 9 }, (_, i) => (
        <div key={i} className="flex h-[45px] items-center gap-3 border-b border-line pl-11 pr-5">
          <div className="skeleton h-8 w-8 rounded-lg" />
          <div className="skeleton h-3" style={{ width: `${30 + ((i * 37) % 35)}%` }} />
        </div>
      ))}
      <SlowHint />
    </div>
  );
}

function EmptyState({ kind, children }: { kind: "filtered" | "root" | "empty" | "search"; children?: ReactNode }) {
  const copy = {
    filtered: ["Nothing matches that filter", "The filter only checks names in this folder. Press Enter to search subfolders too."],
    search: ["No matches", "Nothing in this folder or its subfolders has that in its name."],
    root: ["No shared folders", "Your DSM account doesn't have access to any shared folders. Ask your NAS administrator to grant access."],
    empty: ["This folder is empty", "Drop files here, or start with one of these."],
  }[kind];
  return (
    <div className="reveal-center flex flex-col items-center px-6 py-24 text-center max-sm:py-16">
      <span className="mb-4 inline-flex h-14 w-14 items-center justify-center rounded-2xl bg-surface-2 text-ink-3">
        {kind === "filtered" || kind === "search" ? <Search size={24} strokeWidth={1.5} /> : <FolderOpen size={26} strokeWidth={1.5} />}
      </span>
      <p className="font-medium">{copy[0]}</p>
      <p className="mt-1 max-w-xs text-sm text-ink-2">{copy[1]}</p>
      {children && <div className="mt-5 flex flex-wrap justify-center gap-2">{children}</div>}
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
  /** Account actions are used rarely: folded away until asked for, so folders lead the sidebar. */
  const [open, setOpen] = useState(false);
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
        <button className="press -ml-1 flex min-w-0 flex-1 items-center gap-2.5 rounded-lg p-1 text-left hover:bg-surface-2 pointer-coarse:min-h-11" aria-expanded={open} aria-controls="account-options" onClick={() => setOpen((o) => !o)}>
          <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent-soft text-[13px] font-semibold uppercase text-accent" aria-hidden>
            {username?.[0] ?? "?"}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[13px] font-medium">{username}</span>
            <span className="block truncate text-xs text-ink-3">{info.data?.hostname ?? "Synology NAS"}</span>
          </span>
          <span className="sr-only">Account and settings</span>
          <ChevronDown size={15} className={`shrink-0 text-ink-3 transition-[rotate] duration-200 ${open ? "" : "rotate-180"}`} aria-hidden />
        </button>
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
      <Collapse open={open} id="account-options">
      <div className="mb-1 mt-2 flex rounded-lg bg-surface-2 p-0.5" role="radiogroup" aria-label="Theme">
        {opts.map(({ v, icon: I, label }) => (
          <button
            key={v}
            role="radio"
            aria-checked={theme === v}
            aria-label={label}
            title={label}
            onClick={(e) => (pulse(e.currentTarget), setTheme(v))}
            className={`press flex h-7 flex-1 pointer-coarse:h-11 items-center justify-center rounded-md ${theme === v ? "bg-surface text-ink shadow-sm" : "text-ink-3 hover:text-ink"}`}
          >
            <I size={14} />
          </button>
        ))}
      </div>
      <button className="press flex w-full items-center rounded-md px-1.5 py-1.5 text-left text-[13px] text-ink-2 hover:bg-surface-2 hover:text-ink pointer-coarse:min-h-11" onClick={() => setShowDevices(true)}>
        Signed-in devices
      </button>
      <button className="press flex w-full items-center rounded-md px-1.5 py-1.5 text-left text-[13px] text-ink-2 hover:bg-surface-2 hover:text-ink pointer-coarse:min-h-11" onClick={() => setShowPasskeys(true)}>
        Passkeys
      </button>
      <button
        className="press flex w-full items-center rounded-md px-1.5 py-1.5 text-left text-[13px] text-ink-2 hover:bg-surface-2 hover:text-ink pointer-coarse:min-h-11 disabled:opacity-40"
        disabled={busy}
        onClick={async () => {
          if (!window.confirm("Sign out on every browser and device where you're signed in?")) return;
          setBusy(true);
          await signOutEverywhere();
        }}
      >
        Sign out everywhere
      </button>
      </Collapse>
      {showDevices && createPortal(<DevicesDialog onClose={() => setShowDevices(false)} />, document.body)}
      {/* Portal: the sidebar is a transformed drawer on phones, which would trap a fixed dialog inside it. */}
      {showPasskeys && createPortal(<PasskeysDialog onClose={() => setShowPasskeys(false)} />, document.body)}
    </div>
  );
}
