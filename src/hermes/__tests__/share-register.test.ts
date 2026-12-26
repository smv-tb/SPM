import { describe, it, expect, vi, beforeEach } from "vitest";
import { Prisma } from "@prisma/client";

const loadShareRegister = vi.fn();
const classFindMany = vi.fn();
const memberFindMany = vi.fn();
const eventFindMany = vi.fn();
const eventCount = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: {
    shareClass: { findMany: (...a: unknown[]) => classFindMany(...a) },
    shareMember: { findMany: (...a: unknown[]) => memberFindMany(...a) },
    shareEvent: { findMany: (...a: unknown[]) => eventFindMany(...a), count: (...a: unknown[]) => eventCount(...a) },
  },
}));
vi.mock("@/lib/companies-house/share-register-query", () => ({
  loadShareRegister: (...a: unknown[]) => loadShareRegister(...a),
}));

import { registerShareRegisterTools } from "@/hermes/tools/share-register";
import { scopeForTool } from "@/hermes/scopes";
import { toolKind } from "@/hermes/tool-policy";

const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
registerShareRegisterTools(handlers);
const call = (name: string, args: Record<string, unknown> = {}) =>
  handlers.get(name)!(args) as Promise<Record<string, unknown>>;

const NAMES = ["share_register_view", "share_class_list", "share_member_list", "share_event_list"];

beforeEach(() => {
  for (const fn of [loadShareRegister, classFindMany, memberFindMany, eventFindMany, eventCount]) fn.mockReset();
});

describe("Hermes share register tools", () => {
  it("are all reads under the plain read scope", () => {
    expect([...handlers.keys()].sort()).toEqual([...NAMES].sort());
    for (const name of NAMES) {
      expect(toolKind(name), name).toBe("read");
      expect(scopeForTool(name), name).toBe("read");
    }
  });

  it("returns the register as at a date without member addresses", async () => {
    loadShareRegister.mockResolvedValue({
      asAt: "2026-03-31",
      statement: { classes: [], totalShares: 100, totalNominalPence: 100, totalUnpaidPence: 0 },
      members: [{ memberId: "m1", name: "A Holder", address: "1 Private Road", classId: "c1", className: "Ordinary", shares: 100 }],
    });
    const r = await call("share_register_view", { asAt: "2026-03-31T09:00:00Z" });
    expect(loadShareRegister.mock.calls[0][1]).toBe("2026-03-31");
    expect(r.members).toEqual([{ memberId: "m1", name: "A Holder", classId: "c1", className: "Ordinary", shares: 100 }]);
    expect(JSON.stringify(r)).not.toContain("Private Road");
  });

  it("lists members without addresses", async () => {
    memberFindMany.mockResolvedValue([{ id: "m1", kind: "INDIVIDUAL", name: "A Holder", address: "1 Private Road", archivedAt: null }]);
    const r = await call("share_member_list", { includeArchived: false });
    expect(memberFindMany.mock.calls[0][0].where).toEqual({ archivedAt: null });
    expect(r.members).toEqual([{ id: "m1", kind: "INDIVIDUAL", name: "A Holder", archived: false }]);
  });

  it("lists classes with nominal value as text", async () => {
    classFindMany.mockResolvedValue([
      { id: "c1", name: "Ordinary", currency: "GBP", nominalValue: new Prisma.Decimal("0.0001"), rights: "Full", archivedAt: null },
    ]);
    const r = await call("share_class_list");
    expect(classFindMany.mock.calls[0][0].where).toEqual({});
    expect(r.classes).toEqual([{ id: "c1", name: "Ordinary", currency: "GBP", nominalValue: "0.0001", rights: "Full", archived: false }]);
  });

  it("filters events by member on either side and pages them", async () => {
    eventCount.mockResolvedValue(0);
    eventFindMany.mockResolvedValue([]);
    const r = await call("share_event_list", { memberId: "m1", kind: "TRANSFER", page: 2 });
    const query = eventFindMany.mock.calls[0][0];
    expect(query.where).toEqual({ kind: "TRANSFER", OR: [{ memberId: "m1" }, { fromMemberId: "m1" }, { toMemberId: "m1" }] });
    expect(query.skip).toBe(100);
    expect(r).toMatchObject({ events: [], total: 0, page: 2, pageSize: 100 });
  });

  it("refuses an unknown event kind without querying", async () => {
    const r = await call("share_event_list", { kind: "MERGER" });
    expect(r.error).toMatch(/kind must be one of/);
    expect(eventFindMany).not.toHaveBeenCalled();
  });
});
