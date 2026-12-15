export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireAdmin, apiError, withErrorHandler } from "@/lib/api-errors";
import { actorFromSession, recordAudit, requestIp } from "@/lib/audit";
import { alertInBackground } from "@/lib/security-alerts";
import { auditableToken, tokenSelect } from "@/lib/api-token-service";

type RouteContext = { params: Promise<{ id: string }> };

/**
 * Switches a token off. It takes effect on the token's next request: every call
 * is checked against the table. No step-up: this only ever removes access, and
 * it is what you want to be able to do in a hurry.
 */
export const DELETE = withErrorHandler(async (req: NextRequest, { params }: RouteContext) => {
  const guard = await requireAdmin();
  if (!guard.success) return guard.response;
  const { id } = await params;
  const actor = actorFromSession(guard.session);

  const revoked = await prisma.$transaction(async (tx) => {
    const { count } = await tx.apiToken.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: new Date() } });
    if (count === 0) return null;
    const row = await tx.apiToken.findUniqueOrThrow({ where: { id }, select: tokenSelect });
    await recordAudit(tx, {
      actor,
      action: "api_token.revoke",
      entityType: "ApiToken",
      entityId: id,
      before: { ...auditableToken(row), revokedAt: null },
      after: auditableToken(row),
      ipAddress: requestIp(req),
    });
    return row;
  });
  if (!revoked) return apiError("Token not found, or already revoked", 404);

  alertInBackground({
    event: "api_token.revoked",
    summary: `Hermes token "${revoked.name}" (${revoked.prefix}) was revoked`,
    actor: actor.type === "USER" ? actor.label : null,
    target: revoked.prefix,
    ipAddress: requestIp(req),
  });
  return NextResponse.json({ data: revoked }, { headers: { "Cache-Control": "no-store" } });
});
