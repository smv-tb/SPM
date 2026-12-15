export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireAdmin, apiError, withErrorHandler } from "@/lib/api-errors";
import { stepUpGuard } from "@/lib/mfa/step-up";
import { actorFromSession, recordAudit, requestIp } from "@/lib/audit";
import { alertInBackground } from "@/lib/security-alerts";
import { generateToken } from "@/hermes/api-tokens";
import { apiTokenCreateSchema, auditableToken, sensitiveScopes, tokenSelect } from "@/lib/api-token-service";

const noStore = { "Cache-Control": "no-store" };

/** Every token, newest first. Never the secret or its hash. */
export const GET = withErrorHandler(async () => {
  const guard = await requireAdmin();
  if (!guard.success) return guard.response;
  const tokens = await prisma.apiToken.findMany({ select: tokenSelect, orderBy: { createdAt: "desc" }, take: 200 });
  return NextResponse.json({ data: tokens }, { headers: noStore });
});

/** Issues a token. The secret is in this response and nowhere else, ever. */
export const POST = withErrorHandler(async (req: NextRequest) => {
  const guard = await requireAdmin();
  if (!guard.success) return guard.response;
  // A new token is new access to everything its scopes allow.
  const refusal = await stepUpGuard(guard.session);
  if (refusal) return refusal;

  const validation = apiTokenCreateSchema.safeParse(await req.json().catch(() => null));
  if (!validation.success) return apiError("Invalid request data", 400, validation.error.flatten());
  const input = validation.data;

  const actor = actorFromSession(guard.session);
  const generated = generateToken();
  const now = new Date();
  const created = await prisma.$transaction(async (tx) => {
    const row = await tx.apiToken.create({
      data: {
        name: input.name,
        prefix: generated.prefix,
        tokenHash: generated.tokenHash,
        scopes: input.scopes,
        allowedIps: input.allowedIps,
        createdById: actor.type === "USER" ? actor.id : null,
        createdByLabel: actor.type === "USER" ? actor.label : null,
        expiresAt: new Date(now.getTime() + input.expiresInDays * 86_400_000),
      },
      select: tokenSelect,
    });
    await recordAudit(tx, {
      actor,
      action: "api_token.create",
      entityType: "ApiToken",
      entityId: row.id,
      after: auditableToken(row),
      ipAddress: requestIp(req),
    });
    return row;
  });

  const risky = sensitiveScopes(created.scopes);
  alertInBackground({
    event: "api_token.created",
    summary:
      `Hermes token "${created.name}" (${created.prefix}) was issued with: ${created.scopes.join(", ")}` +
      (risky.length ? ` — includes ${risky.join(", ")}` : "") +
      (created.allowedIps.length ? "" : "; usable from any address"),
    actor: actor.type === "USER" ? actor.label : null,
    target: created.prefix,
    ipAddress: requestIp(req),
  });

  return NextResponse.json({ token: generated.token, data: created }, { status: 201, headers: noStore });
});
