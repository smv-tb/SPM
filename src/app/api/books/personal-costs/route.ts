export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { invalidRequest, requireBooks } from "@/lib/books-api";
import { BASE_CURRENCY } from "@/lib/currency";
import { toLedgerDate } from "@/lib/accounting/dates";
import { parseAmount, parseRate } from "@/lib/accounting/input";
import { postPersonalCost } from "@/lib/accounting/personal-costs";
import { personalCostSchema } from "@/schemas/books";

/** A company cost a director paid personally: posts the cost against the director's loan account. */
export const POST = withErrorHandler(async (req: NextRequest) => {
  const guard = await requireBooks(req, "books:post");
  if (!guard.ok) return guard.response;

  const validation = personalCostSchema.safeParse(await req.json());
  if (!validation.success) return invalidRequest(validation.error.flatten());
  const data = validation.data;

  const input = {
    date: toLedgerDate(data.date),
    accountId: data.accountId,
    amount: parseAmount(data.amount),
    foreign:
      data.currency === BASE_CURRENCY
        ? null
        : // Both present: the schema requires them for a foreign currency.
          { currency: data.currency, rate: parseRate(data.exchangeRate!), source: data.rateSource! },
    description: data.description,
    reference: data.reference?.trim() || null,
  };
  const journal = await prisma.$transaction((tx) => postPersonalCost(tx, input, guard.ctx.actor));
  return NextResponse.json({ id: journal.id, number: journal.number }, { status: 201 });
});
