import { escapeCsvCell } from "@/lib/export-csv";
import { fromPence, sumPence, type Pence } from "@/lib/money";
import type { AccountLedgerPage } from "./account-ledger";
import type { AccountLedgerRow } from "./account-ledger-query";
import type { ReportRow } from "./balance-sheet";
import { ledgerDateKey } from "./dates";
import { formatInvoiceDate } from "./invoice-pdf";

/**
 * The per-account ledger as a download: CSV for the accountant's spreadsheet
 * and the same rows as a PDF. Both come from one fully loaded ledger (every
 * line in the window, not a page), so the closing balance is the last row's.
 *
 * Balances are shown on the account's natural side, as on screen: a bank
 * account in funds and a loan that is owed both read as positive.
 */

export interface LedgerExportAccount {
  code: string;
  name: string;
  /** 1 for a debit-normal account, −1 for a credit-normal one. */
  sign: 1 | -1;
}

export interface LedgerExportWindow {
  from: Date | null;
  to: Date | null;
}

function windowTotals(ledger: AccountLedgerPage<AccountLedgerRow>): { debit: Pence; credit: Pence } {
  return { debit: sumPence(ledger.rows.map((r) => r.debit)), credit: sumPence(ledger.rows.map((r) => r.credit)) };
}

const row = (cells: unknown[]) => cells.map(escapeCsvCell).join(",") + "\n";

export const ACCOUNT_LEDGER_COLUMNS = ["Debit", "Credit", "Balance"];

function windowText(window: LedgerExportWindow): string {
  const { from, to } = window;
  if (from && to) return `${ledgerDateKey(from)} to ${ledgerDateKey(to)}`;
  if (from) return `From ${ledgerDateKey(from)}`;
  if (to) return `Up to ${ledgerDateKey(to)}`;
  return "All dates";
}

/** Plain numbers, exact to the penny, so a spreadsheet reads them as numbers. */
export function accountLedgerCsv(
  account: LedgerExportAccount,
  ledger: AccountLedgerPage<AccountLedgerRow>,
  window: LedgerExportWindow
): string {
  const natural = (pence: Pence) => fromPence(pence * account.sign);
  const parts = [
    row(["Account", `${account.code} ${account.name}`]),
    row(["Period", windowText(window)]),
    row(["Balances", account.sign === 1 ? "Debit positive" : "Credit positive"]),
    "\n",
    row(["Date", "Journal", "Reference", "Memo", "Line description", "Debit", "Credit", "Balance"]),
    row([window.from ? ledgerDateKey(window.from) : "", "", "", "Opening balance", "", "", "", natural(ledger.openingBalance)]),
  ];
  for (const r of ledger.rows) {
    parts.push(
      row([
        ledgerDateKey(r.date),
        r.number ?? "",
        r.reference ?? "",
        r.memo ?? "",
        r.description ?? "",
        r.debit ? fromPence(r.debit) : "",
        r.credit ? fromPence(r.credit) : "",
        natural(r.balance),
      ])
    );
  }
  const { debit, credit } = windowTotals(ledger);
  parts.push(
    row([
      window.to ? ledgerDateKey(window.to) : "",
      "",
      "",
      "Closing balance",
      "",
      fromPence(debit),
      fromPence(credit),
      natural(ledger.closingBalance),
    ])
  );
  return parts.join("");
}

/**
 * The same ledger as printable rows. A balance against the account's natural
 * side is negative and prints with a minus sign, as in the other statements.
 */
export function accountLedgerRows(
  account: LedgerExportAccount,
  ledger: AccountLedgerPage<AccountLedgerRow>,
  window: LedgerExportWindow
): ReportRow[] {
  const natural = (pence: Pence) => pence * account.sign;
  const { debit, credit } = windowTotals(ledger);
  return [
    {
      kind: "line",
      label: window.from ? `Opening balance at ${formatInvoiceDate(ledgerDateKey(window.from))}` : "Opening balance",
      code: null,
      amounts: [null, null, natural(ledger.openingBalance)],
    },
    ...ledger.rows.map<ReportRow>((r) => ({
      kind: "detail",
      label: [
        formatInvoiceDate(ledgerDateKey(r.date)),
        r.number != null ? `#${r.number}` : null,
        r.memo,
        r.description,
      ]
        .filter(Boolean)
        .join("  "),
      code: null,
      amounts: [r.debit || null, r.credit || null, natural(r.balance)],
    })),
    { kind: "grandTotal", label: "Closing balance", code: null, amounts: [debit, credit, natural(ledger.closingBalance)] },
  ];
}

export function accountLedgerFilename(account: LedgerExportAccount, window: LedgerExportWindow, ext: "csv" | "pdf") {
  const range = [window.from, window.to].map((d) => (d ? ledgerDateKey(d) : "")).filter(Boolean).join("-to-");
  return `Ledger-${account.code}${range ? `-${range}` : ""}.${ext}`;
}

export function accountLedgerSubtitle(account: LedgerExportAccount, window: LedgerExportWindow): string {
  return `${account.code} ${account.name} · ${windowText(window)}`;
}
