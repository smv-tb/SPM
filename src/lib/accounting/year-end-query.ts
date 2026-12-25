import { Prisma } from "@prisma/client";
import { BUSINESS_TIME_ZONE } from "@/lib/constants";
import { sumPence, toPence, type Pence } from "@/lib/money";
import { SYSTEM_ACCOUNT_CODES } from "./chart";
import { COMPANY_SETTINGS_ID } from "./posting";
import { calendarDateKey, financialYearContaining, ledgerDateKey, toLedgerDate } from "./dates";
import { AccountingError } from "./errors";
import { loadTrialBalance } from "./trial-balance-query";
import { loadBankReconciliation } from "./bank-reconciliation-query";
import { loadAgedDebtors } from "./aged-debtors-query";
import { loadAgedCreditors } from "./aged-creditors-query";
import { loadVatReturnContext } from "./vat-returns";
import { loadForeignBalances, loadRuns } from "./revaluation-query";
import { loadConnectedFacts } from "./connected-schedule-query";
import {
  buildChecklist,
  yearEndChecks,
  yearsToList,
  type Acknowledgement,
  type Checklist,
  type YearEndFacts,
} from "./year-end";

/** The client or a transaction: reads run in parallel, so outside a transaction where possible. */
type Db = Prisma.TransactionClient;

export interface YearKey {
  start: string;
  end: string;
}

export interface YearSummary extends YearKey {
  status: "OPEN" | "CLOSED";
  closedAt: string | null;
  ended: boolean;
}

/** Corporation tax owed, by code (not a system account; looked up as the chart has it). */
const CORPORATION_TAX_CODE = "2220";

/** The source id each year-end posting uses (PHASE-9-PLAN.md), so a run is found again. */
export const depreciationSourceId = (yearEnd: string) => `depreciation:${yearEnd}`;
export const grantReleaseSourceId = (fundingRecordId: string, yearEnd: string) => `grant-release:${fundingRecordId}:${yearEnd}`;

async function yearStart(db: Db) {
  const settings = await db.companySettings.findUnique({
    where: { id: COMPANY_SETTINGS_ID },
    select: { yearStartMonth: true, yearStartDay: true },
  });
  return { month: settings?.yearStartMonth ?? 4, day: settings?.yearStartDay ?? 1 };
}

/** What the journal form needs to offer an accrual or prepayment. */
export async function loadBooksYear(db: Db) {
  const settings = await db.companySettings.findUnique({ where: { id: COMPANY_SETTINGS_ID }, select: { lockDate: true } });
  return { start: await yearStart(db), lockDate: settings?.lockDate ? ledgerDateKey(settings.lockDate) : null };
}

function toKey(y: { start: Date; end: Date }): YearKey {
  return { start: ledgerDateKey(y.start), end: ledgerDateKey(y.end) };
}

/**
 * The financial year ending on `end`, worked out from the settings. Refuses a
 * date that is not a year end, so a URL cannot invent a year.
 */
export async function resolveYear(db: Db, end: string): Promise<YearKey> {
  const { month, day } = await yearStart(db);
  const year = toKey(financialYearContaining(toLedgerDate(end), month, day));
  if (year.end !== end) {
    throw new AccountingError("NOT_A_YEAR_END", `${end} is not the last day of a financial year`, 404);
  }
  return year;
}

/** Every year the books cover, newest first, with its stored status. */
export async function listFinancialYears(db: Db, today = calendarDateKey(new Date(), BUSINESS_TIME_ZONE)): Promise<YearSummary[]> {
  const { month, day } = await yearStart(db);
  const [first, opening, stored] = await Promise.all([
    db.journalEntry.findFirst({ where: { status: "POSTED" }, orderBy: { date: "asc" }, select: { date: true } }),
    db.journalEntry.aggregate({ where: { status: "POSTED", sourceType: "OPENING_BALANCE" }, _max: { date: true } }),
    db.financialYear.findMany({ select: { end: true, status: true, closedAt: true } }),
  ]);
  const containing = (date: Date | string) => toKey(financialYearContaining(toLedgerDate(date), month, day));
  const years = yearsToList(
    first ? containing(first.date) : null,
    containing(today),
    (y) => containing(addDay(y.end)),
    opening._max.date ? ledgerDateKey(opening._max.date) : null
  );
  const byEnd = new Map(stored.map((s) => [ledgerDateKey(s.end), s]));
  return years.map((y) => {
    const s = byEnd.get(y.end);
    return {
      ...y,
      status: s?.status ?? "OPEN",
      closedAt: s?.closedAt?.toISOString() ?? null,
      ended: today > y.end,
    };
  });
}

function addDay(key: string): string {
  const d = toLedgerDate(key);
  return ledgerDateKey(new Date(d.getTime() + 24 * 60 * 60 * 1000));
}

async function netByCode(db: Db, code: string, end: Date): Promise<Pence> {
  const sums = await db.journalLine.aggregate({
    where: { account: { code }, entry: { status: "POSTED", date: { lte: end } } },
    _sum: { debit: true, credit: true },
  });
  return sumPence([toPence(sums._sum.debit ?? 0), -toPence(sums._sum.credit ?? 0)]);
}

/** A posted journal with this source that has not been reversed. */
async function livePosting(db: Db, sourceType: "DEPRECIATION" | "GRANT_RELEASE", sourceId: string): Promise<boolean> {
  const found = await db.journalEntry.findFirst({
    where: { sourceType, sourceId, status: "POSTED", reversedBy: { is: null } },
    select: { id: true },
  });
  return found !== null;
}

/** Everything the checklist rules read, as at the year end. */
export async function loadYearEndFacts(
  db: Db,
  year: YearKey,
  today = calendarDateKey(new Date(), BUSINESS_TIME_ZONE)
): Promise<YearEndFacts> {
  const start = toLedgerDate(year.start);
  const end = toLedgerDate(year.end);
  const inYear = { gte: start, lte: end };

  const [tb, banks, drafts, suspense, openingAdjustments, debtors, creditors, assets, schedules, tax, vat, connected, foreign, runs] = await Promise.all([
    loadTrialBalance(db, end),
    db.bankAccount.findMany({ where: { isArchived: false }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    Promise.all([
      db.journalEntry.count({ where: { status: "DRAFT", date: inYear } }),
      db.invoice.count({ where: { status: "DRAFT", issueDate: inYear } }),
      db.creditNote.count({ where: { status: "DRAFT", issueDate: inYear } }),
      db.bill.count({ where: { status: "DRAFT", issueDate: inYear } }),
    ]),
    netByCode(db, SYSTEM_ACCOUNT_CODES.SUSPENSE, end),
    netByCode(db, SYSTEM_ACCOUNT_CODES.OPENING_BALANCE_ADJUSTMENTS, end),
    loadAgedDebtors(db, end),
    loadAgedCreditors(db, end),
    db.fixedAsset.count({
      where: { isArchived: false, acquiredOn: { lte: end }, OR: [{ disposedOn: null }, { disposedOn: { gte: start } }] },
    }),
    db.grantReleaseSchedule.findMany({
      where: { startsOn: { lte: end }, endsOn: { gte: start } },
      select: { fundingRecordId: true, fundingRecord: { select: { fundName: true, source: true } } },
    }),
    db.journalLine.findFirst({
      where: { account: { code: CORPORATION_TAX_CODE }, credit: { gt: 0 }, entry: { status: "POSTED", date: inYear } },
      select: { id: true },
    }),
    loadVatReturnContext(db),
    loadConnectedFacts(db, year),
    loadForeignBalances(db, end),
    loadRuns(db, end),
  ]);

  const recs = await Promise.all(banks.map((b) => loadBankReconciliation(db, b.id, end)));
  const bankAccounts = banks
    .map((b, i) => ({ b, r: recs[i] }))
    // An account with nothing in the books or on a statement by the year end was opened after it.
    .filter(({ r }) => r.booksBalance !== 0 || r.lastLineDate !== null || r.notOnStatement.length > 0)
    .map(({ b, r }) => ({
      id: b.id,
      name: b.name,
      currency: r.currency,
      status: r.status,
      difference: r.difference,
      notInBooks: r.notInBooks.length,
      lastLineDate: r.lastLineDate,
    }));

  const [depreciationPosted, released] = await Promise.all([
    assets > 0 ? livePosting(db, "DEPRECIATION", depreciationSourceId(year.end)) : Promise.resolve(false),
    Promise.all(schedules.map((s) => livePosting(db, "GRANT_RELEASE", grantReleaseSourceId(s.fundingRecordId, year.end)))),
  ]);

  return {
    year,
    today,
    trialBalance: { balanced: tb.balanced, totalDebit: tb.totalDebit, totalCredit: tb.totalCredit },
    bankAccounts,
    foreignBalances: foreign.map((b) => ({
      name: b.name,
      currency: b.currency,
      foreign: b.foreign,
      sterling: b.sterling,
      rate: runs.find((r) => r.currency === b.currency)?.rate ?? null,
    })),
    drafts: { journals: drafts[0], invoices: drafts[1], creditNotes: drafts[2], bills: drafts[3] },
    suspense,
    openingAdjustments,
    debtors: { aged: debtors.totals.balance, ledger: debtors.ledgerBalance },
    creditors: { aged: creditors.totals.balance, ledger: creditors.ledgerBalance },
    fixedAssetsInYear: assets,
    depreciationPosted,
    grantsInYear: schedules.length,
    grantsUnreleased: schedules
      .filter((_, i) => !released[i])
      .map((s) => ({ fundingRecordId: s.fundingRecordId, name: `${s.fundingRecord.fundName} (${s.fundingRecord.source})` })),
    corporationTaxPosted: tax !== null,
    vat: { registered: vat.vatRegistered, filedTo: vat.filedTo },
    debtorsOver90: debtors.rows.filter((r) => r.over90 > 0).map((r) => ({ contactName: r.contactName, amount: r.over90 })),
    connected,
  };
}

export interface YearEndView extends YearSummary {
  checklist: Checklist;
}

export async function loadAcknowledgements(db: Db, yearEnd: string): Promise<Acknowledgement[]> {
  const year = await db.financialYear.findUnique({
    where: { end: toLedgerDate(yearEnd) },
    select: {
      acknowledgements: { select: { checkKey: true, note: true, detail: true, acknowledgedByName: true, updatedAt: true } },
    },
  });
  return (year?.acknowledgements ?? []).map((a) => ({
    checkKey: a.checkKey,
    note: a.note,
    detail: a.detail,
    byName: a.acknowledgedByName,
    at: a.updatedAt.toISOString(),
  }));
}

/** One year's checklist, worked out now and joined to its acknowledgements. */
export async function loadYearEnd(db: Db, end: string, today = calendarDateKey(new Date(), BUSINESS_TIME_ZONE)): Promise<YearEndView> {
  const year = await resolveYear(db, end);
  const [facts, acknowledgements, stored] = await Promise.all([
    loadYearEndFacts(db, year, today),
    loadAcknowledgements(db, year.end),
    db.financialYear.findUnique({ where: { end: toLedgerDate(year.end) }, select: { status: true, closedAt: true } }),
  ]);
  return {
    ...year,
    status: stored?.status ?? "OPEN",
    closedAt: stored?.closedAt?.toISOString() ?? null,
    ended: today > year.end,
    checklist: buildChecklist(yearEndChecks(facts), acknowledgements),
  };
}
