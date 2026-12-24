import { escapeCsvCell } from "@/lib/export-csv";
import { formatPlain } from "@/lib/currency";
import { formatPence, fromPence, sumPence, type Pence } from "@/lib/money";
import type { AccountLedger, AccountLedgerRow } from "./account-ledger-query";
import type { ReportRow } from "./balance-sheet";
import { ledgerDateKey } from "./dates";
import { formatInvoiceDate } from "./invoice-pdf";

/**
 * The per-account ledger as a download: CSV for the accountant's spreadsheet
 * and the same rows as a PDF. Both come from one fully loaded ledger (every
 * line in the window, not a page), so the closing balance is the last row's.
 *
 * Balances are shown on the account's natural side, as on screen: a bank
 * account in funds and a loan that is owed both read as positive. Money that
 * moved in another currency is given beside the pounds, on the same side; an
 * account with none reads exactly as it always did.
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

function windowTotals(ledger: AccountLedger): { debit: Pence; credit: Pence } {
  return { debit: sumPence(ledger.rows.map((r) => r.debit)), credit: sumPence(ledger.rows.map((r) => r.credit)) };
}

const row = (cells: unknown[]) => cells.map(escapeCsvCell).join(",") + "\n";

/** The PDF's columns: a foreign bank account also has the balance its statement shows. */
export function accountLedgerColumns(ledger: AccountLedger) {
  const columns = ["Debit", "Credit", "Balance"];
  if (!ledger.foreign) return { columns };
  return {
    columns: [...columns, `Balance ${ledger.foreign.currency}`],
    columnWidth: 84,
    // The PDF fonts have no ₦: the heading names the currency.
    money: (amount: number, column: number) => (column === 3 ? formatPlain(amount) : formatPence(amount)),
  };
}

/** "NGN 1,000,000.00 at 2,000 per £1", or null on a sterling line. */
function foreignText(r: AccountLedgerRow): string | null {
  if (r.currency === null || r.currencyAmount === null || r.exchangeRate === null) return null;
  const [whole, fraction] = r.exchangeRate.split(".");
  const rate = Number(whole).toLocaleString("en-GB") + (fraction ? `.${fraction}` : "");
  return `${r.currency} ${formatPlain(Math.abs(r.currencyAmount))} at ${rate} per £1`;
}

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
  ledger: AccountLedger,
  window: LedgerExportWindow
): string {
  const natural = (pence: Pence) => fromPence(pence * account.sign);
  const { foreign } = ledger;
  const abroad = foreign !== null || ledger.rows.some((r) => r.currency !== null);
  /** The columns a wholly sterling ledger does not have. */
  const extra = (cells: unknown[], balance: unknown) => (abroad ? [...cells, ...(foreign ? [balance] : [])] : []);
  const blank = ["", "", ""];
  const parts = [
    row(["Account", `${account.code} ${account.name}`]),
    row(["Period", windowText(window)]),
    row(["Balances", account.sign === 1 ? "Debit positive" : "Credit positive"]),
    "\n",
    row(["Date", "Journal", "Reference", "Memo", "Line description", "Debit", "Credit", "Balance", ...extra(["Currency", "Currency amount", "Rate per £1"], `Balance ${foreign?.currency}`)]),
    row([window.from ? ledgerDateKey(window.from) : "", "", "", "Opening balance", "", "", "", natural(ledger.openingBalance), ...extra(blank, natural(foreign?.openingBalance ?? 0))]),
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
        ...extra(
          [r.currency ?? "", r.currencyAmount === null ? "" : natural(r.currencyAmount), r.exchangeRate ?? ""],
          natural(r.currencyBalance ?? 0)
        ),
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
      ...extra(blank, natural(foreign?.closingBalance ?? 0)),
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
  ledger: AccountLedger,
  window: LedgerExportWindow
): ReportRow[] {
  // `0 +` because zero on a credit account would otherwise be minus zero.
  const natural = (pence: Pence) => 0 + pence * account.sign;
  const { foreign } = ledger;
  const own = (units: number | null) => (foreign ? [natural(units ?? 0)] : []);
  const { debit, credit } = windowTotals(ledger);
  return [
    {
      kind: "line",
      label: window.from ? `Opening balance at ${formatInvoiceDate(ledgerDateKey(window.from))}` : "Opening balance",
      code: null,
      amounts: [null, null, natural(ledger.openingBalance), ...own(foreign?.openingBalance ?? 0)],
    },
    ...ledger.rows.map<ReportRow>((r) => ({
      kind: "detail",
      label: [
        formatInvoiceDate(ledgerDateKey(r.date)),
        r.number != null ? `#${r.number}` : null,
        r.memo,
        r.description,
        foreignText(r),
      ]
        .filter(Boolean)
        .join("  "),
      code: null,
      amounts: [r.debit || null, r.credit || null, natural(r.balance), ...own(r.currencyBalance)],
    })),
    { kind: "grandTotal", label: "Closing balance", code: null, amounts: [debit, credit, natural(ledger.closingBalance), ...own(foreign?.closingBalance ?? 0)] },
  ];
}

export function accountLedgerFilename(account: LedgerExportAccount, window: LedgerExportWindow, ext: "csv" | "pdf") {
  const range = [window.from, window.to].map((d) => (d ? ledgerDateKey(d) : "")).filter(Boolean).join("-to-");
  return `Ledger-${account.code}${range ? `-${range}` : ""}.${ext}`;
}

export function accountLedgerSubtitle(account: LedgerExportAccount, window: LedgerExportWindow): string {
  return `${account.code} ${account.name} · ${windowText(window)}`;
}
