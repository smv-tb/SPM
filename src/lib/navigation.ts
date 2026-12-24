import { roleHasPermission, type Permission } from "@/lib/permissions";

/**
 * The app's menu, in one place: the sidebar, the section tabs under the top bar
 * and the jump-to dialog all read it, so they cannot drift apart.
 *
 * A sidebar item either opens one page or stands for a section whose pages are
 * shown as tabs (Sales: Invoices, Credit notes…). The tab pages keep their own
 * URLs; the item links to the first one.
 *
 * Kept free of React and icons so it can be unit-tested; the sidebar maps item
 * ids to icons.
 */

export interface NavLink {
  href: string;
  label: string;
  permission?: Permission;
  /** Extra words the jump-to dialog matches on. */
  keywords?: string;
}

export interface NavItem {
  id: string;
  label: string;
  href: string;
  /** Match the path exactly, so an overview link is not lit on every child page. */
  exact?: boolean;
  permission?: Permission;
  /** The section's pages, shown as tabs on each of them. The first is where the item leads. */
  tabs?: NavLink[];
  keywords?: string;
}

export interface NavGroup {
  id: string;
  label: string;
  /** Says what the group follows; announced with it. */
  hint: string;
  permission?: Permission;
  /** Company-wide records, tinted apart from project work. */
  ledger?: boolean;
  /** Short name in the area switcher. */
  areaLabel: string;
  /** Paths that belong to this area; the project area takes whatever no other area claims. */
  prefixes?: string[];
  items: NavItem[];
}

export const NAV_GROUPS: NavGroup[] = [
  {
    id: "project",
    label: "Project",
    hint: "Follows the selected project",
    areaLabel: "Projects",
    items: [
      { id: "dashboard", label: "Dashboard", href: "/dashboard", keywords: "home portfolio" },
      {
        id: "work",
        label: "Work",
        href: "/tasks",
        tabs: [
          { href: "/tasks", label: "Tasks", keywords: "todo spend" },
          { href: "/milestones", label: "Milestones", keywords: "deliverables" },
          { href: "/gantt", label: "Timeline", keywords: "gantt schedule" },
        ],
      },
      { id: "funding", label: "Funding", href: "/funding", keywords: "grants runway cash" },
      { id: "resources", label: "Resources", href: "/resources", keywords: "people equipment" },
      { id: "living-labs", label: "Living Labs", href: "/living-labs", keywords: "labs sites" },
      { id: "project-reports", label: "Reports", href: "/reports", keywords: "project report" },
    ],
  },
  {
    id: "accounting",
    label: "Accounting",
    hint: "Company-wide, not per project",
    permission: "books:view",
    ledger: true,
    areaLabel: "Accounting",
    prefixes: ["/books"],
    items: [
      { id: "books", label: "Overview", href: "/books", exact: true, keywords: "books attention" },
      {
        id: "sales",
        label: "Sales",
        href: "/books/invoices",
        tabs: [
          { href: "/books/invoices", label: "Invoices" },
          { href: "/books/credit-notes", label: "Credit notes", keywords: "refund" },
          { href: "/books/payments", label: "Payments received", keywords: "customer payments" },
          { href: "/books/contacts", label: "Contacts", keywords: "customers suppliers" },
          { href: "/books/products", label: "Products", keywords: "services items" },
        ],
      },
      {
        id: "purchases",
        label: "Purchases",
        href: "/books/bills",
        tabs: [
          { href: "/books/bills", label: "Bills", keywords: "suppliers expenses" },
          { href: "/books/supplier-payments", label: "Bill payments", keywords: "supplier payments" },
          { href: "/books/receipts", label: "Receipts", keywords: "attachments missing" },
        ],
      },
      {
        id: "bank",
        label: "Bank & journals",
        href: "/books/bank",
        tabs: [
          { href: "/books/bank", label: "Bank accounts", keywords: "statements reconcile" },
          { href: "/books/journals", label: "Journals", keywords: "ledger entries" },
          { href: "/books/accounts", label: "Chart of accounts", keywords: "ledger codes" },
        ],
      },
      {
        id: "books-reports",
        label: "Reports",
        href: "/books/profit-and-loss",
        tabs: [
          { href: "/books/profit-and-loss", label: "Profit and loss", keywords: "p&l income" },
          { href: "/books/balance-sheet", label: "Balance sheet" },
          { href: "/books/trial-balance", label: "Trial balance" },
          { href: "/books/aged-debtors", label: "Aged debtors", keywords: "owed overdue" },
          { href: "/books/aged-creditors", label: "Aged creditors", keywords: "owing" },
          { href: "/books/vat-return", label: "VAT return", keywords: "hmrc tax" },
          { href: "/books/year-end", label: "Year end", keywords: "close checklist" },
        ],
      },
    ],
  },
  {
    // Statutory records: members' names and addresses are public-register data, still PM+.
    id: "company",
    label: "Company",
    hint: "Statutory records, not per project",
    permission: "company:view",
    ledger: true,
    areaLabel: "Company",
    prefixes: ["/company"],
    items: [
      { id: "shares", label: "Share register", href: "/company/shares", keywords: "shareholders members allotment" },
      { id: "connected", label: "Connected companies", href: "/company/connected", keywords: "subsidiary parent group loan investment" },
    ],
  },
];

/** Settings pages the jump-to dialog can reach (the settings menu itself is built by its layout). */
export const SETTINGS_LINKS: NavLink[] = [
  { href: "/settings/profile", label: "Profile" },
  { href: "/settings/security", label: "Security", keywords: "password two-factor mfa" },
  { href: "/settings/project", label: "Project settings", keywords: "phases tags custom fields" },
  { href: "/settings/projects", label: "Projects", keywords: "archive create" },
  { href: "/settings/cost-categories", label: "Cost categories" },
  { href: "/settings/organisation", label: "Organisation" },
  { href: "/settings/team", label: "Team", keywords: "members" },
  { href: "/books/settings", label: "Books settings", permission: "books:view", keywords: "vat lock financial year" },
  { href: "/settings/admin/users", label: "Users", permission: "users:manage", keywords: "admin roles" },
  { href: "/settings/admin/api-tokens", label: "API tokens", permission: "users:manage", keywords: "hermes admin" },
];

function allowed(role: unknown, permission: Permission | undefined): boolean {
  return permission === undefined || roleHasPermission(role, permission);
}

/** The menu as this role sees it: groups, items and tabs it may not open are left out. */
export function navForRole(role: unknown): NavGroup[] {
  return NAV_GROUPS.filter((g) => allowed(role, g.permission))
    .map((g) => ({
      ...g,
      items: g.items
        .filter((i) => allowed(role, i.permission))
        .map((i) => (i.tabs ? { ...i, tabs: i.tabs.filter((t) => allowed(role, t.permission)) } : i))
        .filter((i) => !i.tabs || i.tabs.length > 0)
        .map((i) => (i.tabs ? { ...i, href: i.tabs[0]!.href } : i)),
    }))
    .filter((g) => g.items.length > 0);
}

function under(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(href + "/");
}

/**
 * The area (module) a page belongs to, so the sidebar shows only that area's
 * links. Null for pages outside every area (settings), where the sidebar keeps
 * showing the last one.
 */
export function areaForPath(groups: NavGroup[], pathname: string): string | null {
  const claimed = groups.find((g) => g.prefixes?.some((p) => under(pathname, p)));
  if (claimed) return claimed.id;
  if (pathname.startsWith("/settings")) return null;
  return groups.find((g) => !g.prefixes)?.id ?? null;
}

/** The sidebar item to light for this path: the most specific match wins. */
export function activeItemId(groups: NavGroup[], pathname: string): string | null {
  let best: { id: string; length: number } | null = null;
  for (const item of groups.flatMap((g) => g.items)) {
    const hrefs = item.tabs ? item.tabs.map((t) => t.href) : [item.href];
    for (const href of hrefs) {
      const hit = item.exact && !item.tabs ? pathname === href : under(pathname, href);
      if (hit && (!best || href.length > best.length)) best = { id: item.id, length: href.length };
    }
  }
  return best?.id ?? null;
}

/**
 * The tabs to show on this page: only on a section's own list pages, not on a
 * record or a form inside one (those have breadcrumbs).
 */
export function sectionTabsFor(groups: NavGroup[], pathname: string): { item: NavItem; tabs: NavLink[] } | null {
  for (const item of groups.flatMap((g) => g.items)) {
    if (item.tabs && item.tabs.length > 1 && item.tabs.some((t) => t.href === pathname)) {
      return { item, tabs: item.tabs };
    }
  }
  return null;
}

export interface JumpTarget {
  href: string;
  label: string;
  /** Where it lives, read out after the label: "Accounting › Sales". */
  section: string;
  keywords: string;
}

/** Every page this role can open from the menu, flattened for the jump-to dialog. */
export function jumpTargets(role: unknown): JumpTarget[] {
  const targets: JumpTarget[] = [];
  for (const group of navForRole(role)) {
    for (const item of group.items) {
      if (item.tabs) {
        for (const tab of item.tabs) {
          targets.push({ href: tab.href, label: tab.label, section: `${group.label} › ${item.label}`, keywords: tab.keywords ?? "" });
        }
      } else {
        targets.push({ href: item.href, label: item.label, section: group.label, keywords: item.keywords ?? "" });
      }
    }
  }
  for (const link of SETTINGS_LINKS.filter((l) => allowed(role, l.permission))) {
    targets.push({ href: link.href, label: link.label, section: "Settings", keywords: link.keywords ?? "" });
  }
  return targets;
}

/** Targets whose words all appear in the label, section or keywords; label matches first. */
export function filterJumpTargets(targets: JumpTarget[], query: string): JumpTarget[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return targets;
  const scored: { target: JumpTarget; score: number }[] = [];
  for (const target of targets) {
    const label = target.label.toLowerCase();
    const haystack = `${label} ${target.section.toLowerCase()} ${target.keywords.toLowerCase()}`;
    if (!words.every((w) => haystack.includes(w))) continue;
    const score = label.startsWith(words[0]!) ? 0 : label.includes(words[0]!) ? 1 : 2;
    scored.push({ target, score });
  }
  return scored.sort((a, b) => a.score - b.score).map((s) => s.target);
}
