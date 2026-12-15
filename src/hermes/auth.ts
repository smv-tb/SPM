import { createHash, timingSafeEqual } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { logWarn } from "@/lib/log";
import { clientIp } from "@/lib/client-ip";
import type { HermesPrincipal } from "@/lib/hermes-principal";
import { hashToken, looksLikeToken, tokenProblem } from "./api-tokens";
import { LEGACY_SCOPES, isScope } from "./scopes";

/** A different answer for "no such token" and "revoked" would tell a guesser which prefixes exist. */
export const UNAUTHORIZED_MESSAGE = "Unauthorized: invalid, expired or revoked token";

/** `lastUsedAt` is a hint for administrators, not a log: writing it on every call would be a write per tool call. */
export const TOUCH_EVERY_MS = 60_000;

/** The pre-S4 shared secret (HERMES_API_TOKEN). Constant-time compare. */
export function matchesLegacyToken(token: string | undefined | null): boolean {
  const expected = process.env.HERMES_API_TOKEN;
  if (!expected || !token) return false;
  // Hashing first gives equal-length inputs, which timingSafeEqual requires,
  // without leaking the real token's length.
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(token), digest(expected));
}

export type HermesAuthResult = { ok: true; principal: HermesPrincipal } | { ok: false; error: string };

let warnedLegacy = 0;

/**
 * Who is calling: a stored token (checked for expiry, revocation and address)
 * or, for one more release, the legacy shared token with its reduced scopes.
 */
export async function withHermesAuth(req: Request, now = new Date()): Promise<HermesAuthResult> {
  const token = extractBearerToken(req);
  const refuse = (): HermesAuthResult => ({ ok: false, error: UNAUTHORIZED_MESSAGE });
  if (!token) return refuse();

  if (looksLikeToken(token)) {
    const row = await prisma.apiToken.findUnique({ where: { tokenHash: hashToken(token) } });
    if (!row) return refuse();
    const ip = clientIp(req.headers);
    const problem = tokenProblem(row, ip, now);
    if (problem) {
      logWarn("hermes", `token ${row.prefix} refused: ${problem}`, { prefix: row.prefix, ip });
      return refuse();
    }
    if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() > TOUCH_EVERY_MS || row.lastUsedIp !== ip) {
      // Best effort: a failed bookkeeping write must not turn away a good token.
      await prisma.apiToken
        .update({ where: { id: row.id }, data: { lastUsedAt: now, lastUsedIp: ip } })
        .catch((e) => logWarn("hermes", `could not record use of token ${row.prefix}`, { error: String(e) }));
    }
    return {
      ok: true,
      principal: { tokenId: row.id, name: row.name, scopes: new Set(row.scopes.filter(isScope)) },
    };
  }

  if (matchesLegacyToken(token)) {
    // Once an hour is enough to be seen without filling the log.
    if (now.getTime() - warnedLegacy > 3_600_000) {
      warnedLegacy = now.getTime();
      logWarn("hermes", "HERMES_API_TOKEN is deprecated: create a scoped token under Settings → API tokens, then unset it");
    }
    return { ok: true, principal: { tokenId: null, name: "legacy-token", scopes: new Set(LEGACY_SCOPES) } };
  }
  return refuse();
}

/** Parses a bearer token out of a request's Authorization header, if present. */
export function extractBearerToken(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? match[1].trim() : null;
}
