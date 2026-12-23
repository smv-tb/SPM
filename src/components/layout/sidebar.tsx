"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";
import { SUPPORT_EMAIL } from "@/lib/constants";
import {
  LayoutDashboard,
  ListChecks,
  DollarSign,
  Users,
  FlaskConical,
  BarChart3,
  BookOpen,
  FileText,
  Receipt,
  Landmark,
  LineChart,
  PieChart,
  Settings,
  Leaf,
  HelpCircle,
  Menu,
  X,
  PanelLeftClose,
  PanelLeftOpen,
  FolderKanban,
  Search,
  Building2,
  Network,
} from "lucide-react";
import { activeItemId, areaForPath, navForRole } from "@/lib/navigation";
import { ProjectSwitcher } from "@/components/layout/project-switcher";
import { JumpToDialog } from "@/components/layout/jump-to-dialog";

/** One icon per sidebar item; none is used twice. */
const ICONS: Record<string, React.ElementType> = {
  dashboard: LayoutDashboard,
  work: ListChecks,
  funding: DollarSign,
  resources: Users,
  "living-labs": FlaskConical,
  "project-reports": BarChart3,
  books: BookOpen,
  sales: FileText,
  purchases: Receipt,
  bank: Landmark,
  "books-reports": LineChart,
  shares: PieChart,
  connected: Network,
};

/** One icon per area in the switcher. */
const AREA_ICONS: Record<string, React.ElementType> = {
  project: FolderKanban,
  accounting: BookOpen,
  company: Building2,
};

interface SidebarProps {
  logoUrl?: string | null;
  userRole?: string | null;
  projects: { id: string; name: string }[];
  currentProjectId: string | null;
  fallbackProjectId: string | null;
}

const COLLAPSE_KEY = "pm_sidebar_collapsed";

/** Shows a collapsed-rail label beside its icon on hover and keyboard focus (title= does neither reliably). */
type Tip = { label: string; top: number; left: number } | null;

function SidebarBody({
  logoUrl, userRole, projects, currentProjectId, fallbackProjectId, collapsed = false, onToggle, onJump, area,
}: SidebarProps & { collapsed?: boolean; onToggle?: () => void; onJump: () => void; area: string | null }) {
  const pathname = usePathname();
  const groups = navForRole(userRole);
  // One module at a time: the switcher picks the area, the menu lists only its links.
  const group = groups.find((g) => g.id === area) ?? groups[0]!;
  const activeId = activeItemId(groups, pathname);
  const settingsActive = pathname.startsWith("/settings") || pathname === "/books/settings";
  const [tip, setTip] = useState<Tip>(null);
  const scroller = useRef<HTMLDivElement>(null);
  // On a short screen the current page can sit below the fold: keep it in view.
  useEffect(() => {
    scroller.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest" });
  }, [pathname, collapsed]);
  const [shortcut, setShortcut] = useState("Ctrl K");
  useEffect(() => {
    if (/Mac|iPhone|iPad/.test(navigator.userAgent)) setShortcut("⌘K");
  }, []);

  useEffect(() => {
    if (!tip) return;
    // Dismissible without moving the pointer (WCAG 1.4.13).
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setTip(null);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [tip]);

  /** Tooltip handlers for a control whose text is hidden while collapsed. */
  function tipFor(label: string) {
    if (!collapsed) return {};
    const show = (e: React.SyntheticEvent<HTMLElement>) => {
      const r = e.currentTarget.getBoundingClientRect();
      setTip({ label, top: r.top + r.height / 2, left: r.right + 8 });
    };
    const hide = () => setTip(null);
    return { onMouseEnter: show, onFocus: show, onMouseLeave: hide, onBlur: hide };
  }

  const control = cn(
    "relative flex items-center gap-3 min-h-10 rounded-full text-sm font-medium transition-colors",
    "focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-sidebar-active",
    collapsed ? "justify-center w-11 h-11 mx-auto px-0" : "pl-4 pr-3 py-2"
  );
  const idle = "hover:bg-white/5 hover:text-white";
  /** Text that stays in the accessibility tree when the rail shows icons only. */
  const labelClass = collapsed ? "sr-only" : "truncate";

  function expandToSwitcher() {
    onToggle?.();
    requestAnimationFrame(() => document.getElementById("project-switcher")?.focus());
  }

  return (
    <>
      {/* Wordmark */}
      <div className={cn("flex items-center gap-3 pt-5 pb-3", collapsed ? "justify-center px-0" : "px-6")}>
        <div className="w-9 h-9 rounded-md bg-primary flex items-center justify-center shrink-0 overflow-hidden">
          {logoUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={logoUrl} alt="" className="w-full h-full object-cover" />
          ) : (
            <Leaf className="w-5 h-5 text-white" aria-hidden />
          )}
        </div>
        <div className={labelClass}>
          <p className="text-2xl font-bold text-white leading-none">Smartvie</p>
          <p className="text-xs text-sidebar-foreground mt-1">Project manager</p>
        </div>
      </div>

      {/* Area, project and jump-to come before the menu: they decide what it lists. */}
      <div className={cn("space-y-2 pb-3", collapsed ? "px-2" : "px-5")}>
        {groups.length > 1 && (
          <nav aria-label="Areas">
            <ul className={cn("gap-1 rounded-2xl bg-black/25 p-1", collapsed ? "flex flex-col" : "grid")} style={collapsed ? undefined : { gridTemplateColumns: `repeat(${groups.length}, minmax(0, 1fr))` }}>
              {groups.map((g) => {
                const Icon = AREA_ICONS[g.id] ?? BookOpen;
                const current = g.id === group.id;
                return (
                  <li key={g.id}>
                    <Link
                      href={g.items[0]!.href}
                      aria-current={current ? "true" : undefined}
                      className={cn(
                        "flex items-center justify-center rounded-xl text-xs font-semibold transition-colors",
                        "focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-sidebar-active",
                        collapsed ? "h-10 w-10 mx-auto" : "flex-col gap-1 min-h-14 px-0.5 py-2",
                        current
                          ? g.ledger ? "bg-sidebar-ledger-active text-white" : "bg-sidebar-active/25 text-white"
                          : "hover:bg-white/5 hover:text-white"
                      )}
                      {...tipFor(g.areaLabel)}
                    >
                      <Icon className="w-[18px] h-[18px] shrink-0" aria-hidden />
                      <span className={collapsed ? "sr-only" : "truncate max-w-full tracking-tight"}>{g.areaLabel}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </nav>
        )}
        {group.id !== "project" ? null : collapsed ? (
          <button type="button" onClick={expandToSwitcher} className={cn(control, "border border-sidebar-border", idle)} {...tipFor("Switch project")}>
            <FolderKanban className="w-[18px] h-[18px] shrink-0" aria-hidden />
            <span className="sr-only">Switch project</span>
          </button>
        ) : (
          <ProjectSwitcher projects={projects} currentId={currentProjectId} fallbackId={fallbackProjectId} />
        )}
        <button
          type="button"
          onClick={onJump}
          aria-keyshortcuts="Control+K Meta+K"
          className={cn(control, "w-full border border-sidebar-border", idle, !collapsed && "rounded-md pl-3")}
          {...tipFor(`Jump to a page (${shortcut})`)}
        >
          <Search className="w-4 h-4 shrink-0" aria-hidden />
          <span className={cn(labelClass, "flex-1 text-left")}>Jump to…</span>
          {!collapsed && (
            <kbd aria-hidden className="hidden lg:inline rounded border border-sidebar-border px-1.5 text-xs font-sans text-sidebar-foreground">
              {shortcut}
            </kbd>
          )}
        </button>
      </div>

      <nav aria-label="Main" className="flex flex-col flex-1 min-h-0">
        <div ref={scroller} className={cn("flex-1 space-y-3 overflow-y-auto pb-3", collapsed ? "px-2" : "px-3")}>
          {[group].map((group) => {
            const headingId = `nav-${group.id}`;
            const hintId = `nav-${group.id}-hint`;
            return (
              <div
                key={group.id}
                className={cn("rounded-2xl py-2", group.ledger && "bg-sidebar-ledger border-l-2 border-sidebar-ledger-accent")}
              >
                <p id={headingId} className={cn("px-4 text-xs font-bold uppercase tracking-[0.12em] text-white", collapsed && "sr-only")}>
                  {group.label}
                </p>
                <p id={hintId} className={cn("px-4 mb-1.5 text-xs text-sidebar-foreground", collapsed && "sr-only")}>
                  {group.hint}
                </p>
                <ul aria-labelledby={headingId} aria-describedby={hintId} className={cn("space-y-0.5", !collapsed && "px-1")}>
                  {group.items.map((item) => {
                    const Icon = ICONS[item.id] ?? BookOpen;
                    const active = item.id === activeId;
                    return (
                      <li key={item.id}>
                        <Link
                          href={item.href}
                          aria-current={active ? "page" : undefined}
                          className={cn(
                            control,
                            active
                              ? cn("text-white font-semibold", group.ledger ? "bg-sidebar-ledger-active" : "bg-sidebar-active/20")
                              : idle
                          )}
                          {...tipFor(item.label)}
                        >
                          {/* Shape as well as colour marks where you are. */}
                          {active && !collapsed && (
                            <span aria-hidden className="absolute left-1 top-2 bottom-2 w-1 rounded-full bg-sidebar-active" />
                          )}
                          <Icon className="w-[18px] h-[18px] shrink-0" aria-hidden />
                          <span className={labelClass}>{item.label}</span>
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}
        </div>

        <ul className={cn("py-3 border-t border-sidebar-divider space-y-0.5", collapsed ? "px-2" : "px-3")}>
          <li>
            <Link
              href="/settings"
              aria-current={settingsActive ? "page" : undefined}
              className={cn(control, settingsActive ? "bg-white/10 text-white font-semibold" : idle)}
              {...tipFor("Settings")}
            >
              <Settings className="w-[18px] h-[18px] shrink-0" aria-hidden />
              <span className={labelClass}>Settings</span>
            </Link>
          </li>
          {SUPPORT_EMAIL && (
            <li>
              <a href={`mailto:${SUPPORT_EMAIL}`} className={cn(control, idle)} {...tipFor("Help (email support)")}>
                <HelpCircle className="w-[18px] h-[18px] shrink-0" aria-hidden />
                <span className={labelClass}>Help</span>
              </a>
            </li>
          )}
          {onToggle && (
            <li>
              <button type="button" onClick={onToggle} aria-expanded={!collapsed} className={cn(control, "w-full", idle)} {...tipFor("Expand menu")}>
                {collapsed ? (
                  <PanelLeftOpen className="w-[18px] h-[18px] shrink-0" aria-hidden />
                ) : (
                  <PanelLeftClose className="w-[18px] h-[18px] shrink-0" aria-hidden />
                )}
                <span className={labelClass}>{collapsed ? "Expand menu" : "Collapse menu"}</span>
              </button>
            </li>
          )}
        </ul>
      </nav>

      {tip && (
        <span
          aria-hidden
          className="pointer-events-none fixed z-50 -translate-y-1/2 whitespace-nowrap rounded-md bg-foreground px-2.5 py-1 text-xs font-semibold text-background shadow-[var(--shadow-elevated)]"
          style={{ top: tip.top, left: tip.left }}
        >
          {tip.label}
        </span>
      )}
    </>
  );
}

/** Persistent sidebar from lg up; a modal drawer below that. */
export function Sidebar(props: SidebarProps) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [jumpOpen, setJumpOpen] = useState(false);
  // Pages outside every area (settings) keep the area you came from.
  const pathArea = areaForPath(navForRole(props.userRole), pathname);
  const [lastArea, setLastArea] = useState<string | null>(pathArea);
  useEffect(() => {
    if (pathArea) setLastArea(pathArea);
  }, [pathArea]);
  const area = pathArea ?? lastArea;
  useEffect(() => setOpen(false), [pathname]);
  // Read after mount so the server and first client render agree.
  useEffect(() => {
    try {
      setCollapsed(localStorage.getItem(COLLAPSE_KEY) === "1");
    } catch {
      /* storage blocked: stays expanded */
    }
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen(false);
        setJumpOpen((o) => !o);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  function toggle() {
    setCollapsed((c) => {
      try {
        localStorage.setItem(COLLAPSE_KEY, c ? "0" : "1");
      } catch {
        /* the choice lasts for this page only */
      }
      return !c;
    });
  }
  const openJump = useCallback(() => {
    setOpen(false);
    setJumpOpen(true);
  }, []);

  return (
    <>
      <aside
        className={cn(
          "hidden lg:flex flex-col sticky top-0 h-screen bg-sidebar text-sidebar-foreground shrink-0 transition-[width] motion-reduce:transition-none",
          collapsed ? "w-[4.5rem]" : "w-64"
        )}
      >
        <SidebarBody {...props} area={area} collapsed={collapsed} onToggle={toggle} onJump={openJump} />
      </aside>

      <DialogPrimitive.Root open={open} onOpenChange={setOpen}>
        <DialogPrimitive.Trigger asChild>
          <button
            type="button"
            className="lg:hidden fixed top-3 left-3 z-40 grid place-items-center h-11 w-11 rounded-full bg-sidebar text-white focus-visible:outline-2 focus-visible:outline-sidebar-active"
          >
            <Menu className="w-5 h-5" aria-hidden />
            <span className="sr-only">Open navigation</span>
          </button>
        </DialogPrimitive.Trigger>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/50" />
          <DialogPrimitive.Content
            aria-describedby={undefined}
            className="fixed inset-y-0 left-0 z-50 flex w-72 max-w-[85vw] flex-col rounded-r-[28px] bg-sidebar text-sidebar-foreground"
          >
            <DialogPrimitive.Title className="sr-only">Navigation</DialogPrimitive.Title>
            <DialogPrimitive.Close className="absolute right-3 top-3 z-10 grid place-items-center h-11 w-11 rounded-full text-white hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-sidebar-active">
              <X className="w-5 h-5" aria-hidden />
              <span className="sr-only">Close navigation</span>
            </DialogPrimitive.Close>
            <SidebarBody {...props} area={area} onJump={openJump} />
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>

      <JumpToDialog open={jumpOpen} onOpenChange={setJumpOpen} userRole={props.userRole ?? null} />
    </>
  );
}
