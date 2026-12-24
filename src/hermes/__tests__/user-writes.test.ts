import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * The last-admin rule is decided inside the transaction, after the active
 * administrators' rows are locked, and every user change made through Hermes
 * alerts the administrators after it commits (plan H3.2, H3.3).
 */

const tx = {
  $queryRaw: vi.fn(),
  user: { findUnique: vi.fn(), update: vi.fn(), delete: vi.fn(), create: vi.fn() },
};
vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: (fn: (t: typeof tx) => unknown) => fn(tx),
    user: { findUnique: (...a: unknown[]) => tx.user.findUnique(...a) },
  },
}));
const alerts = vi.fn();
vi.mock("@/lib/security-alerts", async (orig) => ({
  ...(await orig<typeof import("@/lib/security-alerts")>()),
  alertInBackground: (a: unknown) => alerts(a),
}));
const audits = vi.fn();
vi.mock("@/lib/user-audit", () => ({
  recordUserCreated: (...a: unknown[]) => audits("created", ...a),
  recordUserChanged: (...a: unknown[]) => audits("changed", ...a),
  recordUserDeleted: (...a: unknown[]) => audits("deleted", ...a),
}));

import { registerUserTools } from "@/hermes/tools/users";
import { runAsPrincipal } from "@/lib/hermes-principal";

const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
registerUserTools(handlers);
const call = (name: string, args: Record<string, unknown>) =>
  runAsPrincipal({ tokenId: "t", name: "ops-bot", scopes: new Set(["users:manage"]) }, () => handlers.get(name)!(args)) as Promise<
    Record<string, unknown>
  >;

const admin = { id: "a1", email: "a@example.test", name: "A", role: "ADMIN", isActive: true, mustChangePassword: false, securityStamp: "s" };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("last active admin", () => {
  it("is not demoted, and the check runs under the lock", async () => {
    tx.$queryRaw.mockResolvedValue([{ id: "a1" }]);
    tx.user.findUnique.mockResolvedValue(admin);
    expect(await call("user_update", { id: "a1", role: "PM" })).toEqual({ error: "Cannot demote the last active admin" });
    expect(String(tx.$queryRaw.mock.calls[0][0].join("?"))).toContain("FOR UPDATE");
    expect(tx.user.update).not.toHaveBeenCalled();
    expect(alerts).not.toHaveBeenCalled();
  });

  it("is not deactivated or deleted", async () => {
    tx.$queryRaw.mockResolvedValue([{ id: "a1" }]);
    tx.user.findUnique.mockResolvedValue(admin);
    expect(await call("user_update", { id: "a1", isActive: false })).toEqual({ error: "Cannot deactivate the last active admin" });
    expect(await call("user_delete", { id: "a1" })).toEqual({ error: "Cannot delete the last active admin" });
    expect(tx.user.delete).not.toHaveBeenCalled();
  });

  it("may go when another active admin remains, and the change is alerted with the token's name", async () => {
    tx.$queryRaw.mockResolvedValue([{ id: "a1" }, { id: "a2" }]);
    tx.user.findUnique.mockResolvedValue(admin);
    expect(await call("user_delete", { id: "a1" })).toEqual({ ok: true });
    expect(audits).toHaveBeenCalledWith("deleted", tx, { actor: { type: "HERMES", label: "ops-bot" } }, "a1", admin);
    expect(alerts).toHaveBeenCalledWith(expect.objectContaining({ event: "hermes.user_changed", target: admin.email }));
    expect(alerts.mock.calls[0][0].actor).toContain("ops-bot");
  });

  it("an inactive admin does not count as the one that remains", async () => {
    // Only a2 is an active admin; deleting a1 (inactive) leaves it, deleting a2 does not.
    tx.$queryRaw.mockResolvedValue([{ id: "a2" }]);
    tx.user.findUnique.mockResolvedValue({ ...admin, id: "a1", isActive: false });
    expect(await call("user_delete", { id: "a1" })).toEqual({ ok: true });
    tx.user.findUnique.mockResolvedValue({ ...admin, id: "a2" });
    expect(await call("user_delete", { id: "a2" })).toEqual({ error: "Cannot delete the last active admin" });
  });
});

describe("alerts", () => {
  it("fire for a change that changed something, and not for one that changed nothing", async () => {
    tx.$queryRaw.mockResolvedValue([{ id: "a1" }]);
    const user = { ...admin, id: "u1", email: "u@example.test", role: "VIEWER" };
    tx.user.findUnique.mockResolvedValue(user);
    tx.user.update.mockResolvedValue({ ...user, name: "New" });
    await call("user_update", { id: "u1", name: "New" });
    expect(alerts).toHaveBeenCalledTimes(1);
    expect(alerts.mock.calls[0][0]).toMatchObject({ event: "hermes.user_changed", details: { action: "update", fields: "name" } });

    alerts.mockClear();
    tx.user.update.mockResolvedValue(user);
    await call("user_update", { id: "u1", name: user.name });
    expect(alerts).not.toHaveBeenCalled();
  });

  it("refuses an unknown role filter instead of passing it to the database", async () => {
    expect(await call("user_list", { role: "ROOT" })).toMatchObject({ error: expect.stringContaining("role must be") });
  });
});
