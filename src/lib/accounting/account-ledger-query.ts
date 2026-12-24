import { Prisma } from "@prisma/client";
import { BASE_CURRENCY } from "@/lib/currency";
import { sumPence, toPence } from "@/lib/money";
import { buildAccountLedger, type AccountLedgerPage } from "./account-ledger";
import { AccountingError } from "./errors";
import { amountIn, serializeForeign, type SerializedForeign } from "./foreign";

type Reader = Pick<Prisma.TransactionClient, "bankAccount" | "journalLine">;

export interface AccountLedgerRow extends SerializedForeign {
  lineId: string;
  entryId: string;
  number: number | null;
  date: Date;
  memo: string | null;
  reference: string | null;
  description: string | null;
  debit: number;
  credit: number;
  /** The running balance in the account's own currency; null unless it is a foreign bank account. */
  currencyBalance: number | null;
}

/**
 * The same balances in the currency a foreign bank account is held in: the
 * figures its statement shows. Any other account can mix currencies, so only
 * its lines carry them.
 */
export interface CurrencyBalances {
  currency: string;
  openingBalance: number;
  closingBalance: number;
  pageOpeningBalance: number;
}

export interface AccountLedger extends AccountLedgerPage<AccountLedgerRow> {
  foreign: CurrencyBalances | null;
}

const ORDER: Prisma.JournalLineOrderByWithRelationInput[] = [
  { entry: { date: "asc" } },
  { entry: { number: "asc" } },
  { lineNumber: "asc" },
];

export interface LedgerWindow {
  accountId: string;
  /** Only the lines with this connected company. */
  connectedCompanyId?: string;
  from: Date | null;
  to: Date | null;
}

const lineWhere = ({ accountId, connectedCompanyId }: LedgerWindow): Prisma.JournalLineWhereInput => ({
  accountId,
  ...(connectedCompanyId ? { connectedCompanyId } : {}),
});

/**
 * One page of an account's posted lines with correct running balances, plus
 * the true opening and closing balance of the window. The totals are
 * aggregated in the database over the whole window; the balance carried into
 * a later page is summed from the (debit, credit) of the lines before it.
 */
export async function loadAccountLedger(
  db: Reader,
  args: LedgerWindow & { offset: number; limit: number }
): Promise<AccountLedger> {
  const { from, to, offset, limit } = args;
  const lineOf = lineWhere(args);
  const inWindow: Prisma.JournalLineWhereInput = {
    ...lineOf,
    entry: {
      status: "POSTED",
      ...(from || to ? { date: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
    },
  };

  const [bank, opening, window, before, lines] = await Promise.all([
    db.bankAccount.findUnique({ where: { ledgerAccountId: args.accountId }, select: { currency: true } }),
    from
      ? db.journalLine.aggregate({
          where: { ...lineOf, entry: { status: "POSTED", date: { lt: from } } },
          _sum: { debit: true, credit: true, currencyAmount: true },
        })
      : null,
    db.journalLine.aggregate({
      where: inWindow,
      _sum: { debit: true, credit: true, currencyAmount: true },
      _count: { _all: true },
    }),
    offset > 0
      ? db.journalLine.findMany({
          where: inWindow,
          select: { debit: true, credit: true, currencyAmount: true },
          orderBy: ORDER,
          take: offset,
        })
      : [],
    db.journalLine.findMany({
      where: inWindow,
      include: { entry: { select: { id: true, number: true, date: true, memo: true, reference: true } } },
      orderBy: ORDER,
      skip: offset,
      take: limit,
    }),
  ]);

  // Sums over other accounts would add different currencies together.
  const currency = bank && bank.currency !== BASE_CURRENCY ? bank.currency : null;
  const units = currency
    ? buildAccountLedger({
        openingBalance: toPence(opening?._sum.currencyAmount ?? 0),
        windowDebit: toPence(window._sum.currencyAmount ?? 0),
        windowCredit: 0,
        total: window._count._all,
        carriedIn: sumPence(before.map((l) => amountIn(l, currency))),
        offset,
        limit,
        lines: lines.map((l) => ({ debit: amountIn(l, currency), credit: 0 })),
      })
    : null;

  const ledger = buildAccountLedger({
    openingBalance: opening
      ? sumPence([toPence(opening._sum.debit ?? 0), -toPence(opening._sum.credit ?? 0)])
      : 0,
    windowDebit: toPence(window._sum.debit ?? 0),
    windowCredit: toPence(window._sum.credit ?? 0),
    total: window._count._all,
    carriedIn: sumPence(before.flatMap((l) => [toPence(l.debit), -toPence(l.credit)])),
    offset,
    limit,
    lines: lines.map((line, i) => ({
      lineId: line.id,
      entryId: line.entry.id,
      number: line.entry.number,
      date: line.entry.date,
      memo: line.entry.memo,
      reference: line.entry.reference,
      description: line.description,
      debit: toPence(line.debit),
      credit: toPence(line.credit),
      ...serializeForeign(line),
      currencyBalance: units?.rows[i].balance ?? null,
    })),
  });
  return {
    ...ledger,
    foreign:
      currency && units
        ? {
            currency,
            openingBalance: units.openingBalance,
            closingBalance: units.closingBalance,
            pageOpeningBalance: units.pageOpeningBalance,
          }
        : null,
  };
}

/** More lines than this in one download is a sign the window is wrong, not a report anyone reads. */
export const LEDGER_EXPORT_MAX_LINES = 100_000;

/**
 * Every posted line in the window, for a download. Counts first so an
 * oversized window is refused instead of loading it.
 */
export async function loadFullAccountLedger(
  db: Reader,
  args: LedgerWindow
): Promise<AccountLedger> {
  const { from, to } = args;
  const total = await db.journalLine.count({
    where: {
      ...lineWhere(args),
      entry: {
        status: "POSTED",
        ...(from || to ? { date: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
      },
    },
  });
  if (total > LEDGER_EXPORT_MAX_LINES) {
    throw new AccountingError(
      "EXPORT_TOO_LARGE",
      `This period has ${total} lines; choose a shorter one (at most ${LEDGER_EXPORT_MAX_LINES})`,
      400
    );
  }
  return loadAccountLedger(db, { ...args, offset: 0, limit: Math.max(total, 1) });
}
