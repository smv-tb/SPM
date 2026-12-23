import { describe, it, expect } from "vitest";
import {
  bankReconciliationColumn,
  bankReconciliationCsv,
  bankReconciliationNote,
  bankReconciliationSterling,
  bankReconciliationRows,
  bankReconciliationWarning,
  buildBankReconciliation,
  type RecBookLine,
  type RecInput,
  type RecStatementLine,
} from "@/lib/accounting/bank-reconciliation-report";
import { enteredBalance } from "@/lib/accounting/bank-reconciliation-query";
import { renderReportPdf } from "@/lib/accounting/report-pdf";

const book = (amount: number, over: Partial<RecBookLine> = {}): RecBookLine => ({
  id: `b${amount}`,
  entryId: `e${amount}`,
  number: 1,
  date: "2026-06-20",
  amount,
  label: "Entry",
  pairedEntryId: null,
  opening: false,
  clearsOn: null,
  ...over,
});
const line = (amount: number, over: Partial<RecStatementLine> = {}): RecStatementLine => ({
  id: `s${amount}`,
  date: "2026-06-20",
  amount,
  label: "LINE",
  clearsOn: null,
  ...over,
});
/** Opening £1,000 posted, £50 matched, so books and statement both stand at £1,050. */
const base = (over: Partial<RecInput> = {}): RecInput => ({
  asAt: "2026-06-30",
  booksBalance: 105000,
  statementBalance: 105000,
  balanceSource: "STATEMENT",
  statementMovement: 5000,
  firstLineDate: "2026-06-10",
  lastLineDate: "2026-06-30",
  hasLaterLines: true,
  books: [book(100000, { date: "2026-05-31", opening: true })],
  statement: [],
  ...over,
});

describe("buildBankReconciliation", () => {
  it("agrees when only the opening balance is unmatched", () => {
    const r = buildBankReconciliation(base());
    expect(r).toMatchObject({ status: "AGREES", difference: 0, openingBalance: 100000, notOnStatement: [] });
  });

  it("recognises an opening balance typed as an ordinary journal", () => {
    const r = buildBankReconciliation(base({ books: [book(100000, { date: "2026-05-31" })] }));
    expect(r).toMatchObject({ status: "AGREES", openingBalance: 100000 });
  });

  it("takes only one entry for the opening balance when two have its amount", () => {
    const r = buildBankReconciliation(
      base({
        booksBalance: 205000,
        books: [book(100000, { id: "x", entryId: "x", date: "2026-05-31" }), book(100000, { date: "2026-06-01" })],
      })
    );
    expect(r).toMatchObject({ difference: 0, totalNotOnStatement: 100000 });
  });

  it("does not take a later entry of the same amount for the opening balance", () => {
    const r = buildBankReconciliation(base({ books: [book(100000)] }));
    expect(r).toMatchObject({ status: "DIFFERENCE", totalNotOnStatement: 100000 });
  });

  it("lists book entries the bank has not shown, and still agrees", () => {
    const r = buildBankReconciliation(base({ booksBalance: 97000, books: [...base().books, book(-8000)] }));
    expect(r).toMatchObject({ status: "AGREES", difference: 0, totalNotOnStatement: -8000 });
  });

  it("lists statement lines missing from the books", () => {
    const r = buildBankReconciliation(
      base({ statementBalance: 104250, statementMovement: 4250, statement: [line(-750)] })
    );
    expect(r).toMatchObject({ status: "ITEMS_TO_POST", difference: 0, totalNotInBooks: -750 });
  });

  it("reports what nothing explains", () => {
    const r = buildBankReconciliation(base({ booksBalance: 105001, books: [book(100001, { date: "2026-05-31", opening: true })] }));
    expect(r).toMatchObject({ status: "DIFFERENCE", difference: 1 });
  });

  it("leaves out a journal and its reversal, but not half of the pair", () => {
    const a = book(400, { entryId: "a", pairedEntryId: "b" });
    const b = book(-400, { entryId: "b", pairedEntryId: "a" });
    const both = buildBankReconciliation(base({ books: [...base().books, a, b] }));
    expect(both).toMatchObject({ difference: 0, notOnStatement: [] });
    const half = buildBankReconciliation(base({ booksBalance: 105400, books: [...base().books, a] }));
    expect(half).toMatchObject({ difference: 0, totalNotOnStatement: 400 });
  });

  it("shows a part-matched journal and its reversal in full", () => {
    const a = book(300, { entryId: "a", pairedEntryId: "b" });
    const b = book(-400, { entryId: "b", pairedEntryId: "a" });
    expect(buildBankReconciliation(base({ books: [...base().books, a, b] })).totalNotOnStatement).toBe(-100);
  });

  it("leaves out statement lines from before the opening balance, and says so", () => {
    // Opening £1,000 at 31 May includes a £200 receipt imported from May.
    const r = buildBankReconciliation(
      base({
        statementMovement: 25000,
        firstLineDate: "2026-05-20",
        statement: [line(20000, { date: "2026-05-20" })],
      })
    );
    expect(r).toMatchObject({ status: "AGREES", difference: 0, coveredByOpening: 1 });
    expect(bankReconciliationWarning(r)).toContain("already includes");
  });

  it("cannot check without a statement balance", () => {
    const r = buildBankReconciliation(base({ statementBalance: null, balanceSource: null }));
    expect(r).toMatchObject({ status: "NO_BALANCE", difference: null, expectedBooksBalance: null });
  });

  it("warns when the statement stops before the date", () => {
    const stopped = buildBankReconciliation(base({ lastLineDate: "2026-06-25", hasLaterLines: false }));
    expect(stopped.mayBeIncomplete).toBe(true);
    expect(bankReconciliationWarning(stopped)).toContain("25/06/2026");
    expect(buildBankReconciliation(base({ lastLineDate: "2026-06-25" })).mayBeIncomplete).toBe(false);
  });
});

describe("printing", () => {
  const report = buildBankReconciliation(
    base({ booksBalance: 97000, books: [...base().books, book(-8000, { clearsOn: "2026-07-02" })] })
  );

  it("says when an outstanding entry reached the statement", () => {
    const row = bankReconciliationRows(report).find((r) => r.kind === "detail");
    expect(row).toMatchObject({ label: "20/06/2026  #1 Entry (on the statement by 02/07/2026)", amounts: [-8000] });
  });

  it("turns a card's amounts round to what is owed, without a minus zero", () => {
    const rows = bankReconciliationRows(report, true);
    expect(rows.find((r) => r.kind === "detail")?.amounts).toEqual([8000]);
    expect(Object.is(rows.at(-1)?.amounts[0], 0)).toBe(true);
  });

  it("exports exact decimals", () => {
    expect(bankReconciliationCsv(report).at(-2)).toEqual({ Item: "Balance per the books", Amount: "970.00" });
  });

  it("prints a description the PDF fonts cannot draw", async () => {
    const pdf = await renderReportPdf({
      title: "Bank reconciliation",
      company: { legalName: "Test Ltd", companyNumber: null, placeOfRegistration: null },
      subtitle: "x",
      columns: ["Amount"],
      rows: [{ kind: "detail", label: "ŁÓDŹ 日本\tżółć", code: null, amounts: [1] }],
    });
    expect(pdf.length).toBeGreaterThan(500);
  });
});

describe("enteredBalance", () => {
  it("reads money as typed and turns a card's round", () => {
    expect(enteredBalance("£1,234.50", false)).toBe(123450);
    expect(enteredBalance("1234.50", true)).toBe(-123450);
    expect(enteredBalance(" ", false)).toBeNull();
  });
  it("refuses anything else", () => {
    expect(() => enteredBalance("12.345", false)).toThrow("amount of money");
    expect(() => enteredBalance("abc", false)).toThrow("amount of money");
  });
});

describe("an account in another currency", () => {
  const report = buildBankReconciliation(base({ currency: "NGN", booksSterling: 52, statementBalance: 104000 }));

  it("speaks in that currency, with its sterling value apart", () => {
    expect(bankReconciliationNote(report)).toContain("₦10.00 is unexplained");
    expect(bankReconciliationNote(report, (n) => `NGN ${n}`)).toContain("NGN 1000 is unexplained");
    expect(bankReconciliationColumn(report)).toBe("Amount (NGN)");
    expect(bankReconciliationSterling(report)).toBe("In the accounts this balance is held at £0.52.");
    expect(Object.keys(bankReconciliationCsv(report)[0])).toEqual(["Item", "Amount (NGN)"]);
  });

  it("changes nothing for a sterling one", () => {
    const sterling = buildBankReconciliation(base());
    expect(sterling).toMatchObject({ currency: "GBP", booksSterling: 105000 });
    expect(bankReconciliationSterling(sterling)).toBeNull();
    expect(Object.keys(bankReconciliationCsv(sterling)[0])).toEqual(["Item", "Amount"]);
  });

  it("reads a typed balance with its own sign only", () => {
    expect(enteredBalance("₦1,000.50", false, "NGN")).toBe(100050);
    expect(() => enteredBalance("£1,000.50", false, "NGN")).toThrow("amount of money");
    expect(enteredBalance("£1,000.50", false)).toBe(100050);
  });
});
