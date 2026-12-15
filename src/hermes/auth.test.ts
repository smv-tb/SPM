import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const db = vi.hoisted(() => ({ rows: new Map<string, Record<string, unknown>>(), updates: [] as unknown[] }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    apiToken: {
      findUnique: async ({ where }: { where: { tokenHash: string } }) => db.rows.get(where.tokenHash) ?? null,
      update: async (args: unknown) => {
        db.updates.push(args);
        return {};
      },
    },
  },
}));

import { extractBearerToken, matchesLegacyToken, withHermesAuth, TOUCH_EVERY_MS } from "./auth";
import { generateToken } from "./api-tokens";

const NOW = new Date("2026-12-15T12:00:00Z");
const req = (token?: string, headers: Record<string, string> = {}) =>
  new Request("http://x/api/hermes", { headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } });

function issue(over: Record<string, unknown> = {}) {
  const t = generateToken();
  db.rows.set(t.tokenHash, {
    id: "tok1",
    name: "reader",
    prefix: t.prefix,
    tokenHash: t.tokenHash,
    scopes: ["read", "bogus"],
    allowedIps: [],
    expiresAt: new Date("2027-01-01T00:00:00Z"),
    revokedAt: null,
    lastUsedAt: null,
    lastUsedIp: null,
    ...over,
  });
  return t.token;
}

describe("Hermes auth", () => {
  const ORIGINAL = process.env.HERMES_API_TOKEN;
  beforeEach(() => {
    process.env.HERMES_API_TOKEN = "legacy-secret";
    db.rows.clear();
    db.updates.length = 0;
  });
  afterEach(() => {
    process.env.HERMES_API_TOKEN = ORIGINAL;
  });

  it("accepts a stored token and gives it only the scopes it knows", async () => {
    const result = await withHermesAuth(req(issue()), NOW);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.principal).toMatchObject({ tokenId: "tok1", name: "reader" });
      expect([...result.principal.scopes]).toEqual(["read"]);
    }
  });

  it.each([
    ["revoked", { revokedAt: new Date("2026-12-01") }],
    ["expired", { expiresAt: new Date("2026-12-14") }],
    ["from another address", { allowedIps: ["203.0.113.5"] }],
  ])("refuses a token that is %s, with the same answer as an unknown one", async (_l, over) => {
    const a = await withHermesAuth(req(issue(over)), NOW);
    const unknown = await withHermesAuth(req(generateToken().token), NOW);
    expect(a).toEqual(unknown);
    expect(a.ok).toBe(false);
  });

  it("checks the address against the allowlist, and refuses a caller with no known address", async () => {
    const token = issue({ allowedIps: ["203.0.113.0/24"] });
    expect((await withHermesAuth(req(token, { "x-real-ip": "203.0.113.9" }), NOW)).ok).toBe(true);
    expect((await withHermesAuth(req(token, { "x-real-ip": "198.51.100.9" }), NOW)).ok).toBe(false);
    expect((await withHermesAuth(req(token), NOW)).ok).toBe(false);
  });

  it("records use at most once a minute", async () => {
    const token = issue({ lastUsedAt: new Date(NOW.getTime() - 5_000) });
    await withHermesAuth(req(token), NOW);
    expect(db.updates).toHaveLength(0);
    const old = issue({ lastUsedAt: new Date(NOW.getTime() - TOUCH_EVERY_MS - 1) });
    await withHermesAuth(req(old), NOW);
    expect(db.updates).toHaveLength(1);
  });

  it("still accepts the legacy token, with fewer scopes than a god-mode token had", async () => {
    const result = await withHermesAuth(req("legacy-secret"), NOW);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.principal.tokenId).toBeNull();
      expect(result.principal.scopes.has("projects:write")).toBe(true);
      for (const s of ["users:manage", "books:post", "funding:delete", "books:draft"]) expect(result.principal.scopes.has(s)).toBe(false);
    }
  });

  it("rejects everything else", async () => {
    expect((await withHermesAuth(req(), NOW)).ok).toBe(false);
    expect((await withHermesAuth(req("wrong"), NOW)).ok).toBe(false);
    delete process.env.HERMES_API_TOKEN;
    expect((await withHermesAuth(req("legacy-secret"), NOW)).ok).toBe(false);
  });

  it("compares the legacy token in constant time and never matches an unset one", () => {
    expect(matchesLegacyToken("legacy-secret")).toBe(true);
    expect(matchesLegacyToken("legacy-secreu")).toBe(false);
    expect(matchesLegacyToken(null)).toBe(false);
  });

  describe("extractBearerToken", () => {
    it("reads a well-formed header and nothing else", () => {
      expect(extractBearerToken(req("abc"))).toBe("abc");
      expect(extractBearerToken(new Request("http://x", { headers: { authorization: "Basic abc" } }))).toBeNull();
      expect(extractBearerToken(req())).toBeNull();
    });
  });
});
