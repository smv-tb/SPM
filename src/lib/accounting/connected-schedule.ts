import { escapeCsvCell } from "@/lib/export-csv";
import { fromPence, sumPence, type Pence } from "@/lib/money";
import type { ReportRow } from "./balance-sheet";
import type { CompanyBalances, SterlingBalance } from "./connected-companies";
import { describeConnection, type Relationship } from "./connected-company";
import { IN_POUNDS, STATEMENT_COLUMNS, sectionRows, type ConnectedStatement } from "./connected-statement";
import { formatInvoiceDate } from "./invoice-pdf";

/**
 * The accountant's schedule of connected companies for a financial year: who
 * they are, every entry made with each, and what was owed at the end. The
 * totals are the three ledger accounts', so it ties to the trial balance.
 * Pure, so the CSV and the PDF cannot differ.
 */

/** Ordinary invoices and bills, for a company that is also a contact. Totals include VAT. */
export interface ConnectedTrade {
  invoiced: Pence;
  credited: Pence;
  billed: Pence;
  /** At the year end, less anything paid ahead. */
  unpaidByThem: Pence;
  unpaidByUs: Pence;
}

export interface ScheduleCompany {
  name: string;
  country: string;
  registrationNumber: string | null;
  relationship: Relationship;
  percentHeld: string | null;
  connectedFrom: string | null;
  connectedTo: string | null;
  loanTerms: string | null;
  agreementOnFile: boolean;
  statement: ConnectedStatement;
  /** Null when no contact is linked, so its invoices and bills are not known. */
  trade: ConnectedTrade | null;
}

export interface ConnectedSchedule {
  year: { start: string; end: string };
  companies: ScheduleCompany[];
  /** Closing totals, with the account each is in. */
  totals: { code: string; name: string; amount: Pence }[];
}

/** Adds up the companies for one of the accounts kept company by company. */
export const totalOf = (balances: readonly CompanyBalances[], key: SterlingBalance): Pence =>
  sumPence(balances.map((b) => b[key]));

const hasLoan = (c: ScheduleCompany) => c.statement.sections.some((s) => s.key === "OWED_BY" || s.key === "OWED_TO");

/** Who the company is and what paperwork there is, a sentence to a line. */
export function companyFacts(c: ScheduleCompany): string[] {
  const dates = [
    c.connectedFrom && `from ${formatInvoiceDate(c.connectedFrom)}`,
    c.connectedTo && `until ${formatInvoiceDate(c.connectedTo)}`,
  ].filter(Boolean);
  return [
    [c.country, c.registrationNumber && `number ${c.registrationNumber}`, describeConnection(c), dates.join(" ")].filter(Boolean).join(" · "),
    ...(hasLoan(c) || c.agreementOnFile ? [`Loan agreement on file: ${c.agreementOnFile ? "yes" : "no"}`] : []),
    ...(c.loanTerms ? [`Loan terms: ${c.loanTerms}`] : []),
    ...(c.trade ? [] : ["No contact is linked, so any invoices or bills with it are not shown"]),
  ];
}

interface TradeLine {
  label: string;
  added: Pence | null;
  takenOff: Pence | null;
  balance: Pence | null;
}

function tradeLines(t: ConnectedTrade | null): TradeLine[] {
  if (!t) return [];
  const line = (label: string, over: Partial<TradeLine>): TradeLine => ({ label, added: null, takenOff: null, balance: null, ...over });
  return [
    ...(t.invoiced || t.credited
      ? [line("Invoiced to them, less credit notes, including VAT", { added: t.invoiced, takenOff: t.credited || null })]
      : []),
    ...(t.unpaidByThem ? [line("Unpaid by them at the year end", { balance: t.unpaidByThem })] : []),
    ...(t.billed ? [line("Billed by them, including VAT", { added: t.billed })] : []),
    ...(t.unpaidByUs ? [line("Unpaid by us at the year end", { balance: t.unpaidByUs })] : []),
  ];
}

const NOTHING = "Nothing owed or recorded in the year";

export function connectedScheduleRows(schedule: ConnectedSchedule): ReportRow[] {
  const text = (label: string): ReportRow => ({ kind: "line", label, code: null, amounts: [] });
  return [
    ...schedule.companies.flatMap<ReportRow>((c) => {
      const trade = tradeLines(c.trade);
      return [
        { kind: "section", label: c.name, code: null, amounts: [] },
        ...companyFacts(c).map(text),
        ...c.statement.sections.flatMap((s) => sectionRows(s, c.statement, true)),
        ...(trade.length ? [{ kind: "group" as const, label: "Invoices and bills", code: null, amounts: [] }] : []),
        ...trade.map<ReportRow>((t) => ({ kind: "line", label: t.label, code: null, amounts: [t.added, t.takenOff, t.balance] })),
        ...(trade.length || c.statement.sections.length ? [] : [text(NOTHING)]),
      ];
    }),
    ...(schedule.companies.length
      ? [
          { kind: "section" as const, label: "All companies, as in the trial balance", code: null, amounts: [] },
          ...schedule.totals.map<ReportRow>((t) => ({ kind: "line", label: t.name, code: t.code, amounts: [null, null, t.amount] })),
        ]
      : []),
  ];
}

const row = (cells: unknown[]) => cells.map(escapeCsvCell).join(",") + "\n";
const money = (pence: Pence | null) => (pence === null ? "" : fromPence(pence));

/** One table, a company on every row, so a spreadsheet can filter it. */
export function connectedScheduleCsv(schedule: ConnectedSchedule): string {
  const { start, end } = schedule.year;
  const parts = [row(["Company", "Section", "Date", "Journal", "Description", ...STATEMENT_COLUMNS])];
  for (const c of schedule.companies) {
    const add = (section: string, date: string, journal: number | null, description: string, amounts: (Pence | null)[] = [null, null, null]) =>
      parts.push(row([c.name, section, date, journal ?? "", description, ...amounts.map(money)]));
    for (const fact of companyFacts(c)) add("Details", "", null, fact);
    for (const s of c.statement.sections) {
      if (s.opening !== null) add(s.title, start, null, "Opening balance", [null, null, s.opening]);
      for (const m of s.movements) add(s.title, m.date, m.number, m.description, [m.added || null, m.takenOff || null, m.balance]);
      if (s.closing !== null) add(s.title, end, null, "Closing balance", [null, null, s.closing]);
      if (s.closingSterling !== null) add(IN_POUNDS, end, null, s.title, [null, null, s.closingSterling]);
    }
    for (const t of tradeLines(c.trade)) add("Invoices and bills", end, null, t.label, [t.added, t.takenOff, t.balance]);
  }
  for (const t of schedule.totals) {
    parts.push(row(["All companies", `${t.code} ${t.name}`, end, "", "Closing balance", "", "", fromPence(t.amount)]));
  }
  return parts.join("");
}

export const SCHEDULE_NOTE =
  "Amounts are from the posted ledger, in pounds sterling unless a heading names another currency. Whether any of this has to be disclosed, and whether each investment and loan is still worth its figure here, is for the accountant.";
