import { escapeCsvCell } from "@/lib/export-csv";
import { fromPence, type Pence } from "@/lib/money";
import type { AccountLedgerPage } from "./account-ledger";
import type { AccountLedgerRow } from "./account-ledger-query";
import type { ReportRow } from "./balance-sheet";
import type { ConnectedRole } from "./connected-company";
import { formatInvoiceDate } from "./invoice-pdf";
import { ledgerDateKey } from "./dates";

/**
 * A connected company's statement: what each side owes the other, and what our
 * shares in it cost, opening to closing, to agree with the company itself.
 * Both names are spelled out in every heading, because the reader may be on
 * either side. Pure, so the page, the CSV and the PDF cannot differ.
 */

export interface StatementMovement {
  entryId: string;
  date: string;
  number: number | null;
  description: string;
  /** Always positive: one of the two is set, the other 0. */
  added: Pence;
  takenOff: Pence;
  /** Null for an entry that is not part of a balance, like a dividend. */
  balance: Pence | null;
}

export interface StatementSection {
  key: ConnectedRole | "OTHER";
  title: string;
  opening: Pence | null;
  closing: Pence | null;
  movements: StatementMovement[];
}

export interface ConnectedStatement {
  companyId: string;
  companyName: string;
  from: string;
  to: string;
  loanTerms: string | null;
  sections: StatementSection[];
}

export function sectionTitle(key: StatementSection["key"], us: string, them: string): string {
  switch (key) {
    case "OWED_BY":
      return `Owed by ${them} to ${us}`;
    case "OWED_TO":
      return `Owed by ${us} to ${them}`;
    case "INVESTMENT":
      return `Shares in ${them} held by ${us}, at cost`;
    case "OTHER":
      return "Dividends and other entries, not part of a balance";
  }
}

/** `sign`: 1 when a debit adds to the figure, −1 when a credit does. */
function movement(row: AccountLedgerRow, sign: 1 | -1, balance: Pence | null, account?: string): StatementMovement {
  return {
    entryId: row.entryId,
    date: ledgerDateKey(row.date),
    number: row.number,
    description: [account, row.memo, row.description !== row.memo && row.description].filter(Boolean).join(" · "),
    added: sign === 1 ? row.debit : row.credit,
    takenOff: sign === 1 ? row.credit : row.debit,
    balance,
  };
}

/** One of the accounts kept company by company, or null when it has nothing to say. */
export function balanceSection(
  role: ConnectedRole,
  title: string,
  ledger: AccountLedgerPage<AccountLedgerRow>
): StatementSection | null {
  if (ledger.openingBalance === 0 && ledger.rows.length === 0) return null;
  const sign = role === "OWED_TO" ? -1 : 1;
  // `0 +` so that nothing owed is plain zero, never minus zero.
  const natural = (pence: Pence) => 0 + pence * sign;
  return {
    key: role,
    title,
    opening: natural(ledger.openingBalance),
    closing: natural(ledger.closingBalance),
    movements: ledger.rows.map((r) => movement(r, sign, natural(r.balance))),
  };
}

export function otherSection(
  title: string,
  rows: (AccountLedgerRow & { sign: 1 | -1; account: string })[]
): StatementSection | null {
  if (rows.length === 0) return null;
  return { key: "OTHER", title, opening: null, closing: null, movements: rows.map((r) => movement(r, r.sign, null, r.account)) };
}

export const STATEMENT_COLUMNS = ["Added", "Taken off", "Balance"];

/** What the statement leaves out, and the terms, in words. */
export function statementNote(statement: ConnectedStatement): string {
  return [
    statement.sections.length === 0 ? `Nothing was owed or recorded with ${statement.companyName} in this period.` : null,
    "Amounts are in pounds sterling. Unpaid invoices and bills between the two companies are not included.",
    statement.loanTerms ? `Loan terms: ${statement.loanTerms}` : null,
  ]
    .filter(Boolean)
    .join(" ");
}

const row = (cells: unknown[]) => cells.map(escapeCsvCell).join(",") + "\n";

export function connectedStatementCsv(statement: ConnectedStatement, us: string): string {
  const parts = [
    row(["Statement between", us, statement.companyName]),
    row(["Period", `${statement.from} to ${statement.to}`]),
    row(["Note", statementNote(statement)]),
  ];
  for (const s of statement.sections) {
    parts.push("\n", row([s.title]), row(["Date", "Journal", "Description", ...STATEMENT_COLUMNS]));
    if (s.opening !== null) parts.push(row([statement.from, "", "Opening balance", "", "", fromPence(s.opening)]));
    for (const m of s.movements) {
      parts.push(
        row([
          m.date,
          m.number ?? "",
          m.description,
          m.added ? fromPence(m.added) : "",
          m.takenOff ? fromPence(m.takenOff) : "",
          m.balance === null ? "" : fromPence(m.balance),
        ])
      );
    }
    if (s.closing !== null) parts.push(row([statement.to, "", "Closing balance", "", "", fromPence(s.closing)]));
  }
  return parts.join("");
}

/** A section as printable rows; `nested` when it sits under a heading of its own. */
export function sectionRows(s: StatementSection, period: { from: string; to: string }, nested = false): ReportRow[] {
  return [
    { kind: nested ? "group" : "section", label: s.title, code: null, amounts: [] },
    ...(s.opening === null
      ? []
      : [
          {
            kind: "line" as const,
            label: `Opening balance at ${formatInvoiceDate(period.from)}`,
            code: null,
            amounts: [null, null, s.opening],
          },
        ]),
    ...s.movements.map<ReportRow>((m) => ({
      kind: "detail",
      label: [formatInvoiceDate(m.date), m.number === null ? null : `#${m.number}`, m.description].filter(Boolean).join("  "),
      code: null,
      amounts: [m.added || null, m.takenOff || null, m.balance],
    })),
    ...(s.closing === null
      ? []
      : [
          {
            kind: nested ? ("groupTotal" as const) : ("sectionTotal" as const),
            label: `Closing balance at ${formatInvoiceDate(period.to)}`,
            code: null,
            amounts: [null, null, s.closing],
          },
        ]),
  ];
}

export function connectedStatementRows(statement: ConnectedStatement): ReportRow[] {
  return statement.sections.flatMap((s) => sectionRows(s, statement));
}

/** ASCII only: it goes in a response header. */
export function connectedStatementFilename(statement: ConnectedStatement, ext: "csv" | "pdf"): string {
  const name = statement.companyName.normalize("NFKD").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "company";
  return `Statement-${name}-${statement.from}-to-${statement.to}.${ext}`;
}
