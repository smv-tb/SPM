import type { Prisma, PrismaClient } from "@prisma/client";
import { toPence } from "@/lib/money";
import { SYSTEM_ACCOUNT_CODES } from "./chart";
import { ledgerDateKey, toLedgerDate } from "./dates";
import { vatThresholdStatus, vatThresholdWindow, type VatThreshold } from "./vat-threshold";

/** Taxable turnover for the 12 months ending `today`, from posted journals. */
export async function loadVatThreshold(
  db: PrismaClient | Prisma.TransactionClient,
  today: string
): Promise<VatThreshold> {
  const { from, to } = vatThresholdWindow(today);
  const [sum, first] = await Promise.all([
    db.journalLine.aggregate({
      where: {
        account: { type: "INCOME", code: { not: SYSTEM_ACCOUNT_CODES.GRANT_INCOME } },
        entry: {
          status: "POSTED",
          sourceType: { not: "OPENING_BALANCE" },
          date: { gte: toLedgerDate(from), lte: toLedgerDate(to) },
        },
      },
      _sum: { debit: true, credit: true },
    }),
    db.journalEntry.findFirst({ where: { status: "POSTED" }, orderBy: { date: "asc" }, select: { date: true } }),
  ]);
  const turnoverPence = toPence(sum._sum.credit ?? 0) - toPence(sum._sum.debit ?? 0);
  const start = first ? ledgerDateKey(first.date) : today;
  return { status: vatThresholdStatus(turnoverPence), turnoverPence, from, to, booksStart: start > from ? start : null };
}
