export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { withErrorHandler } from "@/lib/api-errors";
import { isVarianceDimension, loadVariance } from "@/lib/variance-query";
import { projectFilterForRequest } from "@/lib/current-project";

/** Budget vs actual, sliced by phase, milestone, cost category or task (see `loadVariance`). */
export const GET = withErrorHandler(async (req: NextRequest) => {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const where = await projectFilterForRequest(session.user.id, req);

  const requested = req.nextUrl.searchParams.get("by");
  return NextResponse.json(await loadVariance(where, isVarianceDimension(requested) ? requested : "phase"));
});
