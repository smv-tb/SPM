export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { booksError, requireBooks } from "@/lib/books-api";
import { loadYearEnd } from "@/lib/accounting/year-end-query";

/** One year's checklist, worked out now, with its acknowledgements. `end` is the year's last day. */
export const GET = withErrorHandler(async (req: NextRequest, { params }: { params: Promise<{ end: string }> }) => {
  const guard = await requireBooks(req, "books:view");
  if (!guard.ok) return guard.response;
  try {
    const { end } = await params;
    const view = await loadYearEnd(prisma, end);
    return NextResponse.json(view);
  } catch (error) {
    return booksError(error);
  }
});
