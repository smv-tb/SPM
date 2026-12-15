import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { MAX_ALLOWED_IPS, MAX_TOKEN_DAYS, normaliseAllowedIp } from "@/hermes/api-tokens";
import { HERMES_SCOPES, SCOPE_INFO } from "@/hermes/scopes";

export const apiTokenCreateSchema = z.object({
  name: z.string().trim().min(2, "Give the token a name").max(60),
  scopes: z.array(z.enum(HERMES_SCOPES)).min(1, "Choose at least one scope").transform((s) => [...new Set(s)]),
  allowedIps: z
    .array(z.string())
    .max(MAX_ALLOWED_IPS)
    .default([])
    .transform((list, ctx) => {
      const out: string[] = [];
      for (const raw of list.map((v) => v.trim()).filter(Boolean)) {
        const ip = normaliseAllowedIp(raw);
        if (!ip) ctx.addIssue({ code: "custom", message: `"${raw}" is not an address or an IPv4 range of /8 or smaller` });
        else out.push(ip);
      }
      return [...new Set(out)];
    }),
  expiresInDays: z.number().int().min(1).max(MAX_TOKEN_DAYS),
});
export type ApiTokenCreateInput = z.infer<typeof apiTokenCreateSchema>;

/** What an audit row and an alert may say about a token: never the secret or its hash. */
export const auditableToken = (t: {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  allowedIps: string[];
  expiresAt: Date;
  revokedAt?: Date | null;
}) => ({
  id: t.id,
  name: t.name,
  prefix: t.prefix,
  scopes: t.scopes,
  allowedIps: t.allowedIps,
  expiresAt: t.expiresAt,
  revokedAt: t.revokedAt ?? null,
});

export const sensitiveScopes = (scopes: readonly string[]) =>
  scopes.filter((s) => (SCOPE_INFO as Record<string, { sensitive: boolean }>)[s]?.sensitive);

export const tokenSelect = {
  id: true,
  name: true,
  prefix: true,
  scopes: true,
  allowedIps: true,
  createdByLabel: true,
  createdAt: true,
  expiresAt: true,
  lastUsedAt: true,
  lastUsedIp: true,
  revokedAt: true,
} satisfies Prisma.ApiTokenSelect;
