import { describe, it, expect } from "vitest";
import { buildAccountLedger } from "@/lib/accounting/account-ledger";
import type { AccountLedger, AccountLedgerRow } from "@/lib/accounting/account-ledger-query";
import {
  accountLedgerColumns,
  accountLedgerCsv,
  accountLedgerFilename,
  accountLedgerRows,
  type LedgerExportAccount,
} from "@/lib/accounting/account-ledger-export";
import { toLedgerDate } from "@/lib/accounting/dates";

const line = (n: number, date: string, debit: number, credit: number, memo: string): AccountLedgerRow => ({
  lineId: `l${n}`,
  entryId: `e${n}`,
  number: n,
  date: toLedgerDate(date),
  memo,
  reference: n === 2 ? "INV-0002" : null,
  description: null,
  debit,
  credit,
  currency: null,
  currencyAmount: null,
  exchangeRate: null,
  currencyBalance: null,
});

const lines = [
  line(1, "2026-11-03", 120_01, 0, "Grant receipt"),
  line(2, "2026-11-10", 0, 45_50, "=HYPERLINK(\"x\")"),
  line(3, "2026-11-20", 0, 10_00, "Card fee, November"),
];
const ledger: AccountLedger = { foreign: null, ...buildAccountLedger({
  openingBalance: 1_000_00,
  windowDebit: 120_01,
  windowCredit: 55_50,
  total: lines.length,
  carriedIn: 0,
  lines,
  offset: 0,
  limit: lines.length,
}) };
const window = { from: toLedgerDate("2026-11-01"), to: toLedgerDate("2026-11-30") };
const bank: LedgerExportAccount = { code: "1200", name: "Bank", sign: 1 };

describe("accountLedgerCsv", () => {
  const csv = accountLedgerCsv(bank, ledger, window);
  const rows = csv.trimEnd().split("\n");

  it("starts with the opening balance and ends with a closing row equal to the window's balance", () => {
    expect(rows[5]).toBe("2026-11-01,,,Opening balance,,,,1000.00");
    expect(rows.at(-1)).toBe("2026-11-30,,,Closing balance,,120.01,55.50,1064.51");
  });

  it("keeps a running balance on every movement, with exact decimals", () => {
    expect(rows[6]).toBe("2026-11-03,1,,Grant receipt,,120.01,,1120.01");
    expect(rows[8]).toBe("2026-11-20,3,,\"Card fee, November\",,,10.00,1064.51");
  });

  it("neutralises formula-looking text", () => {
    expect(rows[7]).toContain(`"'=HYPERLINK(""x"")"`);
  });

  it("shows a credit-normal account's balance as positive when it is in credit", () => {
    const loan = { code: "2300", name: "Loan", sign: -1 as const };
    const credit = { foreign: null, ...buildAccountLedger<AccountLedgerRow>({
      openingBalance: -500_00,
      windowDebit: 0,
      windowCredit: 0,
      total: 0,
      carriedIn: 0,
      lines: [],
      offset: 0,
      limit: 1,
    }) };
    expect(accountLedgerCsv(loan, credit, { from: null, to: null })).toContain("Opening balance,,,,500.00");
  });
});

describe("accountLedgerRows", () => {
  it("prints the opening balance, a row per movement and a closing total", () => {
    const rows = accountLedgerRows(bank, ledger, window);
    expect(rows).toHaveLength(lines.length + 2);
    expect(rows[0]).toMatchObject({ label: "Opening balance at 01/11/26", amounts: [null, null, 1_000_00] });
    expect(rows[1]).toMatchObject({ kind: "detail", label: "03/11/26  #1  Grant receipt", amounts: [120_01, null, 1_120_01] });
    expect(rows.at(-1)).toMatchObject({ kind: "grandTotal", amounts: [120_01, 55_50, 1_064_51] });
  });
});

describe("money that moved in another currency", () => {
  const abroad = (n: number, debit: number, credit: number, units: number, rate: string, balance: number | null) => ({
    ...line(n, "2026-11-05", debit, credit, `Entry ${n}`),
    currency: "NGN",
    currencyAmount: units,
    exchangeRate: rate,
    currencyBalance: balance,
  });
  const build = (rows: AccountLedgerRow[], foreign: AccountLedger["foreign"]): AccountLedger => ({
    foreign,
    ...buildAccountLedger({
      openingBalance: 0,
      windowDebit: rows.reduce((sum, r) => sum + r.debit, 0),
      windowCredit: rows.reduce((sum, r) => sum + r.credit, 0),
      total: rows.length,
      carriedIn: 0,
      lines: rows,
      offset: 0,
      limit: rows.length,
    }),
  });
  const naira: LedgerExportAccount = { code: "1220", name: "Naira", sign: 1 };
  const bankLedger = build(
    [
      abroad(1, 500_00, 0, 1_000_000_00, "2000", 1_000_000_00),
      abroad(2, 0, 100_00, -200_000_00, "2000", 800_000_00),
      // A period-end restatement: pounds move, naira do not.
      abroad(3, 20_00, 0, 0, "1904.761905", 800_000_00),
    ],
    { currency: "NGN", openingBalance: 0, closingBalance: 800_000_00, pageOpeningBalance: 0 }
  );
  const all = { from: null, to: null };

  it("gives a foreign bank account its own running balance in the CSV", () => {
    const rows = accountLedgerCsv(naira, bankLedger, all).trimEnd().split("\n").slice(4);
    expect(rows).toEqual([
      "Date,Journal,Reference,Memo,Line description,Debit,Credit,Balance,Currency,Currency amount,Rate per £1,Balance NGN",
      ",,,Opening balance,,,,0.00,,,,0.00",
      "2026-11-05,1,,Entry 1,,500.00,,500.00,NGN,1000000.00,2000,1000000.00",
      "2026-11-05,2,INV-0002,Entry 2,,,100.00,400.00,NGN,-200000.00,2000,800000.00",
      "2026-11-05,3,,Entry 3,,20.00,,420.00,NGN,0.00,1904.761905,800000.00",
      ",,,Closing balance,,520.00,100.00,420.00,,,,800000.00",
    ]);
  });

  it("adds a fourth column to its PDF, in plain figures", () => {
    const { columns, money } = accountLedgerColumns(bankLedger);
    expect(columns).toEqual(["Debit", "Credit", "Balance", "Balance NGN"]);
    expect([money!(500_00, 2), money!(800_000_00, 3)]).toEqual(["£500.00", "800,000.00"]);
    const rows = accountLedgerRows(naira, bankLedger, all);
    expect(rows[2]).toMatchObject({
      label: "05/11/26  #2  Entry 2  NGN 200,000.00 at 2,000 per £1",
      amounts: [null, 100_00, 400_00, 800_000_00],
    });
    expect(rows.every((r) => r.amounts.length === 4)).toBe(true);
  });

  it("gives any other account the amounts on its lines, on its natural side, and no foreign balance", () => {
    const loan: LedgerExportAccount = { code: "2400", name: "Director's loan", sign: -1 };
    const mixed = build([abroad(1, 0, 500_00, -1_000_000_00, "2000", null), line(4, "2026-11-06", 200_00, 0, "Repaid")], null);
    const rows = accountLedgerCsv(loan, mixed, all).trimEnd().split("\n").slice(4);
    expect(rows[0].endsWith("Balance,Currency,Currency amount,Rate per £1")).toBe(true);
    expect(rows[2]).toBe("2026-11-05,1,,Entry 1,,,500.00,500.00,NGN,1000000.00,2000");
    expect(rows[3]).toBe("2026-11-06,4,,Repaid,,200.00,,300.00,,,");
    expect(accountLedgerColumns(mixed)).toEqual({ columns: ["Debit", "Credit", "Balance"] });
  });

  it("leaves a sterling ledger's CSV as it was", () => {
    expect(accountLedgerCsv(bank, ledger, window)).not.toContain("Currency");
    expect(accountLedgerColumns(ledger).columns).toHaveLength(3);
  });
});

describe("accountLedgerFilename", () => {
  it("names the account and the window", () => {
    expect(accountLedgerFilename(bank, window, "csv")).toBe("Ledger-1200-2026-11-01-to-2026-11-30.csv");
    expect(accountLedgerFilename(bank, { from: null, to: null }, "pdf")).toBe("Ledger-1200.pdf");
  });
});
