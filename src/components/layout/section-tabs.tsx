"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";
import { navForRole, sectionTabsFor } from "@/lib/navigation";

/**
 * The pages of the current menu section (Sales: Invoices, Credit notes…), shown
 * under the page title on each of them. They change the page, so they are links
 * marked with aria-current, not an ARIA tablist.
 */
export function SectionTabs({ role }: { role: string | null }) {
  const pathname = usePathname();
  const section = sectionTabsFor(navForRole(role), pathname);
  if (!section) return null;

  return (
    <nav aria-label={section.item.label} className="-mb-px overflow-x-auto">
      <ul className="flex gap-1">
        {section.tabs.map((tab) => {
          const active = tab.href === pathname;
          return (
            <li key={tab.href} className="shrink-0">
              <Link
                href={tab.href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "inline-flex items-center min-h-10 px-3 border-b-[3px] text-sm whitespace-nowrap transition-colors",
                  "focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring rounded-t-md",
                  active
                    ? "border-primary text-foreground font-semibold"
                    : "border-transparent text-muted-foreground hover:text-foreground hover:border-border"
                )}
              >
                {tab.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
