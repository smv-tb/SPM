export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { withErrorHandler } from "@/lib/api-errors";
import { hasPermission } from "@/lib/permissions";
import { loadCashFlow } from "@/lib/cash-flow";
import { projectFilterForRequest } from "@/lib/current-project";

/**
 * Cash flow: where the money actually went, and when it runs out (see
 * `loadCashFlow`). Pipeline funding is included at its stage probability and
 * can be toggled off with `?pipeline=false` to see the contracted-only picture.
 */
export const GET = withErrorHandler(async (req: NextRequest) => {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const where = await projectFilterForRequest(session.user.id, req);
  const includePipeline = req.nextUrl.searchParams.get("pipeline") !== "false";
  return NextResponse.json(await loadCashFlow(where, { includePipeline }));
});

/** Rebuilds the derived ledger from source entities. Safe to re-run. */
export const POST = withErrorHandler(async () => {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!hasPermission(session, "funding:sync")) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const { syncCashLedger } = await import("@/lib/cash-ledger-sync");
  const result = await syncCashLedger();
  return NextResponse.json(result);
});
