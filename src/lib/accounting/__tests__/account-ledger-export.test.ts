import { describe, it, expect } from "vitest";
import { buildAccountLedger } from "@/lib/accounting/account-ledger";
import type { AccountLedgerRow } from "@/lib/accounting/account-ledger-query";
import {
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
});

const lines = [
  line(1, "2026-11-03", 120_01, 0, "Grant receipt"),
  line(2, "2026-11-10", 0, 45_50, "=HYPERLINK(\"x\")"),
  line(3, "2026-11-20", 0, 10_00, "Card fee, November"),
];
const ledger = buildAccountLedger({
  openingBalance: 1_000_00,
  windowDebit: 120_01,
  windowCredit: 55_50,
  total: lines.length,
  carriedIn: 0,
  lines,
  offset: 0,
  limit: lines.length,
});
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
    const credit = buildAccountLedger({
      openingBalance: -500_00,
      windowDebit: 0,
      windowCredit: 0,
      total: 0,
      carriedIn: 0,
      lines: [],
      offset: 0,
      limit: 1,
    });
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

describe("accountLedgerFilename", () => {
  it("names the account and the window", () => {
    expect(accountLedgerFilename(bank, window, "csv")).toBe("Ledger-1200-2026-11-01-to-2026-11-30.csv");
    expect(accountLedgerFilename(bank, { from: null, to: null }, "pdf")).toBe("Ledger-1200.pdf");
  });
});
