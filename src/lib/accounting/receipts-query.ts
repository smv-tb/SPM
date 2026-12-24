import type { Prisma, PrismaClient } from "@prisma/client";
import { toPence } from "@/lib/money";
import { SYSTEM_ACCOUNT_CODES } from "./chart";
import { ledgerDateKey } from "./dates";
import { NO_RECEIPT_SOURCES, lineNeedsReceipt } from "./receipts";

/**
 * The missing-receipts list: posted spending with no proof attached. The
 * Prisma filters below are `journalMissingReceipt` and `lineNeedsReceipt`
 * (receipts.ts) written as a query, so the list, the overview count and a
 * single journal's page agree.
 */

type Db = PrismaClient | Prisma.TransactionClient;

/** A debit to an expense, or to an asset that is not trade debtors, a bank or owed by a connected company (`isBillAccount`). */
export const receiptLineWhere: Prisma.JournalLineWhereInput = {
  debit: { gt: 0 },
  account: {
    connectedRole: null,
    OR: [
      { type: "EXPENSE" },
      { type: "ASSET", code: { not: SYSTEM_ACCOUNT_CODES.TRADE_DEBTORS }, NOT: { code: { startsWith: "12" } } },
    ],
  },
};

export function missingReceiptWhere(range: { from?: Date | null; to?: Date | null } = {}): Prisma.JournalEntryWhereInput {
  return {
    status: "POSTED",
    sourceType: { notIn: [...NO_RECEIPT_SOURCES] },
    reversedBy: { is: null },
    receiptWaiver: { is: null },
    attachments: { none: {} },
    // A document's journal is covered by the document: a bill by its own
    // attachments; invoices, credit notes and payments are not spending.
    invoice: { is: null },
    creditNote: { is: null },
    customerPayment: { is: null },
    supplierPayment: { is: null },
    // A share allotment is not spending: the register is its record.
    shareEvent: { is: null },
    OR: [{ bill: { is: null } }, { bill: { attachments: { none: {} } } }],
    lines: { some: receiptLineWhere },
    ...(range.from || range.to
      ? { date: { ...(range.from ? { gte: range.from } : {}), ...(range.to ? { lte: range.to } : {}) } }
      : {}),
  };
}

export interface MissingReceiptRow {
  entryId: string;
  number: number | null;
  date: string;
  memo: string;
  reference: string | null;
  /** The cost accounts spent on, e.g. "6400 Software and subscriptions". */
  accounts: string[];
  /** Where the money came from: the credited accounts (a bank, a card, the director's loan…). */
  paidFrom: string[];
  /** Pence: the debits that need proof, not the whole journal. */
  amount: number;
  /** Set for a bill's journal — the receipt goes on the bill. */
  bill: { id: string; label: string } | null;
}

export async function loadMissingReceipts(
  db: Db,
  range: { from?: Date | null; to?: Date | null } = {}
): Promise<MissingReceiptRow[]> {
  const entries = await db.journalEntry.findMany({
    where: missingReceiptWhere(range),
    orderBy: [{ date: "desc" }, { number: "desc" }],
    select: {
      id: true,
      number: true,
      date: true,
      memo: true,
      reference: true,
      bill: { select: { id: true, supplierName: true, supplierReference: true } },
      lines: {
        orderBy: { lineNumber: "asc" },
        select: { debit: true, credit: true, account: { select: { code: true, name: true, type: true, connectedRole: true } } },
      },
    },
  });

  const needs = (line: (typeof entries)[number]["lines"][number]) =>
    lineNeedsReceipt({ debit: toPence(line.debit), account: line.account });
  const label = (a: { code: string; name: string }) => `${a.code} ${a.name}`;
  const unique = (values: string[]) => [...new Set(values)];

  return entries.map((entry) => {
    const spent = entry.lines.filter(needs);
    return {
      entryId: entry.id,
      number: entry.number,
      date: ledgerDateKey(entry.date),
      memo: entry.memo,
      reference: entry.reference,
      accounts: unique(spent.map((l) => label(l.account))),
      paidFrom: unique(entry.lines.filter((l) => toPence(l.credit) > 0).map((l) => label(l.account))),
      amount: spent.reduce((sum, l) => sum + toPence(l.debit), 0),
      bill: entry.bill
        ? { id: entry.bill.id, label: [entry.bill.supplierName, entry.bill.supplierReference].filter(Boolean).join(" · ") }
        : null,
    };
  });
}

/** For the Books overview: how many journals lack proof, and how much spending that is (pence). */
export async function missingReceiptSummary(db: Db): Promise<{ count: number; amount: number }> {
  const where = missingReceiptWhere();
  const [count, sum] = await Promise.all([
    db.journalEntry.count({ where }),
    db.journalLine.aggregate({ where: { ...receiptLineWhere, entry: where }, _sum: { debit: true } }),
  ]);
  return { count, amount: toPence(sum._sum.debit ?? 0) };
}
