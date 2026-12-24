import type { Prisma } from "@prisma/client";
import { BASE_CURRENCY, toRate, type RateMicros } from "@/lib/currency";
import { ledgerDateKey } from "./dates";
import { amountIn } from "./foreign";
import type { ForeignBalance } from "./revaluation";

type Db = Pick<Prisma.TransactionClient, "bankAccount" | "journalLine" | "currencyRevaluation">;

/**
 * Every balance held in another currency at the end of a day, archived
 * accounts included: one emptied years ago can still hold a few pounds of
 * exchange difference. Zero in both currencies is left out.
 */
export async function loadForeignBalances(db: Db, asAt: Date): Promise<ForeignBalance[]> {
  const accounts = await db.bankAccount.findMany({
    where: { currency: { not: BASE_CURRENCY } },
    select: { name: true, currency: true, ledgerAccountId: true, ledgerAccount: { select: { code: true } } },
  });
  if (accounts.length === 0) return [];
  const sums = await db.journalLine.groupBy({
    by: ["accountId"],
    where: { accountId: { in: accounts.map((a) => a.ledgerAccountId) }, entry: { status: "POSTED", date: { lte: asAt } } },
    _sum: { debit: true, credit: true, currencyAmount: true },
  });
  const byAccount = new Map(sums.map((s) => [s.accountId, s._sum]));
  return accounts
    .map((a) => {
      const sum = byAccount.get(a.ledgerAccountId);
      const line = { debit: sum?.debit ?? 0, credit: sum?.credit ?? 0, currencyAmount: sum?.currencyAmount ?? 0 };
      return {
        accountId: a.ledgerAccountId,
        code: a.ledgerAccount.code,
        name: a.name,
        currency: a.currency,
        foreign: amountIn(line, a.currency),
        sterling: amountIn(line, BASE_CURRENCY),
      };
    })
    .filter((b) => b.foreign !== 0 || b.sterling !== 0)
    .sort((a, b) => a.code.localeCompare(b.code));
}

export interface RevaluationRun {
  id: string;
  date: string;
  currency: string;
  rate: RateMicros;
  source: string;
  entry: { id: string; number: number | null } | null;
  by: string | null;
}

/** The rates recorded for one day, or the latest of any day, newest first. */
export async function loadRuns(db: Db, date?: Date): Promise<RevaluationRun[]> {
  const rows = await db.currencyRevaluation.findMany({
    where: date ? { date } : {},
    orderBy: [{ date: "desc" }, { createdAt: "desc" }],
    take: date ? undefined : 50,
    include: { entry: { select: { id: true, number: true } }, createdBy: { select: { name: true } } },
  });
  return rows.map((r) => ({
    id: r.id,
    date: ledgerDateKey(r.date),
    currency: r.currency,
    rate: toRate(r.rate),
    source: r.source,
    entry: r.entry,
    by: r.createdBy?.name ?? null,
  }));
}
