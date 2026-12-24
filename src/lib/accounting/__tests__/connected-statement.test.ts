import { describe, it, expect } from "vitest";
import { PDFDocument } from "pdf-lib";
import { buildAccountLedger } from "../account-ledger";
import type { AccountLedgerRow } from "../account-ledger-query";
import {
  STATEMENT_COLUMNS,
  balanceSection,
  connectedStatementCsv,
  connectedStatementFilename,
  connectedStatementRows,
  otherSection,
  sectionTitle,
  statementNote,
  type ConnectedStatement,
} from "../connected-statement";
import { toLedgerDate } from "../dates";
import { renderReportPdf } from "../report-pdf";

const line = (n: number, debit: number, credit: number, memo: string, description: string | null = null): AccountLedgerRow => ({
  lineId: `l${n}`,
  entryId: `e${n}`,
  number: n,
  date: toLedgerDate(`2026-11-0${n}`),
  memo,
  reference: null,
  description,
  debit,
  credit,
  currency: null,
  currencyAmount: null,
  exchangeRate: null,
  currencyBalance: null,
});

const ledger = (openingBalance: number, lines: AccountLedgerRow[]) =>
  buildAccountLedger({
    openingBalance,
    windowDebit: lines.reduce((n, l) => n + l.debit, 0),
    windowCredit: lines.reduce((n, l) => n + l.credit, 0),
    total: lines.length,
    carriedIn: 0,
    lines,
    offset: 0,
    limit: Math.max(lines.length, 1),
  });

const title = (key: Parameters<typeof sectionTitle>[0]) => sectionTitle(key, "Example Ltd", "Acme Overseas");
const statement = (over: Partial<ConnectedStatement> = {}): ConnectedStatement => ({
  companyId: "c1",
  companyName: "Acme Overseas",
  from: "2026-11-01",
  to: "2026-11-30",
  loanTerms: null,
  sections: [
    balanceSection("OWED_BY", title("OWED_BY"), ledger(100_00, [line(1, 50_00, 0, "Loan", "Loan"), line(2, 0, 30_00, "=Repaid")]))!,
    otherSection(title("OTHER"), [{ ...line(3, 0, 5_00, "Dividend"), sign: -1, account: "Other income" }])!,
  ],
  ...over,
});

describe("balanceSection", () => {
  it("runs from opening to closing", () => {
    const [s] = statement().sections;
    expect([s.opening, ...s.movements.map((m) => m.balance), s.closing]).toEqual([100_00, 150_00, 120_00, 120_00]);
    expect(s.movements.map((m) => [m.added, m.takenOff])).toEqual([[50_00, 0], [0, 30_00]]);
  });

  it("shows what we owe as a positive figure", () => {
    const s = balanceSection("OWED_TO", title("OWED_TO"), ledger(-20_00, [line(1, 20_00, 0, "Repaid")]))!;
    expect([s.opening, s.movements[0].takenOff]).toEqual([20_00, 20_00]);
    // Not minus zero, which would print as "-£0.00".
    expect(Object.is(s.closing, 0)).toBe(true);
  });

  it("is left out when there is nothing to say", () => {
    expect(balanceSection("INVESTMENT", "", ledger(0, []))).toBeNull();
    expect(otherSection("", [])).toBeNull();
  });
});

describe("a loan in another currency", () => {
  const abroad = balanceSection("OWED_TO", sectionTitle("OWED_TO", "Example Ltd", "Acme Overseas", "NGN"), ledger(-1_000_00, []), {
    currency: "NGN",
    closingSterling: -50,
  })!;

  it("is in that currency, and the heading says so", () => {
    expect(abroad).toMatchObject({ title: "Owed by Example Ltd to Acme Overseas, in NGN", closing: 1_000_00, closingSterling: 50 });
    expect(statementNote(statement({ sections: [abroad] }))).toMatch(/^Amounts are in pounds sterling unless a heading names another currency\./);
    expect(statementNote(statement())).toMatch(/^Amounts are in pounds sterling\. /);
  });

  it("does not tell the other company what our books hold it at", () => {
    expect(connectedStatementRows(statement({ sections: [abroad] })).map((r) => r.label).join()).not.toContain("in pounds");
  });

  it("still shows when only pounds are left on it", () => {
    expect(balanceSection("OWED_TO", "", ledger(0, []), { currency: "NGN", closingSterling: -3 })?.closingSterling).toBe(3);
    expect(balanceSection("OWED_TO", "", ledger(0, []), { currency: "NGN", closingSterling: 0 })).toBeNull();
  });
});

it("names both companies in each heading, so either can read it", () => {
  expect(title("OWED_BY")).toBe("Owed by Acme Overseas to Example Ltd");
  expect(title("OWED_TO")).toBe("Owed by Example Ltd to Acme Overseas");
});

describe("connectedStatementCsv", () => {
  const rows = connectedStatementCsv(statement(), "Example Ltd").split("\n");

  it("has the balances and every movement, with exact decimals", () => {
    expect(rows).toContain("2026-11-01,,Opening balance,,,100.00");
    expect(rows).toContain("2026-11-01,1,Loan,50.00,,150.00");
    expect(rows).toContain("2026-11-30,,Closing balance,,,120.00");
    expect(rows).toContain("2026-11-03,3,Other income · Dividend,5.00,,");
  });

  it("neutralises formula-looking text", () => {
    expect(rows).toContain("2026-11-02,2,'=Repaid,,30.00,120.00");
  });
});

it("says what is left out, and the loan terms", () => {
  expect(statementNote(statement())).toMatch(/Unpaid invoices and bills .* not included\.$/);
  expect(statementNote(statement({ loanTerms: "3% a year" }))).toMatch(/Loan terms: 3% a year$/);
  expect(statementNote(statement({ sections: [] }))).toMatch(/^Nothing was owed or recorded with Acme Overseas/);
});

it("prints, even with characters the font lacks and nothing in it", async () => {
  for (const s of [statement({ loanTerms: "3%\nrepayable on demand ₦" }), statement({ sections: [] })]) {
    const bytes = await renderReportPdf({
      title: "Statement",
      company: { legalName: "Example Ltd", companyNumber: null, placeOfRegistration: null },
      subtitle: "x",
      columns: STATEMENT_COLUMNS,
      rows: connectedStatementRows(s),
      note: statementNote(s),
    });
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(1);
  }
});

it("has a file name safe for a header", () => {
  expect(connectedStatementFilename(statement({ companyName: 'Ọjà "Trading" Ltd\r\n' }), "pdf")).toMatch(
    /^Statement-[A-Za-z0-9-]+-2026-11-01-to-2026-11-30\.pdf$/
  );
  expect(connectedStatementFilename(statement({ companyName: "株式会社" }), "csv")).toBe(
    "Statement-company-2026-11-01-to-2026-11-30.csv"
  );
});
