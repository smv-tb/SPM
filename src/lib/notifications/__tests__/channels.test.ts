import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  forgetTowncryerToken, sendTowncryer, sendWebhook, signBody, SIGNATURE_HEADER, towncryerConfigured,
  towncryerHalfConfigured, TOWNCRYER_EVENT,
} from "@/lib/notifications/channels";
import { buildPayload } from "@/lib/security-alerts";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

const payload = buildPayload({
  event: "bank.details_changed",
  summary: "A bank account was added: Private Reserve",
  actor: "actor@example.test",
  target: "target@example.test",
  ipAddress: "203.0.113.9",
  details: { reason: "a private reason" },
});
const admin = { id: "u1", email: "admin@example.test" };
const fetchMock = vi.fn();
const reply = (status: number, body: unknown = {}) => ({ ok: status < 300, status, json: async () => body });
const calls = () => fetchMock.mock.calls.map(([url, init]) => ({ url: String(url), init, body: JSON.parse(init.body) }));

beforeEach(() => {
  forgetTowncryerToken();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("SECURITY_ALERT_WEBHOOK_URL", "http://n8n.local/webhook/x");
  vi.stubEnv("SECURITY_ALERT_WEBHOOK_SECRET", "");
  vi.stubEnv("TOWNCRYER_API_KEY", "test-key");
  vi.stubEnv("TOWNCRYER_ORG_ID", "org-1");
  vi.stubEnv("NEXTAUTH_URL", "https://pm.example.test/login");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("signBody", () => {
  it("is a stable HMAC that changes with the body and the secret", () => {
    const sig = signBody("{}", "s1");
    expect(sig).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(signBody("{}", "s1")).toBe(sig);
    expect(signBody("{ }", "s1")).not.toBe(sig);
    expect(signBody("{}", "s2")).not.toBe(sig);
  });
});

describe("webhook", () => {
  it("posts the whole alert, signed only when a secret is set", async () => {
    fetchMock.mockResolvedValue(reply(200));
    await sendWebhook(payload);
    expect(calls()[0].body).toEqual(payload);
    expect(calls()[0].init.headers[SIGNATURE_HEADER]).toBeUndefined();
    vi.stubEnv("SECURITY_ALERT_WEBHOOK_SECRET", "shh");
    await sendWebhook(payload);
    expect(calls()[1].init.headers[SIGNATURE_HEADER]).toBe(signBody(calls()[1].init.body, "shh"));
  });

  it("fails when it is refused", async () => {
    fetchMock.mockResolvedValue(reply(500));
    await expect(sendWebhook(payload)).rejects.toThrow("500");
  });
});

describe("Towncryer", () => {
  it("is on only with both settings", () => {
    expect(towncryerConfigured()).toBe(true);
    expect(towncryerHalfConfigured()).toBe(false);
    vi.stubEnv("TOWNCRYER_ORG_ID", "");
    expect(towncryerConfigured()).toBe(false);
    expect(towncryerHalfConfigured()).toBe(true);
  });

  it("exchanges the key for a token and publishes the event to one person", async () => {
    fetchMock.mockResolvedValueOnce(reply(200, { accessToken: "tok" })).mockResolvedValueOnce(reply(202));
    await sendTowncryer(payload, admin);
    const [login, event] = calls();
    expect(login.url).toBe("https://api.towncryer.io/api/v1/auth/authorize/client");
    expect(event.url).toBe("https://api.towncryer.io/api/v1/events");
    expect(event.init.headers).toMatchObject({ Authorization: "Bearer tok", "X-Tenant-ID": "org-1" });
    expect(event.init.redirect).toBe("error");
    expect(event.body).toMatchObject({ name: TOWNCRYER_EVENT, customer: { externalId: "u1", email: admin.email } });
    expect(event.body.data).toMatchObject({ alertId: payload.id, severity: "critical", appUrl: "https://pm.example.test" });
  });

  it("is never told who, what or from where", async () => {
    fetchMock.mockResolvedValueOnce(reply(200, { accessToken: "tok" })).mockResolvedValueOnce(reply(202));
    await sendTowncryer(payload, admin);
    const sent = calls()[1].init.body;
    for (const secret of ["Private Reserve", "actor@", "target@", "203.0.113.9", "private reason", "test-key"]) {
      expect(sent).not.toContain(secret);
    }
  });

  it("reuses the token until it expires", async () => {
    const login = (accessToken: string, inMs: number) => reply(200, { accessToken, expiresAt: Math.floor((Date.now() + inMs) / 1000) });
    fetchMock.mockResolvedValueOnce(login("a", 600_000)).mockResolvedValue(reply(202));
    await sendTowncryer(payload, admin);
    await sendTowncryer(payload, admin);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    forgetTowncryerToken();
    fetchMock.mockReset().mockResolvedValueOnce(login("b", 1_000)).mockResolvedValueOnce(reply(202))
      .mockResolvedValueOnce(login("c", 1_000)).mockResolvedValueOnce(reply(202));
    await sendTowncryer(payload, admin);
    await sendTowncryer(payload, admin);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("signs in again once when the token is refused, then gives up", async () => {
    fetchMock.mockResolvedValueOnce(reply(200, { accessToken: "old" })).mockResolvedValueOnce(reply(401))
      .mockResolvedValueOnce(reply(200, { accessToken: "new" })).mockResolvedValueOnce(reply(401));
    await expect(sendTowncryer(payload, admin)).rejects.toThrow("401");
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(calls()[3].init.headers.Authorization).toBe("Bearer new");
  });

  it("fails when sign-in is refused or returns no token", async () => {
    fetchMock.mockResolvedValueOnce(reply(403));
    await expect(sendTowncryer(payload, admin)).rejects.toThrow("sign-in answered 403");
    fetchMock.mockResolvedValueOnce(reply(200, {}));
    await expect(sendTowncryer(payload, admin)).rejects.toThrow("no token");
  });
});
