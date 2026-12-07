"use client";

/**
 * Compact filters for list screens.
 *
 * Each filter is a small pill ("Status", "Priority", …) that opens a popover
 * of checkable options, instead of a full-width dropdown per filter. An
 * inactive pill is dashed and quiet; an active one shows what it is set to
 * ("Status: In progress", or "Status · 3" for several) and gets its own ×.
 *
 *   <FilterBar>
 *     <FilterSearch value={q} onChange={setQ} label="Search tasks" />
 *     <FilterMenu label="Status" options={…} selected={status} onChange={setStatus} />
 *     <FilterClear show={active} onClear={reset} />
 *   </FilterBar>
 */

import * as React from "react";
import * as Popover from "@radix-ui/react-popover";
import { Check, ChevronDown, Search, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { filterSummary, matchesOption, toggleFilterValue, type FilterOption } from "@/lib/filter-options";

export type { FilterOption } from "@/lib/filter-options";

/** Options lists longer than this get a search box in the popover. */
const SEARCH_THRESHOLD = 8;

export function FilterBar({ className, children, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div role="search" className={cn("flex flex-wrap items-center gap-2", className)} {...props}>
      {children}
    </div>
  );
}

interface FilterSearchProps {
  value: string;
  onChange: (value: string) => void;
  /** Accessible name; also the placeholder unless one is given. */
  label: string;
  placeholder?: string;
  id?: string;
  className?: string;
}

export function FilterSearch({ value, onChange, label, placeholder, id, className }: FilterSearchProps) {
  const autoId = React.useId();
  const inputId = id ?? autoId;
  return (
    // Fixed width, not flex-grow: a pill that grows when set must not reflow
    // the search box and shift the pills (and an open menu) around it.
    <div className={cn("relative w-full sm:w-56 shrink-0", className)}>
      <label htmlFor={inputId} className="sr-only">{label}</label>
      <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" aria-hidden />
      <input
        id={inputId}
        type="search"
        value={value}
        onChange={e => onChange(e.target.value)}
        onKeyDown={e => { if (e.key === "Escape" && value) { e.preventDefault(); onChange(""); } }}
        placeholder={placeholder ?? label}
        className="w-full h-9 md:h-8 pl-8 pr-8 rounded-full border border-input bg-card text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring [&::-webkit-search-cancel-button]:hidden"
      />
      {value && (
        <button
          type="button"
          onClick={() => onChange("")}
          aria-label="Clear search"
          className="absolute right-1.5 top-1/2 -translate-y-1/2 inline-flex items-center justify-center w-6 h-6 rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X className="w-3.5 h-3.5" aria-hidden />
        </button>
      )}
    </div>
  );
}

interface FilterMenuProps {
  label: string;
  options: FilterOption[];
  /** Selected values. Empty means "no filter". */
  selected: string[];
  onChange: (selected: string[]) => void;
  /** One value at a time (radio-like). Default: several. */
  single?: boolean;
  icon?: React.ComponentType<{ className?: string }>;
  /** Popover alignment against the pill. */
  align?: "start" | "end";
  /**
   * Always has a value (e.g. a sort order): implies `single`, looks neutral
   * rather than "filtered", and cannot be removed.
   */
  required?: boolean;
}

export function FilterMenu({ label, options, selected, onChange, single: singleProp = false, icon: Icon, align = "start", required = false }: FilterMenuProps) {
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const single = singleProp || required;
  const active = selected.length > 0 && !required;
  const showValue = selected.length > 0;
  const summary = filterSummary(options, selected);
  const searchable = options.length > SEARCH_THRESHOLD;
  const shown = searchable && query ? options.filter(o => matchesOption(o, query)) : options;

  function pick(value: string) {
    if (single) {
      if (!(required && selected[0] === value)) onChange(selected[0] === value ? [] : [value]);
      setOpen(false);
    } else {
      onChange(toggleFilterValue(selected, value));
    }
  }

  return (
    <div
      className={cn(
        "inline-flex items-center h-9 md:h-8 rounded-full border text-xs font-semibold transition-colors",
        active
          ? "border-primary/40 bg-primary/10 text-primary"
          : required
            ? "border-input text-muted-foreground hover:text-foreground"
            : "border-dashed border-input text-muted-foreground hover:text-foreground hover:border-foreground/30",
      )}
    >
      <Popover.Root open={open} onOpenChange={o => { setOpen(o); if (!o) setQuery(""); }}>
        <Popover.Trigger asChild>
          <button
            type="button"
            aria-label={
              required ? `${label}: ${summary}. Change`
              : active ? `${label}: ${summary}. Change filter`
              : `Filter by ${label.toLowerCase()}`
            }
            className={cn(
              "inline-flex items-center gap-1.5 h-full pl-3 rounded-full focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
              active ? "pr-1.5" : "pr-2.5",
            )}
          >
            {Icon && <Icon className="w-3.5 h-3.5" aria-hidden />}
            <span>{label}</span>
            {showValue && (
              <>
                <span aria-hidden className={cn("h-3.5 w-px", active ? "bg-primary/30" : "bg-border")} />
                <span className={cn("max-w-[10rem] truncate font-medium", required && "text-foreground")}>{summary}</span>
              </>
            )}
            {!active && <ChevronDown className="w-3.5 h-3.5" aria-hidden />}
          </button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            align={align}
            sideOffset={6}
            collisionPadding={8}
            className="z-50 w-56 rounded-xl border border-border bg-popover text-popover-foreground shadow-[var(--shadow-elevated)] p-1 outline-none"
            onOpenAutoFocus={e => {
              // Focus the search box if there is one, else the first option.
              if (!searchable) {
                e.preventDefault();
                (e.currentTarget as HTMLElement).querySelector<HTMLElement>("[role=menuitemcheckbox],[role=menuitemradio]")?.focus();
              }
            }}
          >
            {searchable && (
              <div className="relative p-1">
                <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" aria-hidden />
                <input
                  value={query}
                  onChange={e => setQuery(e.target.value)}
                  aria-label={`Find ${label.toLowerCase()}`}
                  placeholder={`Find ${label.toLowerCase()}…`}
                  className="w-full h-8 pl-7 pr-2 rounded-lg border border-input bg-card text-sm focus-visible:outline-2 focus-visible:outline-ring"
                />
              </div>
            )}
            <div role="menu" aria-label={label} className="max-h-64 overflow-y-auto py-0.5" onKeyDown={moveFocus}>
              {shown.length === 0 && (
                <p className="px-3 py-2 text-xs text-muted-foreground">No matches</p>
              )}
              {shown.map(o => {
                const checked = selected.includes(o.value);
                return (
                  <button
                    key={o.value}
                    type="button"
                    role={single ? "menuitemradio" : "menuitemcheckbox"}
                    aria-checked={checked}
                    onClick={() => pick(o.value)}
                    className="flex w-full items-center gap-2 px-2.5 py-1.5 min-h-8 rounded-lg text-left text-sm hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
                  >
                    <span
                      aria-hidden
                      className={cn(
                        "inline-flex shrink-0 items-center justify-center w-4 h-4 border",
                        single ? "rounded-full" : "rounded",
                        checked ? "bg-primary border-primary text-primary-foreground" : "border-input",
                      )}
                    >
                      {checked && <Check className="w-3 h-3" strokeWidth={3} />}
                    </span>
                    {o.color && <span aria-hidden className="w-2 h-2 shrink-0 rounded-full" style={{ backgroundColor: o.color }} />}
                    <span className="flex-1 truncate">{o.label}</span>
                    {o.count !== undefined && (
                      <span className="text-xs tabular-nums text-muted-foreground">{o.count}</span>
                    )}
                  </button>
                );
              })}
            </div>
            {active && (
              <div className="border-t border-border mt-1 pt-1">
                <button
                  type="button"
                  onClick={() => { onChange([]); setOpen(false); }}
                  className="w-full px-2.5 py-1.5 min-h-8 rounded-lg text-left text-xs font-semibold text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  Clear {label.toLowerCase()}
                </button>
              </div>
            )}
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
      {active && (
        <button
          type="button"
          onClick={() => onChange([])}
          aria-label={`Remove ${label.toLowerCase()} filter`}
          className="inline-flex items-center justify-center w-6 h-6 mr-1 rounded-full hover:bg-primary/15 focus-visible:outline-2 focus-visible:outline-ring"
        >
          <X className="w-3.5 h-3.5" aria-hidden />
        </button>
      )}
    </div>
  );
}

/** Arrow keys move between options in an open filter menu. */
function moveFocus(e: React.KeyboardEvent<HTMLDivElement>) {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
  const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>("[role^=menuitem]"));
  if (items.length === 0) return;
  e.preventDefault();
  const at = items.indexOf(document.activeElement as HTMLElement);
  const next =
    e.key === "Home" ? 0
    : e.key === "End" ? items.length - 1
    : e.key === "ArrowDown" ? (at + 1) % items.length
    : (at - 1 + items.length) % items.length;
  items[next]?.focus();
}

interface FilterClearProps {
  show: boolean;
  onClear: () => void;
}

export function FilterClear({ show, onClear }: FilterClearProps) {
  if (!show) return null;
  return (
    <button
      type="button"
      onClick={onClear}
      className="h-9 md:h-8 px-2.5 rounded-full text-xs font-semibold text-muted-foreground hover:text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
    >
      Clear all
    </button>
  );
}

/** A compact on/off pill, for flags like "Show archived". */
export function FilterToggle({ label, pressed, onChange }: { label: string; pressed: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={() => onChange(!pressed)}
      className={cn(
        "inline-flex items-center gap-1.5 h-9 md:h-8 px-3 rounded-full border text-xs font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-ring",
        pressed
          ? "border-primary/40 bg-primary/10 text-primary"
          : "border-dashed border-input text-muted-foreground hover:text-foreground",
      )}
    >
      {pressed && <Check className="w-3.5 h-3.5" aria-hidden />}
      {label}
    </button>
  );
}
