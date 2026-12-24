export const dynamic = "force-dynamic";
export const runtime = "nodejs";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { requireBooks } from "@/lib/books-api";
import { SCHEDULE_NOTE, connectedScheduleRows } from "@/lib/accounting/connected-schedule";
import { loadConnectedSchedule } from "@/lib/accounting/connected-schedule-query";
import { STATEMENT_COLUMNS } from "@/lib/accounting/connected-statement";
import { columnDate, renderReportPdf } from "@/lib/accounting/report-pdf";
import { resolveYear } from "@/lib/accounting/year-end-query";

/** The year's schedule of connected companies as a PDF, for the accountant. */
export const GET = withErrorHandler(async (req: NextRequest, { params }: { params: Promise<{ end: string }> }) => {
  const guard = await requireBooks(req, "books:view");
  if (!guard.ok) return guard.response;
  const { end } = await params;
  const { schedule, us } = await loadConnectedSchedule(prisma, await resolveYear(prisma, end));
  const pdf = await renderReportPdf({
    title: "Connected companies",
    company: us,
    subtitle: `Year from ${columnDate(schedule.year.start)} to ${columnDate(schedule.year.end)}`,
    columns: STATEMENT_COLUMNS,
    rows: connectedScheduleRows(schedule),
    note: schedule.companies.length ? SCHEDULE_NOTE : "There were no connected companies in the year.",
  });
  return new NextResponse(Buffer.from(pdf), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="Connected-companies-${schedule.year.end}.pdf"`,
      "Cache-Control": "no-store",
    },
  });
});
