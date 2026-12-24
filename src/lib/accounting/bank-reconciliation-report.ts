import { BASE_CURRENCY, formatMoney } from "@/lib/currency";
import { formatPence, fromPence, sumPence, type Pence } from "@/lib/money";
import type { ReportRow } from "./balance-sheet";

/**
 * The bank reconciliation statement as at a date: what the bank said, plus
 * what is in the books but not yet on the statement, less what is on the
 * statement but not yet in the books, against what the books say.
 *
 * "As at" is taken literally. A match counts only once every line on both
 * sides is dated on or before the day: a payment booked on 30 October that the
 * bank showed on 2 November is outstanding at 31 October, however it was
 * matched since.
 *
 * Prisma-free and pure, so the screen prints from the same rows as the PDF.
 * Amounts are signed as the ledger has them (money in positive); a card's
 * balance is turned round, to what is owed, only when printed.
 */

export interface RecBookLine {
  id: string;
  entryId: string;
  number: number | null;
  date: string;
  amount: Pence;
  label: string;
  /** The journal this one reverses, or that reverses it. */
  pairedEntryId: string | null;
  /** Posted as an opening balance (by source, or against 3900). */
  opening: boolean;
  /** The day its match is complete on both sides; null when unmatched. */
  clearsOn: string | null;
}

export interface RecStatementLine {
  id: string;
  date: string;
  amount: Pence;
  label: string;
  clearsOn: string | null;
}

export interface RecInput {
  asAt: string;
  /** What the account is kept in, and so what every amount here is in but one. Omitted means sterling. */
  currency?: string;
  /** What the books hold it at in sterling. Omitted on a sterling account, where it is `booksBalance`. */
  booksSterling?: Pence;
  booksBalance: Pence;
  /** Null when the statement files carry no balance and none was given. */
  statementBalance: Pence | null;
  balanceSource: "STATEMENT" | "ENTERED" | null;
  /** Every statement line up to the date, added up. */
  statementMovement: Pence;
  firstLineDate: string | null;
  /** The last statement line on or before the date. */
  lastLineDate: string | null;
  /** Whether the statement has been imported past the date. */
  hasLaterLines: boolean;
  /** Lines up to the date that are unmatched, or whose match completes after it. */
  books: RecBookLine[];
  statement: RecStatementLine[];
}

export interface BankReconciliationReport {
  asAt: string;
  currency: string;
  booksSterling: Pence;
  booksBalance: Pence;
  statementBalance: Pence | null;
  balanceSource: "STATEMENT" | "ENTERED" | null;
  lastLineDate: string | null;
  /** No line after the date has been imported, so some up to it may be missing. */
  mayBeIncomplete: boolean;
  /** In the books, not on the statement by the date. */
  notOnStatement: RecBookLine[];
  /** On the statement, not in the books by the date. */
  notInBooks: RecStatementLine[];
  totalNotOnStatement: Pence;
  totalNotInBooks: Pence;
  /** Opening balance entries: they stand for the balance, not for a line on it. */
  openingBalance: Pence;
  /** Unmatched statement lines an opening balance already includes. */
  coveredByOpening: number;
  /** What the books should say; null without a statement balance. */
  expectedBooksBalance: Pence | null;
  /** Books less what they should say. */
  difference: Pence | null;
  /**
   * AGREES: nothing unexplained and every statement line is in the books.
   * Entries the bank has not shown yet are a matter of timing and do not count.
   */
  status: "AGREES" | "ITEMS_TO_POST" | "DIFFERENCE" | "NO_BALANCE";
}

export function buildBankReconciliation(input: RecInput): BankReconciliationReport {
  // A journal and its reversal, both unmatched by the date: the bank saw neither.
  // Only while the two still cancel out: one part-matched is shown in full.
  const entryTotals = new Map<string, Pence>();
  for (const l of input.books) entryTotals.set(l.entryId, (entryTotals.get(l.entryId) ?? 0) + l.amount);
  const books = input.books.filter(
    (l) => !(l.pairedEntryId && entryTotals.get(l.pairedEntryId) === -entryTotals.get(l.entryId)!)
  );

  const openingOnStatement =
    input.statementBalance === null ? null : input.statementBalance - input.statementMovement;
  // An opening balance typed as an ordinary journal is recognised by being, to
  // the penny, what the bank held before the first line imported.
  const isOpening = (l: RecBookLine) =>
    l.clearsOn === null &&
    (l.opening ||
      (openingOnStatement !== null &&
        openingOnStatement !== 0 &&
        l.amount === openingOnStatement &&
        input.firstLineDate !== null &&
        l.date <= input.firstLineDate));

  let opening = books.filter((l) => l.opening && isOpening(l));
  // At most one entry can be recognised by amount, and only when none is marked.
  if (opening.length === 0) opening = books.filter(isOpening).slice(0, 1);
  const openingIds = new Set(opening.map((l) => l.id));
  const openingBalance = sumPence(opening.map((l) => l.amount));

  // Statement lines from before an opening balance are already inside it,
  // unless it is the balance from before the first line.
  const openingDate = opening.length > 0 ? opening.map((l) => l.date).sort()[0] : null;
  const covers = (l: RecStatementLine) =>
    openingDate !== null && openingBalance !== openingOnStatement && l.clearsOn === null && l.date <= openingDate;

  const notOnStatement = books.filter((l) => !openingIds.has(l.id));
  const notInBooks = input.statement.filter((l) => !covers(l));
  const totalNotOnStatement = sumPence(notOnStatement.map((l) => l.amount));
  const totalNotInBooks = sumPence(notInBooks.map((l) => l.amount));
  const expected =
    input.statementBalance === null ? null : input.statementBalance + totalNotOnStatement - totalNotInBooks;
  const difference = expected === null ? null : input.booksBalance - expected;

  return {
    asAt: input.asAt,
    currency: input.currency ?? BASE_CURRENCY,
    booksSterling: input.booksSterling ?? input.booksBalance,
    booksBalance: input.booksBalance,
    statementBalance: input.statementBalance,
    balanceSource: input.balanceSource,
    lastLineDate: input.lastLineDate,
    mayBeIncomplete: !input.hasLaterLines && (input.lastLineDate === null || input.lastLineDate < input.asAt),
    notOnStatement,
    notInBooks,
    totalNotOnStatement,
    totalNotInBooks,
    openingBalance,
    coveredByOpening: input.statement.length - notInBooks.length,
    expectedBooksBalance: expected,
    difference,
    status:
      difference === null
        ? "NO_BALANCE"
        : difference !== 0
          ? "DIFFERENCE"
          : notInBooks.length > 0
            ? "ITEMS_TO_POST"
            : "AGREES",
  };
}

const uk = (key: string) => key.split("-").reverse().join("/");

/** Turned round for a card, where the balance people read is what is owed. */
const turn = (amount: Pence, owed: boolean): Pence => (owed && amount !== 0 ? -amount : amount);

/** The report as printable rows. `owed` is a credit card. */
export function bankReconciliationRows(report: BankReconciliationReport, owed = false): ReportRow[] {
  const show = (amount: Pence | null) => (amount === null ? null : turn(amount, owed));
  const rows: ReportRow[] = [];
  const add = (kind: ReportRow["kind"], label: string, amount: Pence | null) =>
    rows.push({ kind, label, code: null, amounts: [show(amount)] });

  if (report.statementBalance !== null) {
    const by = report.balanceSource === "ENTERED" ? " (entered)" : "";
    add("line", `${owed ? "Owed per statement" : "Balance per statement"}${by}`, report.statementBalance);
  }
  add("section", "Add: in the books, not yet on the statement", null);
  for (const l of report.notOnStatement) {
    const later = l.clearsOn ? ` (on the statement by ${uk(l.clearsOn)})` : "";
    add("detail", `${uk(l.date)}  ${l.number === null ? "" : `#${l.number} `}${l.label}${later}`, l.amount);
  }
  add("sectionTotal", "Total not on the statement", report.totalNotOnStatement);
  add("section", "Less: on the statement, not yet in the books", null);
  for (const l of report.notInBooks) {
    const later = l.clearsOn ? ` (in the books by ${uk(l.clearsOn)})` : "";
    add("detail", `${uk(l.date)}  ${l.label}${later}`, l.amount);
  }
  add("sectionTotal", "Total not in the books", report.totalNotInBooks);
  if (report.expectedBooksBalance !== null) {
    add("groupTotal", "The books should say", report.expectedBooksBalance);
  }
  add("line", owed ? "Owed per the books" : "Balance per the books", report.booksBalance);
  if (report.difference !== null) add("grandTotal", "Difference", report.difference);
  return rows;
}

/** "Amount", or "Amount (NGN)" when it is not pounds. */
export const bankReconciliationColumn = (report: BankReconciliationReport, owed = false): string =>
  `${owed ? "Owed" : "Amount"}${report.currency === BASE_CURRENCY ? "" : ` (${report.currency})`}`;

/** What a foreign account stands at in the accounts, which are in sterling. Null on a sterling one. */
export const bankReconciliationSterling = (report: BankReconciliationReport): string | null =>
  report.currency === BASE_CURRENCY ? null : `In the accounts this balance is held at ${formatPence(report.booksSterling)}.`;

/**
 * One sentence on whether the account reconciles, for the screen and the PDF
 * (whose fonts lack some currency signs, so it passes its own `money`).
 */
export function bankReconciliationNote(
  report: BankReconciliationReport,
  money: (amount: Pence) => string = (amount) => formatMoney(amount, report.currency)
): string {
  switch (report.status) {
    case "AGREES":
      return "The statement and the books agree.";
    case "ITEMS_TO_POST":
      return "The balances agree once the statement lines listed are matched or posted.";
    case "DIFFERENCE":
      return `${money(Math.abs(report.difference!))} is unexplained. Check the opening balance, and that no statement is missing.`;
    case "NO_BALANCE":
      return "There is no statement balance for this date, so the books cannot be checked against one.";
  }
}

/** What to know before relying on it, or null. */
export function bankReconciliationWarning(report: BankReconciliationReport): string | null {
  const warnings: string[] = [];
  if (report.mayBeIncomplete) {
    warnings.push(
      report.lastLineDate === null
        ? `No statement has been imported up to ${uk(report.asAt)}.`
        : `The last statement line imported is dated ${uk(report.lastLineDate)}: later ones up to ${uk(report.asAt)} may be missing.`
    );
  }
  if (report.coveredByOpening > 0) {
    warnings.push(
      `${report.coveredByOpening} unmatched statement ${report.coveredByOpening === 1 ? "line is" : "lines are"} left out: the opening balance already includes ${report.coveredByOpening === 1 ? "it" : "them"}.`
    );
  }
  return warnings.length > 0 ? warnings.join(" ") : null;
}

/** The report as CSV rows, with exact decimal amounts. */
export function bankReconciliationCsv(
  report: BankReconciliationReport,
  owed = false
): Record<string, string>[] {
  return bankReconciliationRows(report, owed).map((row) => ({
    Item: row.label,
    [bankReconciliationColumn(report)]: row.amounts[0] === null ? "" : fromPence(row.amounts[0]),
  }));
}
