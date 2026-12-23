export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { requireBooks } from "@/lib/books-api";
import { connectedStatementCsv, connectedStatementFilename } from "@/lib/accounting/connected-statement";
import { loadConnectedStatement } from "@/lib/accounting/connected-statement-query";

type RouteContext = { params: Promise<{ id: string }> };

/** A connected company's statement for the period, as CSV with exact decimals. */
export const GET = withErrorHandler(async (req: NextRequest, { params }: RouteContext) => {
  const guard = await requireBooks(req, "company:view");
  if (!guard.ok) return guard.response;
  const { id } = await params;
  const { statement, us } = await loadConnectedStatement(prisma, id, req.nextUrl.searchParams);
  // The BOM makes Excel read the file as UTF-8.
  return new NextResponse("\uFEFF" + connectedStatementCsv(statement, us.legalName), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${connectedStatementFilename(statement, "csv")}"`,
      "Cache-Control": "no-store",
    },
  });
});
