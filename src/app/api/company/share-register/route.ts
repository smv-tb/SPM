export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { booksError, requireBooks } from "@/lib/books-api";
import { calendarDateKey, toLedgerDate, ledgerDateKey } from "@/lib/accounting/dates";
import { loadShareRegister } from "@/lib/companies-house/share-register-query";

/** The register of members and the statement of capital at `?asAt=YYYY-MM-DD` (default: today). */
export const GET = withErrorHandler(async (req: NextRequest) => {
  const guard = await requireBooks(req, "company:view");
  if (!guard.ok) return guard.response;

  try {
    const raw = req.nextUrl.searchParams.get("asAt");
    const asAt = raw ? ledgerDateKey(toLedgerDate(raw)) : calendarDateKey();
    return NextResponse.json(await loadShareRegister(prisma, asAt));
  } catch (error) {
    return booksError(error);
  }
});
