import { prisma } from "@/lib/prisma";
import { MAX_PAGE_LIMIT, BUSINESS_TIME_ZONE } from "@/lib/constants";
import { calendarDateKey, ledgerDateKey, toLedgerDate } from "@/lib/accounting/dates";
import { NORMAL_BALANCE } from "@/lib/accounting/chart";
import { loadTrialBalance } from "@/lib/accounting/trial-balance-query";
import { loadProfitAndLossReport } from "@/lib/accounting/profit-and-loss-load";
import { loadBalanceSheet } from "@/lib/accounting/balance-sheet-query";
import { balanceSheetRows } from "@/lib/accounting/balance-sheet";
import { loadAccountLedger } from "@/lib/accounting/account-ledger-query";
import { loadAgedDebtors } from "@/lib/accounting/aged-debtors-query";
import { loadAgedCreditors } from "@/lib/accounting/aged-creditors-query";
import { previewVatReturn } from "@/lib/accounting/vat-returns";
import { FOREIGN_CURRENCIES, fromRate, isForeignCurrency } from "@/lib/currency";
import { offeredRates } from "@/lib/accounting/exchange-rates";
import { loadForeignBalances, loadRuns } from "@/lib/accounting/revaluation-query";
import { listConnectedCompanies } from "@/lib/accounting/connected-companies";
import { tryCatchTool, defineTool } from "../errors";

/**
 * Read-only reports from the books for the Hermes agent: thin wrappers over
 * the same query modules the report screens, CSVs and PDFs use, so the
 * numbers cannot differ. Amounts are integer pence, as in the web API.
 * Filing a VAT return stays with people: there is only a preview here.
 */

const PENCE_NOTE = "Amounts are integer pence (12550 is £125.50).";

/** For tools whose answers can also hold money that is not pounds. */
const FOREIGN_NOTE = "Foreign amounts are integer hundredths of the currency named beside them: never read one as pounds, and never add different currencies together. Rates are foreign units per £1.";

const CALENDAR_DATE = /^(\d{4}-\d{2}-\d{2})(T.*)?$/;

/** A ledger date from YYYY-MM-DD or the date part of an ISO timestamp; `fallback` when absent. */
export function ledgerDateArg(value: unknown, fallback: string): Date;
export function ledgerDateArg(value: unknown, fallback?: null): Date | null;
export function ledgerDateArg(value: unknown, fallback: string | null = null): Date | null {
  if (value === undefined || value === null || value === "") return fallback === null ? null : toLedgerDate(fallback);
  const text = String(value).trim();
  return toLedgerDate(CALENDAR_DATE.exec(text)?.[1] ?? text);
}

const today = () => calendarDateKey(new Date(), BUSINESS_TIME_ZONE);

/** The web report routes read their options from a query string; build the same one from tool arguments. */
function params(args: Record<string, unknown>, keys: string[]): URLSearchParams {
  const out = new URLSearchParams();
  for (const key of keys) {
    const value = args[key];
    if (value === undefined || value === null || value === "") continue;
    const text = String(value);
    out.set(key, CALENDAR_DATE.exec(text)?.[1] ?? text);
  }
  return out;
}

const DATE = { type: "string", description: "YYYY-MM-DD (the date part of an ISO timestamp is also accepted)" } as const;

export function registerBooksReportTools(
  handlers: Map<string, (args: Record<string, unknown>) => Promise<unknown>>
) {
  handlers.set("report_trial_balance", defineTool(
    `Trial balance as at a date (default today), from posted journals only; pass \`from\` for a period view. Same figures as the Trial balance screen. ${PENCE_NOTE}`,
    { type: "object", properties: { asAt: DATE, from: DATE, includeZero: { type: "boolean" } } },
    async (args) =>
      tryCatchTool(async () => {
        const asAt = ledgerDateArg(args.asAt, today());
        const from = ledgerDateArg(args.from);
        const trialBalance = await loadTrialBalance(prisma, asAt, { from, includeZero: args.includeZero === true });
        return { asAt: ledgerDateKey(asAt), from: from ? ledgerDateKey(from) : null, ...trialBalance };
      })
  ));

  handlers.set("report_profit_and_loss", defineTool(
    `Profit and loss for a period (default: the financial year so far), with an optional comparative period (compareFrom and compareTo, both or neither) and an optional projectId / phaseId filter. Returns each period's report and the laid-out rows the screen shows. ${PENCE_NOTE}`,
    {
      type: "object",
      properties: {
        from: DATE, to: DATE, compareFrom: DATE, compareTo: DATE,
        projectId: { type: "string" }, phaseId: { type: "string" }, includeZero: { type: "boolean" },
      },
    },
    async (args) =>
      tryCatchTool(async () => {
        const query = params(args, ["from", "to", "compareFrom", "compareTo", "projectId", "phaseId"]);
        const { reports, rows, projectId, phaseId } = await loadProfitAndLossReport(prisma, query, args.includeZero === true);
        return { projectId, phaseId, reports, rows };
      })
  ));

  handlers.set("report_balance_sheet", defineTool(
    `Balance sheet as at a date (default today), with an optional comparative date \`compare\`. Returns each sheet and the laid-out rows the screen shows. ${PENCE_NOTE}`,
    { type: "object", properties: { asAt: DATE, compare: DATE, includeZero: { type: "boolean" } } },
    async (args) =>
      tryCatchTool(async () => {
        const asAt = ledgerDateArg(args.asAt, today());
        const compare = ledgerDateArg(args.compare);
        const sheets = await Promise.all([asAt, ...(compare ? [compare] : [])].map((d) => loadBalanceSheet(prisma, d)));
        return { sheets, rows: balanceSheetRows(sheets, { includeZero: args.includeZero === true }) };
      })
  ));

  handlers.set("report_account_ledger", defineTool(
    `Every posted movement on one ledger account, with opening, closing and running balances — "why is this account this number?". Name the account by accountId or by its four-digit accountCode (see ledger_account_list). Rows are paged with limit (max 1000) and offset; openingBalance and closingBalance always describe the whole window. A row whose money moved in another currency also has currency, currencyAmount (signed like debit − credit) and exchangeRate; for a bank account held in one, \`foreign\` and each row's currencyBalance give the balances in that currency, as its statement shows them. ${PENCE_NOTE} ${FOREIGN_NOTE}`,
    {
      type: "object",
      properties: {
        accountId: { type: "string" }, accountCode: { type: "string" },
        from: DATE, to: DATE, limit: { type: "number" }, offset: { type: "number" },
      },
    },
    async (args) =>
      tryCatchTool(async () => {
        const account = args.accountId
          ? await prisma.ledgerAccount.findUnique({ where: { id: String(args.accountId) } })
          : args.accountCode !== undefined
            ? await prisma.ledgerAccount.findUnique({ where: { code: String(args.accountCode) } })
            : null;
        if (!args.accountId && args.accountCode === undefined) return { error: "accountId or accountCode is required" };
        if (!account) return { error: "Account not found" };
        const from = ledgerDateArg(args.from);
        const to = ledgerDateArg(args.to);
        const limit = Math.min(Math.max(Math.floor(Number(args.limit)) || MAX_PAGE_LIMIT, 1), 1000);
        const offset = Math.max(Math.floor(Number(args.offset)) || 0, 0);
        const page = await loadAccountLedger(prisma, { accountId: account.id, from, to, offset, limit });
        return {
          account: { id: account.id, code: account.code, name: account.name, type: account.type, normalBalance: NORMAL_BALANCE[account.type] },
          from: from ? ledgerDateKey(from) : null,
          to: to ? ledgerDateKey(to) : null,
          openingBalance: page.openingBalance,
          closingBalance: page.closingBalance,
          pageOpeningBalance: page.pageOpeningBalance,
          foreign: page.foreign,
          rows: page.rows.map((r) => ({ ...r, date: ledgerDateKey(r.date) })),
          offset: page.offset,
          limit: page.limit,
          total: page.total,
          truncated: page.truncated,
          nextOffset: page.nextOffset,
        };
      })
  ));

  handlers.set("report_foreign_balances", defineTool(
    `Every balance held in another currency at the end of a day (default today): bank accounts, and loans with connected companies agreed in one. \`foreign\` is the balance in its currency and \`sterling\` what the books hold it at, both debit positive, so money owed by the company is negative. \`restatements\` lists the closing rates already recorded for that day; empty means it has not been restated. Read only: a person restates balances in the app. ${PENCE_NOTE} ${FOREIGN_NOTE}`,
    { type: "object", properties: { asAt: DATE } },
    async (args) =>
      tryCatchTool(async () => {
        const asAt = ledgerDateArg(args.asAt, today());
        const [balances, runs] = await Promise.all([loadForeignBalances(prisma, asAt), loadRuns(prisma, asAt)]);
        return {
          asAt: ledgerDateKey(asAt),
          balances: balances.map((b) => ({
            accountId: b.accountId, accountCode: b.code, name: b.name, connectedCompanyId: b.connectedCompanyId ?? null,
            currency: b.currency, foreign: b.foreign, sterling: b.sterling,
          })),
          restatements: runs.map((r) => ({ currency: r.currency, exchangeRate: fromRate(r.rate), source: r.source, journal: r.entry })),
        };
      })
  ));

  handlers.set("exchange_rate_list", defineTool(
    "The exchange rates people have typed for one currency, newest first (at most 500), each with its date and source. They were right for their own day only: ask the person before using one for another. Rates are foreign units per £1.",
    {
      type: "object",
      properties: { currency: { type: "string", enum: [...FOREIGN_CURRENCIES] } },
      required: ["currency"],
    },
    async (args) =>
      tryCatchTool(async () => {
        if (!isForeignCurrency(args.currency)) return { error: `currency must be one of ${FOREIGN_CURRENCIES.join(", ")}` };
        return { currency: args.currency, rates: await offeredRates(prisma, args.currency) };
      })
  ));

  handlers.set("connected_company_list", defineTool(
    `Connected companies (ones we own, that own us, or that share our owner), each with what our shares in it cost (invested), what it owes us and what we owe it, from the posted ledger. Those are pounds; \`foreign\` repeats the two loan balances in the currency its loans are agreed in, and is null when that is sterling. Archived ones are left out unless includeArchived is true. ${PENCE_NOTE} ${FOREIGN_NOTE}`,
    { type: "object", properties: { includeArchived: { type: "boolean" } } },
    async (args) =>
      tryCatchTool(async () => {
        const companies = await listConnectedCompanies(prisma, { includeArchived: args.includeArchived === true });
        // Private notes stay in the app, as in contact_list.
        return { companies: companies.map((c) => Object.fromEntries(Object.entries(c).filter(([field]) => field !== "notes"))) };
      })
  ));

  handlers.set("report_aged_debtors", defineTool(
    `What each customer owed as at a date (default today), by how late it was, plus the trade debtors ledger balance and any difference from it. ${PENCE_NOTE}`,
    { type: "object", properties: { asAt: DATE } },
    async (args) => tryCatchTool(async () => loadAgedDebtors(prisma, ledgerDateArg(args.asAt, today())))
  ));

  handlers.set("report_aged_creditors", defineTool(
    `What the company owed each supplier as at a date (default today), by how late it was, plus the trade creditors ledger balance and any difference from it. ${PENCE_NOTE}`,
    { type: "object", properties: { asAt: DATE } },
    async (args) => tryCatchTool(async () => loadAgedCreditors(prisma, ledgerDateArg(args.asAt, today())))
  ));

  handlers.set("vat_return_preview", defineTool(
    `The VAT return for a period (from and to, both required) as it would be filed now, with its boxes and the lines behind them. Read only: filing a return is done by a person in the app, never through Hermes. ${PENCE_NOTE}`,
    { type: "object", properties: { from: DATE, to: DATE }, required: ["from", "to"] },
    async (args) =>
      tryCatchTool(async () => {
        if (!args.from || !args.to) return { error: "from and to are required (the period's first and last day)" };
        return previewVatReturn(prisma, ledgerDateArg(args.from, today()), ledgerDateArg(args.to, today()));
      })
  ));
}
