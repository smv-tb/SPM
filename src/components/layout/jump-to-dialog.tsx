"use client";

import { useEffect, useMemo, useState } from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { useRouter } from "next/navigation";
import { CornerDownLeft, Search } from "lucide-react";
import { cn } from "@/lib/utils";
import { filterJumpTargets, jumpTargets } from "@/lib/navigation";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  userRole: string | null;
}

/**
 * Ctrl/⌘ K: type part of a page's name and press Enter. A combobox over the
 * menu's pages, so keyboard and screen-reader users reach any screen without
 * tabbing through the sidebar.
 */
export function JumpToDialog({ open, onOpenChange, userRole }: Props) {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/50" />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          className="fixed left-1/2 top-[12vh] z-50 w-[min(36rem,calc(100vw-2rem))] -translate-x-1/2 overflow-hidden rounded-2xl border border-border bg-popover text-popover-foreground shadow-[var(--shadow-elevated)]"
        >
          <DialogPrimitive.Title className="sr-only">Jump to a page</DialogPrimitive.Title>
          {/* Remounted on each open, so the search starts empty. */}
          {open && <JumpList userRole={userRole} onDone={() => onOpenChange(false)} />}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

const optionId = (i: number) => `jump-option-${i}`;

function JumpList({ userRole, onDone }: { userRole: string | null; onDone: () => void }) {
  const router = useRouter();
  const all = useMemo(() => jumpTargets(userRole), [userRole]);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const results = useMemo(() => filterJumpTargets(all, query), [all, query]);
  const active = Math.min(index, Math.max(results.length - 1, 0));
  useEffect(() => {
    document.getElementById(optionId(active))?.scrollIntoView({ block: "nearest" });
  }, [active]);

  function go(href: string) {
    onDone();
    router.push(href);
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setIndex((active + 1) % Math.max(results.length, 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setIndex((active - 1 + results.length) % Math.max(results.length, 1));
    } else if (e.key === "Home" && results.length) {
      e.preventDefault();
      setIndex(0);
    } else if (e.key === "End" && results.length) {
      e.preventDefault();
      setIndex(results.length - 1);
    } else if (e.key === "Enter" && results[active]) {
      e.preventDefault();
      go(results[active].href);
    }
  }

  return (
    <>
      <div className="flex items-center gap-3 border-b border-border px-4">
        <Search className="w-4 h-4 shrink-0 text-muted-foreground" aria-hidden />
        {/* The dialog focuses this, its first control, when it opens. */}
        <input
          role="combobox"
          aria-expanded={results.length > 0}
          aria-controls="jump-results"
          aria-autocomplete="list"
          aria-activedescendant={results.length ? optionId(active) : undefined}
          aria-label="Page name"
          placeholder="Jump to a page…"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setIndex(0);
          }}
          onKeyDown={onKeyDown}
          className="h-14 flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground"
        />
      </div>
      <ul id="jump-results" role="listbox" aria-label="Pages" className="max-h-[min(24rem,60vh)] overflow-y-auto p-2">
        {results.map((t, i) => (
          <li
            key={t.href}
            id={optionId(i)}
            role="option"
            aria-selected={i === active}
            onMouseMove={() => setIndex(i)}
            onClick={() => go(t.href)}
            className={cn(
              "flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2.5",
              i === active ? "bg-accent text-accent-foreground" : "text-foreground"
            )}
          >
            <span className="font-semibold">{t.label}</span>
            <span className="text-sm text-muted-foreground">{t.section}</span>
            {i === active && <CornerDownLeft className="ml-auto w-4 h-4 text-muted-foreground" aria-hidden />}
          </li>
        ))}
      </ul>
      {results.length === 0 && <p className="px-5 pb-5 text-sm text-muted-foreground">No page matches “{query.trim()}”.</p>}
      <p role="status" className="sr-only">
        {results.length === 0 ? "No pages match" : `${results.length} page${results.length === 1 ? "" : "s"}`}
      </p>
    </>
  );
}
