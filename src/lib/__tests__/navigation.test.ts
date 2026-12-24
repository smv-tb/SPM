import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  NAV_GROUPS,
  SETTINGS_LINKS,
  activeItemId,
  areaForPath,
  filterJumpTargets,
  jumpTargets,
  navForRole,
  sectionTabsFor,
} from "@/lib/navigation";

const APP = path.resolve(__dirname, "../../app/(app)");

function allHrefs(): string[] {
  const hrefs = NAV_GROUPS.flatMap((g) => g.items.flatMap((i) => [i.href, ...(i.tabs ?? []).map((t) => t.href)]));
  return [...hrefs, ...SETTINGS_LINKS.map((l) => l.href)];
}

describe("navigation", () => {
  it("links only to pages that exist", () => {
    for (const href of allHrefs()) {
      expect(existsSync(path.join(APP, href, "page.tsx")), href).toBe(true);
    }
  });

  it("lists each page once in the menu", () => {
    const menu = NAV_GROUPS.flatMap((g) => g.items.flatMap((i) => (i.tabs ? i.tabs.map((t) => t.href) : [i.href])));
    expect(new Set(menu).size).toBe(menu.length);
  });

  it("leads a section item to its first tab", () => {
    for (const item of NAV_GROUPS.flatMap((g) => g.items)) {
      if (item.tabs) expect(item.href).toBe(item.tabs[0]!.href);
    }
  });

  it("hides the books and the share register below PM", () => {
    expect(navForRole("CONTRIBUTOR").map((g) => g.id)).toEqual(["project"]);
    expect(navForRole("PM").map((g) => g.id)).toEqual(["project", "accounting", "company"]);
    expect(navForRole(undefined).map((g) => g.id)).toEqual(["project"]);
  });

  it("keeps admin settings out of the jump list for everyone else", () => {
    const pm = jumpTargets("PM").map((t) => t.href);
    expect(pm).toContain("/books/settings");
    expect(pm).not.toContain("/settings/admin/users");
    expect(jumpTargets("ADMIN").map((t) => t.href)).toContain("/settings/admin/users");
    expect(jumpTargets("CONTRIBUTOR").some((t) => t.href.startsWith("/books"))).toBe(false);
  });

  it("lights the section a page or record belongs to", () => {
    const groups = navForRole("ADMIN");
    expect(activeItemId(groups, "/books")).toBe("books");
    expect(activeItemId(groups, "/books/invoices")).toBe("sales");
    expect(activeItemId(groups, "/books/invoices/abc")).toBe("sales");
    expect(activeItemId(groups, "/books/bank/abc/reconcile")).toBe("bank");
    expect(activeItemId(groups, "/books/vat-return")).toBe("books-reports");
    expect(activeItemId(groups, "/books/year-end")).toBe("books-reports");
    expect(activeItemId(groups, "/milestones/abc")).toBe("work");
    expect(activeItemId(groups, "/gantt")).toBe("work");
    expect(activeItemId(groups, "/reports")).toBe("project-reports");
    // Overview is exact: it is not lit on the books settings page.
    expect(activeItemId(groups, "/books/settings")).toBeNull();
    expect(activeItemId(groups, "/settings/profile")).toBeNull();
  });

  it("puts each page in one area, and settings in none", () => {
    const groups = navForRole("ADMIN");
    expect(areaForPath(groups, "/dashboard")).toBe("project");
    expect(areaForPath(groups, "/milestones/abc")).toBe("project");
    expect(areaForPath(groups, "/books")).toBe("accounting");
    expect(areaForPath(groups, "/books/settings")).toBe("accounting");
    expect(areaForPath(groups, "/company/shares")).toBe("company");
    expect(areaForPath(groups, "/company/connected")).toBe("company");
    expect(areaForPath(groups, "/settings/profile")).toBeNull();
    // Nobody is left in an area they cannot open.
    expect(areaForPath(navForRole("CONTRIBUTOR"), "/books")).toBe("project");
  });

  it("keeps every area short", () => {
    for (const group of NAV_GROUPS) expect(group.items.length, group.id).toBeLessThanOrEqual(7);
  });

  it("shows section tabs on list pages only", () => {
    const groups = navForRole("ADMIN");
    expect(sectionTabsFor(groups, "/books/credit-notes")?.item.id).toBe("sales");
    expect(sectionTabsFor(groups, "/tasks")?.tabs.map((t) => t.label)).toEqual(["Tasks", "Milestones", "Timeline"]);
    expect(sectionTabsFor(groups, "/books/invoices/new")).toBeNull();
    expect(sectionTabsFor(groups, "/books")).toBeNull();
    expect(sectionTabsFor(groups, "/funding")).toBeNull();
  });

  it("finds pages by label, section or keyword", () => {
    const targets = jumpTargets("ADMIN");
    expect(filterJumpTargets(targets, "inv")[0]?.href).toBe("/books/invoices");
    expect(filterJumpTargets(targets, "gantt")[0]?.href).toBe("/gantt");
    expect(filterJumpTargets(targets, "sales cred")[0]?.href).toBe("/books/credit-notes");
    expect(filterJumpTargets(targets, "  ")).toHaveLength(targets.length);
    expect(filterJumpTargets(targets, "zzzz")).toEqual([]);
  });
});
