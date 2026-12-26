import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const enqueue = vi.fn();
const deliver = vi.fn();
vi.mock("@/lib/notifications/outbox", async () => {
  const { webhookConfigured, towncryerConfigured } = await import("@/lib/notifications/channels");
  return {
    anyChannelConfigured: () => webhookConfigured() || towncryerConfigured(),
    enqueueAlert: (p: unknown) => enqueue(p),
    deliverDue: () => deliver(),
  };
});

import { alertInBackground, becameAdmin, buildPayload, isNewSignInAddress, notifySecurityEvent } from "@/lib/security-alerts";

const alert = { event: "mfa.reset", summary: "Two-factor was switched off for a@example.com", target: "a@example.com" } as const;

describe("buildPayload", () => {
  it("adds source, severity and time, and keeps what the caller gave", () => {
    const p = buildPayload(alert, new Date("2026-10-02T09:00:00Z"));
    expect(p.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(p).toMatchObject({ source: "smartvie-pm", severity: "critical", occurredAt: "2026-10-02T09:00:00.000Z", target: "a@example.com" });
  });
});

describe("notifySecurityEvent", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    enqueue.mockReset().mockResolvedValue(1);
    deliver.mockReset().mockResolvedValue(undefined);
    fetchMock.mockReset().mockResolvedValue({ ok: true, status: 200 });
    delete process.env.SECURITY_ALERT_WEBHOOK_URL;
    delete process.env.SECURITY_ALERT_WEBHOOK_SECRET;
    delete process.env.TOWNCRYER_API_KEY;
    delete process.env.TOWNCRYER_ORG_ID;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.SECURITY_ALERT_WEBHOOK_URL;
  });

  it("queues nothing, and says so, when no channel is configured", async () => {
    await notifySecurityEvent(alert);
    expect(enqueue).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalled();
  });

  it("says so, and still drains the queue, when the queue wrote no row", async () => {
    process.env.SECURITY_ALERT_WEBHOOK_URL = "http://n8n.local/webhook/x";
    enqueue.mockResolvedValueOnce(0);
    await expect(notifySecurityEvent(alert)).resolves.toBeUndefined();
    expect(console.warn).toHaveBeenCalled();
    expect(deliver).toHaveBeenCalled();
  });

  it("queues the alert before trying to send it", async () => {
    process.env.SECURITY_ALERT_WEBHOOK_URL = "http://n8n.local/webhook/x";
    await notifySecurityEvent(alert);
    expect(enqueue.mock.calls[0][0]).toMatchObject({ event: "mfa.reset", severity: "critical" });
    expect(enqueue.mock.invocationCallOrder[0]).toBeLessThan(deliver.mock.invocationCallOrder[0]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("goes straight to the webhook when the queue cannot be written", async () => {
    process.env.SECURITY_ALERT_WEBHOOK_URL = "http://n8n.local/webhook/x";
    enqueue.mockRejectedValueOnce(new Error("database is down"));
    await notifySecurityEvent(alert);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).event).toBe("mfa.reset");
  });

  it("never throws, whatever is down", async () => {
    process.env.SECURITY_ALERT_WEBHOOK_URL = "http://n8n.local/webhook/x";
    deliver.mockRejectedValueOnce(new Error("lost the database"));
    await expect(notifySecurityEvent(alert)).resolves.toBeUndefined();
    enqueue.mockRejectedValueOnce(new Error("database is down"));
    fetchMock.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    await expect(notifySecurityEvent(alert)).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalledTimes(3);
  });

  it("alertInBackground returns at once", () => {
    process.env.SECURITY_ALERT_WEBHOOK_URL = "http://n8n.local/webhook/x";
    enqueue.mockReturnValue(new Promise(() => {}));
    expect(alertInBackground(alert)).toBeUndefined();
  });
});

describe("becameAdmin", () => {
  it("is true for a new admin or a promotion, not for an existing admin or other roles", () => {
    expect(becameAdmin(null, "ADMIN")).toBe(true);
    expect(becameAdmin("PM", "ADMIN")).toBe(true);
    expect(becameAdmin("ADMIN", "ADMIN")).toBe(false);
    expect(becameAdmin("ADMIN", "PM")).toBe(false);
    expect(becameAdmin(null, "PM")).toBe(false);
  });
});

describe("isNewSignInAddress", () => {
  const dbWith = (any: number, here: number) =>
    ({ auditLog: { count: vi.fn().mockResolvedValueOnce(any).mockResolvedValueOnce(here) } }) as never;

  it("is new only when there is history and none from this address", async () => {
    expect(await isNewSignInAddress(dbWith(3, 0), "u1", "203.0.113.9")).toBe(true);
    expect(await isNewSignInAddress(dbWith(3, 1), "u1", "203.0.113.9")).toBe(false);
  });
  it("is not new on a first ever sign-in, or when the address is unknown", async () => {
    expect(await isNewSignInAddress(dbWith(0, 0), "u1", "203.0.113.9")).toBe(false);
    expect(await isNewSignInAddress(dbWith(3, 0), "u1", null)).toBe(false);
  });
});
