import { createHash, randomBytes } from "node:crypto";

/**
 * Token format: `svp_<8 hex>_<64 hex>`. The first part (the prefix) is shown on
 * screens and in logs so a token can be named without being exposed; the second
 * is 256 random bits, which is why a plain SHA-256 is enough to store.
 */
export const TOKEN_PATTERN = /^svp_([0-9a-f]{8})_([0-9a-f]{64})$/;
export const MAX_TOKEN_DAYS = 365;
export const MAX_ALLOWED_IPS = 20;
export const MAX_SESSIONS_PER_TOKEN = 10;

export const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");

export function generateToken(): { token: string; prefix: string; tokenHash: string } {
  const prefix = randomBytes(4).toString("hex");
  const token = `svp_${prefix}_${randomBytes(32).toString("hex")}`;
  return { token, prefix, tokenHash: hashToken(token) };
}

/** True for anything shaped like one of our tokens (a wrong one still hashes and misses). */
export const looksLikeToken = (value: string): boolean => TOKEN_PATTERN.test(value);

// ── IP allowlist ─────────────────────────────────────────────────────────────

/** `::ffff:1.2.3.4` is the same machine as `1.2.3.4`. */
function canonicalIp(ip: string): string {
  const lower = ip.trim().toLowerCase();
  return lower.startsWith("::ffff:") && lower.includes(".") ? lower.slice(7) : lower;
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const v = Number(part);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

const isIpv6 = (ip: string): boolean => ip.includes(":") && /^[0-9a-f:]+$/.test(ip) && ip.split("::").length <= 2;

/** An allowlist entry as it will be stored, or null when it is not an address or an IPv4 range. */
export function normaliseAllowedIp(entry: string): string | null {
  const text = canonicalIp(entry);
  const slash = text.indexOf("/");
  if (slash === -1) return ipv4ToInt(text) !== null || isIpv6(text) ? text : null;
  const base = text.slice(0, slash);
  const bits = text.slice(slash + 1);
  if (ipv4ToInt(base) === null || !/^\d{1,2}$/.test(bits) || Number(bits) > 32) return null;
  // Anything shorter than /8 is "most of the internet": not an allowlist.
  if (Number(bits) < 8) return null;
  return `${base}/${Number(bits)}`;
}

/** An empty list allows every address; otherwise the caller's address must be on it. An unknown address never is. */
export function ipAllowed(ip: string | null, allowed: readonly string[]): boolean {
  if (allowed.length === 0) return true;
  if (!ip) return false;
  const address = canonicalIp(ip);
  const asInt = ipv4ToInt(address);
  for (const entry of allowed) {
    const [base, bits] = entry.split("/");
    if (bits === undefined) {
      if (canonicalIp(base) === address) return true;
      continue;
    }
    const baseInt = ipv4ToInt(base);
    if (asInt === null || baseInt === null) continue;
    const mask = Number(bits) === 0 ? 0 : (0xffffffff << (32 - Number(bits))) >>> 0;
    if (((asInt & mask) >>> 0) === ((baseInt & mask) >>> 0)) return true;
  }
  return false;
}

// ── Whether a stored token may be used now ──────────────────────────────────

export interface StoredToken {
  expiresAt: Date;
  revokedAt: Date | null;
  allowedIps: readonly string[];
}

export type TokenProblem = "revoked" | "expired" | "ip_not_allowed";

export function tokenProblem(token: StoredToken, ip: string | null, now: Date): TokenProblem | null {
  if (token.revokedAt) return "revoked";
  if (token.expiresAt.getTime() <= now.getTime()) return "expired";
  if (!ipAllowed(ip, token.allowedIps)) return "ip_not_allowed";
  return null;
}
