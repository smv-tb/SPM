export const dynamic = "force-dynamic";
export const runtime = "nodejs";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { requireBooks } from "@/lib/books-api";
import {
  STATEMENT_COLUMNS,
  connectedStatementFilename,
  connectedStatementRows,
  statementNote,
} from "@/lib/accounting/connected-statement";
import { loadConnectedStatement } from "@/lib/accounting/connected-statement-query";
import { columnDate, renderReportPdf } from "@/lib/accounting/report-pdf";

type RouteContext = { params: Promise<{ id: string }> };

/** The same statement as a PDF, to send to the other company. */
export const GET = withErrorHandler(async (req: NextRequest, { params }: RouteContext) => {
  const guard = await requireBooks(req, "company:view");
  if (!guard.ok) return guard.response;
  const { id } = await params;
  const { statement, us } = await loadConnectedStatement(prisma, id, req.nextUrl.searchParams);
  const pdf = await renderReportPdf({
    title: "Statement between companies",
    company: us,
    subtitle: `With ${statement.companyName} · ${columnDate(statement.from)} – ${columnDate(statement.to)}`,
    columns: STATEMENT_COLUMNS,
    rows: connectedStatementRows(statement),
    note: statementNote(statement),
  });
  return new NextResponse(Buffer.from(pdf), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="${connectedStatementFilename(statement, "pdf")}"`,
      "Cache-Control": "no-store",
    },
  });
});
