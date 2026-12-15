import { describe, it, expect } from "vitest";
import { generateToken, hashToken, ipAllowed, looksLikeToken, normaliseAllowedIp, tokenProblem } from "../api-tokens";
import { HERMES_SCOPES, LEGACY_SCOPES, DEFAULT_SCOPES, isScope } from "../scopes";

describe("token format", () => {
  it("is svp_<prefix>_<secret>, unique, and stored only as a hash", () => {
    const a = generateToken();
    const b = generateToken();
    expect(a.token).toMatch(/^svp_[0-9a-f]{8}_[0-9a-f]{64}$/);
    expect(looksLikeToken(a.token)).toBe(true);
    expect(a.token).not.toBe(b.token);
    expect(a.token.startsWith(`svp_${a.prefix}_`)).toBe(true);
    expect(a.tokenHash).toBe(hashToken(a.token));
    expect(a.tokenHash).not.toContain(a.token.slice(-16));
  });
  it("does not mistake other strings for tokens", () => {
    for (const s of ["", "svp_x_y", "legacy-secret", `${generateToken().token}0`, generateToken().token.toUpperCase()]) expect(looksLikeToken(s), s).toBe(false);
  });
});

describe("address allowlist", () => {
  it("allows anyone when empty, and nobody unidentified when not", () => {
    expect(ipAllowed("198.51.100.1", [])).toBe(true);
    expect(ipAllowed(null, [])).toBe(true);
    expect(ipAllowed(null, ["198.51.100.1"])).toBe(false);
  });
  it("matches exact addresses, IPv4-mapped IPv6 and IPv4 ranges", () => {
    expect(ipAllowed("198.51.100.1", ["198.51.100.1"])).toBe(true);
    expect(ipAllowed("198.51.100.2", ["198.51.100.1"])).toBe(false);
    expect(ipAllowed("::ffff:198.51.100.1", ["198.51.100.1"])).toBe(true);
    expect(ipAllowed("2001:db8::1", ["2001:db8::1"])).toBe(true);
    expect(ipAllowed("10.1.2.3", ["10.1.0.0/16"])).toBe(true);
    expect(ipAllowed("10.2.2.3", ["10.1.0.0/16"])).toBe(false);
    expect(ipAllowed("2001:db8::1", ["10.1.0.0/16"])).toBe(false);
  });
  it("accepts only real addresses and sensible ranges when saving", () => {
    expect(normaliseAllowedIp(" 198.51.100.1 ")).toBe("198.51.100.1");
    expect(normaliseAllowedIp("10.0.0.0/8")).toBe("10.0.0.0/8");
    expect(normaliseAllowedIp("2001:DB8::1")).toBe("2001:db8::1");
    for (const bad of ["", "hello", "300.1.1.1", "10.0.0.0/33", "0.0.0.0/0", "10.0.0.0/4", "1.2.3", "10.0.0.0/x", "a b"]) expect(normaliseAllowedIp(bad), bad).toBeNull();
  });
});

describe("whether a token may be used", () => {
  const base = { expiresAt: new Date("2027-01-01"), revokedAt: null, allowedIps: [] as string[] };
  const now = new Date("2026-12-15");
  it("is fine until it expires, is revoked or comes from elsewhere", () => {
    expect(tokenProblem(base, "1.1.1.1", now)).toBeNull();
    expect(tokenProblem({ ...base, expiresAt: now }, "1.1.1.1", now)).toBe("expired");
    expect(tokenProblem({ ...base, revokedAt: new Date("2026-12-01") }, "1.1.1.1", now)).toBe("revoked");
    expect(tokenProblem({ ...base, allowedIps: ["2.2.2.2"] }, "1.1.1.1", now)).toBe("ip_not_allowed");
  });
});

describe("scopes", () => {
  it("default to read only, and the legacy token never gets the dangerous ones", () => {
    expect(DEFAULT_SCOPES).toEqual(["read"]);
    for (const s of ["users:manage", "books:post", "funding:delete"]) expect(LEGACY_SCOPES).not.toContain(s);
    expect(isScope("read")).toBe(true);
    expect(isScope("admin")).toBe(false);
    expect(new Set(HERMES_SCOPES).size).toBe(HERMES_SCOPES.length);
  });
});
