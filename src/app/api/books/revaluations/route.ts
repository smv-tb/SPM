export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { invalidRequest, requireBooks } from "@/lib/books-api";
import { BUSINESS_TIME_ZONE } from "@/lib/constants";
import { calendarDateKey, toLedgerDate } from "@/lib/accounting/dates";
import { parseRate } from "@/lib/accounting/input";
import { postRevaluation } from "@/lib/accounting/revaluations";
import { revaluationSchema } from "@/schemas/books";

/** Restates foreign balances at a day's closing rates, reversed the next day. */
export const POST = withErrorHandler(async (req: NextRequest) => {
  const guard = await requireBooks(req, "books:post");
  if (!guard.ok) return guard.response;
  const validation = revaluationSchema.safeParse(await req.json());
  if (!validation.success) return invalidRequest(validation.error.flatten());

  const input = {
    date: toLedgerDate(validation.data.date),
    rates: validation.data.rates.map((r) => ({ currency: r.currency, rate: parseRate(r.exchangeRate), source: r.rateSource })),
  };
  const today = calendarDateKey(new Date(), BUSINESS_TIME_ZONE);
  const { journal, reversal } = await prisma.$transaction((tx) => postRevaluation(tx, input, guard.ctx.actor, today));
  return NextResponse.json({ journal, reversal }, { status: journal ? 201 : 200 });
});
