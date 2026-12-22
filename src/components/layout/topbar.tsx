"use client";

import { ChevronRight } from "lucide-react";
import Link from "next/link";
import { AccountMenu } from "@/components/layout/account-menu";
import { useFrameUser } from "@/components/layout/user-context";
import { SectionTabs } from "@/components/layout/section-tabs";

interface Crumb {
  label: string;
  href?: string;
}

interface TopbarProps {
  title: string;
  subtitle?: string;
  actions?: React.ReactNode;
  breadcrumbs?: Crumb[];
}

export function Topbar({ title, subtitle, actions, breadcrumbs }: TopbarProps) {
  const user = useFrameUser();
  const trail: Crumb[] = [...(user?.orgName ? [{ label: user.orgName }] : []), ...(breadcrumbs ?? [])];
  return (
    <header className="pl-16 pr-4 lg:px-8 border-b border-border bg-card shrink-0 sticky top-0 z-30">
      {/* On phones the page's buttons get a row of their own, so they neither run off the edge nor squeeze out the title. */}
      <div className="flex flex-wrap sm:flex-nowrap items-center justify-between gap-x-3 sm:gap-x-0 gap-y-2 min-h-16 py-2">
      <div className="min-w-0 flex-1">
        {trail.length > 0 && (
          <nav aria-label="Breadcrumb" className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground mb-0.5">
            {trail.map((crumb, i) => {
              const last = i === trail.length - 1;
              return (
                <span key={i} className="flex items-center gap-1.5">
                  {i > 0 && <ChevronRight className="w-3 h-3 opacity-60" aria-hidden />}
                  {crumb.href && !last ? (
                    <Link href={crumb.href} className="hover:text-primary underline-offset-2 hover:underline">{crumb.label}</Link>
                  ) : (
                    <span aria-current={last ? "page" : undefined} className={last ? "font-semibold text-foreground" : undefined}>{crumb.label}</span>
                  )}
                </span>
              );
            })}
          </nav>
        )}
        <h1 className="text-xl font-bold text-foreground truncate">{title}</h1>
        {subtitle && <p className="text-sm text-muted-foreground">{subtitle}</p>}
      </div>
      {actions && (
        <div className="order-last sm:order-none w-full sm:w-auto sm:shrink-0 sm:mr-3 flex flex-wrap sm:flex-nowrap items-center gap-2 sm:gap-3 [&>div]:flex-wrap sm:[&>div]:flex-nowrap">
          {actions}
        </div>
      )}
      <div className="shrink-0">
        <AccountMenu />
      </div>
      </div>
      <SectionTabs role={user?.role ?? null} />
    </header>
  );
}
