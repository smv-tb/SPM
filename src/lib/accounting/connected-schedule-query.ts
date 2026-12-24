import type { Prisma } from "@prisma/client";
import { toPence, type Pence } from "@/lib/money";
import { loadAgedCreditors } from "./aged-creditors-query";
import { loadAgedDebtors } from "./aged-debtors-query";
import { NOTHING, balancesByCompany, type CompanyBalances, type SterlingBalance } from "./connected-companies";
import type { ConnectedRole } from "./connected-company";
import { totalOf, type ConnectedSchedule, type ScheduleCompany } from "./connected-schedule";
import { loadConnectedStatement } from "./connected-statement-query";
import { ledgerDateKey, toLedgerDate } from "./dates";
import { reportCompany } from "./report-pdf";
import { COMPANY_SETTINGS_ID } from "./posting";
import type { ConnectedFact } from "./year-end";

type Db = Prisma.TransactionClient;
interface Year {
  start: string;
  end: string;
}

interface TradeTotals {
  invoiced: Pence;
  credited: Pence;
  billed: Pence;
  documents: number;
}

/** Invoices, credit notes and bills dated in the year and live at its end, by contact. */
async function tradeByContact(db: Db, contactIds: string[], year: Year): Promise<Map<string, TradeTotals>> {
  const result = new Map<string, TradeTotals>();
  if (contactIds.length === 0) return result;
  const end = toLedgerDate(year.end);
  // As the aged reports read it: one voided after the year end was still live on it.
  const voidedLater = { status: "VOID" as const, journalEntry: { is: { reversedBy: { is: { date: { gt: end } } } } } };
  const where = {
    contactId: { in: contactIds },
    issueDate: { gte: toLedgerDate(year.start), lte: end },
    OR: [{ status: { notIn: ["DRAFT" as const, "VOID" as const] } }, voidedLater],
  };
  const select = { contactId: true, total: true };
  const [invoices, notes, bills] = await Promise.all([
    db.invoice.findMany({ where, select }),
    db.creditNote.findMany({ where, select }),
    db.bill.findMany({ where, select }),
  ]);
  const add = (rows: typeof invoices, key: "invoiced" | "credited" | "billed") => {
    for (const r of rows) {
      const totals = result.get(r.contactId) ?? { invoiced: 0, credited: 0, billed: 0, documents: 0 };
      totals[key] += toPence(r.total);
      totals.documents++;
      result.set(r.contactId, totals);
    }
  };
  add(invoices, "invoiced");
  add(notes, "credited");
  add(bills, "billed");
  return result;
}

/** The companies that matter to a year: connected during it, or with anything in the books for it. */
async function companiesInYear(db: Db, year: Year) {
  const [start, end] = [toLedgerDate(year.start), toLedgerDate(year.end)];
  const companies = await db.connectedCompany.findMany({
    orderBy: { name: "asc" },
    include: { documents: { where: { kind: "LOAN_AGREEMENT" }, select: { id: true }, take: 1 } },
  });
  if (companies.length === 0) return [];
  const [balances, opening, entries, trade] = await Promise.all([
    balancesByCompany(db, { asAt: end }),
    balancesByCompany(db, { asAt: new Date(start.getTime() - 24 * 60 * 60 * 1000) }),
    db.journalLine.groupBy({
      by: ["connectedCompanyId", "entryId"],
      where: { connectedCompanyId: { not: null }, entry: { status: "POSTED", date: { gte: start, lte: end } } },
    }),
    tradeByContact(db, companies.flatMap((c) => c.contactId ?? []), year),
  ]);
  const holds = (b?: CompanyBalances) => b !== undefined && (b.invested !== 0 || b.owedToUs !== 0 || b.owedByUs !== 0 || Boolean(b.foreign?.owedToUs || b.foreign?.owedByUs));
  return companies
    .map((company) => ({
      company,
      balances: balances.get(company.id) ?? NOTHING,
      entries: entries.filter((e) => e.connectedCompanyId === company.id).length,
      trade: company.contactId ? (trade.get(company.contactId) ?? { invoiced: 0, credited: 0, billed: 0, documents: 0 }) : null,
    }))
    .filter(({ company: c, balances: b, entries: n, trade: t }) => {
      if (holds(b) || holds(opening.get(c.id)) || n > 0 || (t?.documents ?? 0) > 0) return true;
      const during = (!c.connectedFrom || c.connectedFrom <= end) && (!c.connectedTo || c.connectedTo >= start);
      return during && !c.isArchived;
    });
}

/** What the year-end checklist needs to know about each. */
export async function loadConnectedFacts(db: Db, year: Year): Promise<ConnectedFact[]> {
  return (await companiesInYear(db, year)).map(({ company, balances, entries, trade }) => ({
    id: company.id,
    name: company.name,
    ...balances,
    agreementOnFile: company.documents.length > 0,
    entries,
    documents: trade?.documents ?? 0,
  }));
}

const TOTALS: [ConnectedRole, SterlingBalance][] = [
  ["INVESTMENT", "invested"],
  ["OWED_BY", "owedToUs"],
  ["OWED_TO", "owedByUs"],
];

/** The accountant's schedule for one financial year, and our own company as reports print it. */
export async function loadConnectedSchedule(db: Db, year: Year) {
  const end = toLedgerDate(year.end);
  const period = new URLSearchParams({ from: year.start, to: year.end });
  const [found, accounts, settings, debtors, creditors] = await Promise.all([
    companiesInYear(db, year),
    db.ledgerAccount.findMany({ where: { connectedRole: { not: null } }, select: { code: true, name: true, connectedRole: true } }),
    db.companySettings.findUnique({ where: { id: COMPANY_SETTINGS_ID } }),
    loadAgedDebtors(db, end),
    loadAgedCreditors(db, end),
  ]);
  const unpaid = (rows: { contactId: string; balance: Pence }[], contactId: string | null) =>
    rows.find((r) => r.contactId === contactId)?.balance ?? 0;
  const companies = await Promise.all(
    found.map(async ({ company: c, trade }): Promise<ScheduleCompany> => ({
      name: c.name,
      country: c.country,
      registrationNumber: c.registrationNumber,
      relationship: c.relationship,
      percentHeld: c.percentHeld?.toString() ?? null,
      connectedFrom: c.connectedFrom && ledgerDateKey(c.connectedFrom),
      connectedTo: c.connectedTo && ledgerDateKey(c.connectedTo),
      loanTerms: c.loanTerms,
      agreementOnFile: c.documents.length > 0,
      statement: (await loadConnectedStatement(db, c.id, period)).statement,
      trade: trade && {
        invoiced: trade.invoiced,
        credited: trade.credited,
        billed: trade.billed,
        unpaidByThem: unpaid(debtors.rows, c.contactId),
        unpaidByUs: unpaid(creditors.rows, c.contactId),
      },
    }))
  );
  const schedule: ConnectedSchedule = {
    year: { start: year.start, end: year.end },
    companies,
    totals: TOTALS.map(([role, key]) => {
      const account = accounts.find((a) => a.connectedRole === role)!;
      return { code: account.code, name: account.name, amount: totalOf(found.map((f) => f.balances), key) };
    }),
  };
  return { schedule, us: reportCompany(settings) };
}
