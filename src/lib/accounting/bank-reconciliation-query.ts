import { Prisma } from "@prisma/client";
import { sumPence, toPence, type Pence } from "@/lib/money";
import { SYSTEM_ACCOUNT_CODES } from "./chart";
import { BASE_CURRENCY, stripCurrency } from "@/lib/currency";
import { ledgerDateKey } from "./dates";
import { AccountingError } from "./errors";
import { amountIn } from "./foreign";
import { buildBankReconciliation, type BankReconciliationReport } from "./bank-reconciliation-report";

type Reader = Pick<Prisma.TransactionClient, "bankAccount" | "statementLine" | "journalLine">;

/**
 * One bank account's (or card's) reconciliation as at a date. `enteredBalance`
 * is the balance printed on a statement whose file carries none, with the
 * ledger's sign (negative while a card is owed on); it is used only when the
 * imported lines have no balance, and nothing is stored. Every amount is in the
 * account's own currency.
 */
export async function loadBankReconciliation(
  db: Reader,
  bankAccountId: string,
  asAt: Date,
  enteredBalance: Pence | null = null
): Promise<BankReconciliationReport> {
  const account = await db.bankAccount.findUnique({
    where: { id: bankAccountId },
    select: { id: true, ledgerAccountId: true, currency: true },
  });
  if (!account) throw new AccountingError("NOT_FOUND", "Bank account not found", 404);

  const { currency } = account;
  const upTo = { lte: asAt };
  const after = { gt: asAt };
  const oldestFirst = [{ date: "asc" as const }, { sequence: "asc" as const }];
  // Matches with a line on either side after the date: not complete on it.
  const completedLater = {
    OR: [
      { statementLines: { some: { date: after } } },
      { journalLines: { some: { journalLine: { entry: { date: after } } } } },
    ],
  };
  const matchDates = {
    select: {
      statementLines: { select: { date: true }, orderBy: { date: "desc" as const }, take: 1 },
      journalLines: { select: { journalLine: { select: { entry: { select: { date: true } } } } } },
    },
  };

  const [ledger, movement, first, last, balanced, later, books, statement] = await Promise.all([
    db.journalLine.aggregate({
      where: { accountId: account.ledgerAccountId, entry: { status: "POSTED", date: upTo } },
      _sum: { debit: true, credit: true, currencyAmount: true },
    }),
    db.statementLine.aggregate({ where: { bankAccountId, date: upTo }, _sum: { amount: true } }),
    db.statementLine.findFirst({ where: { bankAccountId, date: upTo }, orderBy: oldestFirst, select: { date: true } }),
    db.statementLine.findFirst({
      where: { bankAccountId, date: upTo },
      orderBy: [{ date: "desc" }, { sequence: "desc" }],
      select: { date: true },
    }),
    db.statementLine.findFirst({
      where: { bankAccountId, date: upTo, balance: { not: null } },
      orderBy: [{ date: "desc" }, { sequence: "desc" }],
      select: { date: true, sequence: true, balance: true },
    }),
    db.statementLine.findFirst({ where: { bankAccountId, date: after }, select: { id: true } }),
    db.journalLine.findMany({
      where: {
        accountId: account.ledgerAccountId,
        entry: { status: "POSTED", date: upTo },
        // A revaluation moves sterling only: nothing for the bank to show.
        ...(currency === BASE_CURRENCY ? {} : { currencyAmount: { not: 0 } }),
        OR: [{ reconciled: null }, { reconciled: { is: { reconciliation: completedLater } } }],
      },
      select: {
        id: true,
        debit: true,
        credit: true,
        currencyAmount: true,
        reconciled: { select: { reconciliation: matchDates } },
        entry: {
          select: {
            id: true,
            number: true,
            date: true,
            memo: true,
            sourceType: true,
            reversesId: true,
            reversedBy: { select: { id: true } },
            lines: { where: { account: { code: SYSTEM_ACCOUNT_CODES.OPENING_BALANCE_ADJUSTMENTS } }, select: { id: true } },
          },
        },
      },
      orderBy: [{ entry: { date: "asc" } }, { entry: { number: "asc" } }, { lineNumber: "asc" }],
    }),
    db.statementLine.findMany({
      where: { bankAccountId, date: upTo, OR: [{ reconciliationId: null }, { reconciliation: { is: completedLater } }] },
      select: { id: true, date: true, amount: true, description: true, reconciliation: matchDates },
      orderBy: oldestFirst,
    }),
  ]);

  // Lines after the last printed balance still move it.
  const trailing = balanced
    ? await db.statementLine.findMany({
        where: {
          bankAccountId,
          OR: [
            { date: { gt: balanced.date, lte: asAt } },
            { date: balanced.date, sequence: { gt: balanced.sequence } },
          ],
        },
        select: { amount: true },
      })
    : [];
  const printed = balanced ? toPence(balanced.balance!) + sumPence(trailing.map((l) => toPence(l.amount))) : null;

  type Match = Prisma.BankReconciliationGetPayload<typeof matchDates>;
  const clearsOn = (match: Match | null | undefined): string | null => {
    if (!match) return null;
    const dates = [
      ...match.statementLines.map((l) => ledgerDateKey(l.date)),
      ...match.journalLines.map((l) => ledgerDateKey(l.journalLine.entry.date)),
    ].sort();
    return dates[dates.length - 1] ?? null;
  };

  const totals = { debit: ledger._sum.debit ?? 0, credit: ledger._sum.credit ?? 0, currencyAmount: ledger._sum.currencyAmount };
  return buildBankReconciliation({
    asAt: ledgerDateKey(asAt),
    currency,
    booksBalance: amountIn(totals, currency),
    booksSterling: amountIn(totals, BASE_CURRENCY),
    statementBalance: printed ?? enteredBalance,
    balanceSource: printed !== null ? "STATEMENT" : enteredBalance !== null ? "ENTERED" : null,
    statementMovement: toPence(movement._sum.amount ?? 0),
    firstLineDate: first ? ledgerDateKey(first.date) : null,
    lastLineDate: last ? ledgerDateKey(last.date) : null,
    hasLaterLines: later !== null,
    books: books.map((l) => ({
      id: l.id,
      entryId: l.entry.id,
      number: l.entry.number,
      date: ledgerDateKey(l.entry.date),
      amount: amountIn(l, currency),
      label: l.entry.memo,
      pairedEntryId: l.entry.reversesId ?? l.entry.reversedBy?.id ?? null,
      opening: l.entry.sourceType === "OPENING_BALANCE" || l.entry.lines.length > 0,
      clearsOn: clearsOn(l.reconciled?.reconciliation),
    })),
    statement: statement.map((l) => ({
      id: l.id,
      date: ledgerDateKey(l.date),
      amount: toPence(l.amount),
      label: l.description,
      clearsOn: clearsOn(l.reconciliation),
    })),
  });
}

/**
 * The statement balance asked for in a URL, as people read it ("owed" on a
 * card), turned to the ledger's sign. Blank is none; anything else must be money.
 */
export function enteredBalance(
  value: string | null | undefined,
  owed: boolean,
  currency: string = BASE_CURRENCY
): Pence | null {
  const text = stripCurrency(value ?? "", currency).replace(/,/g, "");
  if (text === "") return null;
  if (!/^-?\d{1,12}(\.\d{1,2})?$/.test(text)) {
    throw new AccountingError("INVALID_AMOUNT", "The statement balance must be an amount of money", 400);
  }
  const pence = toPence(text);
  return owed && pence !== 0 ? -pence : pence;
}
