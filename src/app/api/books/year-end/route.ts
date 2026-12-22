export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { booksError, requireBooks } from "@/lib/books-api";
import { listFinancialYears } from "@/lib/accounting/year-end-query";

/** The financial years the books cover, newest first, with whether each is closed. */
export const GET = withErrorHandler(async (req: NextRequest) => {
  const guard = await requireBooks(req, "books:view");
  if (!guard.ok) return guard.response;
  try {
    const years = await listFinancialYears(prisma);
    return NextResponse.json({ years });
  } catch (error) {
    return booksError(error);
  }
});
