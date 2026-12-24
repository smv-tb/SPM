export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { requireBooks } from "@/lib/books-api";
import { connectedScheduleCsv } from "@/lib/accounting/connected-schedule";
import { loadConnectedSchedule } from "@/lib/accounting/connected-schedule-query";
import { resolveYear } from "@/lib/accounting/year-end-query";

/** The year's entries with connected companies as one table, for the accountant. */
export const GET = withErrorHandler(async (req: NextRequest, { params }: { params: Promise<{ end: string }> }) => {
  const guard = await requireBooks(req, "books:view");
  if (!guard.ok) return guard.response;
  const { end } = await params;
  const { schedule } = await loadConnectedSchedule(prisma, await resolveYear(prisma, end));
  // The BOM makes Excel read the file as UTF-8.
  return new NextResponse("\uFEFF" + connectedScheduleCsv(schedule), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="Connected-companies-${schedule.year.end}.csv"`,
      "Cache-Control": "no-store",
    },
  });
});
