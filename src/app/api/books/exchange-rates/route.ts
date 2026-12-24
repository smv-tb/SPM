export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { invalidRequest, requireBooks } from "@/lib/books-api";
import { toLedgerDate } from "@/lib/accounting/dates";
import { latestRate } from "@/lib/accounting/exchange-rates";
import { exchangeRateQuerySchema } from "@/schemas/books";

/** The last rate used for a currency on or before a day, for a form to offer. */
export const GET = withErrorHandler(async (req: NextRequest) => {
  const guard = await requireBooks(req, "books:view");
  if (!guard.ok) return guard.response;

  const validation = exchangeRateQuerySchema.safeParse(Object.fromEntries(req.nextUrl.searchParams));
  if (!validation.success) return invalidRequest(validation.error.flatten());

  const { currency, date } = validation.data;
  return NextResponse.json({ rate: await latestRate(prisma, currency, toLedgerDate(date)) });
});
