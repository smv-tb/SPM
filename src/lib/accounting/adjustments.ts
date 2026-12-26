import { CODE_RANGES, SYSTEM_ACCOUNT_CODES } from "./chart";
import { financialYearContaining, isOnOrBeforeLockDate, ledgerDateKey, toLedgerDate } from "./dates";
import type { JournalProblem } from "./errors";
import type { AccountRef, JournalLineDraft } from "./journal";
import { isBankAccountCode } from "./payment";

/**
 * Accruals and prepayments (Phase 9.2): a journal of source type ADJUSTMENT is
 * dated the last day of a financial year, and `postJournal` posts its reversal
 * dated the next day in the same transaction. Pure, so the form uses it too.
 *
 * Only a year end will do: one dated mid-year would still be there when the
 * real bill arrived, counting the cost twice in the year's accounts.
 */

export interface YearStart {
  month: number;
  day: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function isYearEnd(date: Date, start: YearStart): boolean {
  return ledgerDateKey(financialYearContaining(date, start.month, start.day).end) === ledgerDateKey(date);
}

/** The first day of the next year, for a journal dated on a year end. */
export function adjustmentReversalDate(date: Date): Date {
  return new Date(toLedgerDate(date).getTime() + DAY_MS);
}

/** The year most likely being adjusted: the last one to end, or the current one once that is locked. */
export function suggestedYearEnd(today: string, start: YearStart, lockDate: string | null): string {
  const current = financialYearContaining(toLedgerDate(today), start.month, start.day);
  const previous = new Date(current.start.getTime() - DAY_MS);
  const locked = isOnOrBeforeLockDate(previous, lockDate ? toLedgerDate(lockDate) : null);
  return ledgerDateKey(locked ? current.end : previous);
}

/** Corporation tax: owed until it is paid, not until the next morning. */
const CORPORATION_TAX_CODE = "2220";

/** Why this account cannot be on a journal that undoes itself the next day, or null. */
function accountRefusal(account: AccountRef): string | null {
  const name = `${account.code} ${account.name}`;
  if (account.isBank || isBankAccountCode(account.code)) {
    return `${name} is money that moved: an accrual or prepayment moves none`;
  }
  if (account.code === SYSTEM_ACCOUNT_CODES.VAT) {
    return `${name} is claimed from bills and invoices: the reversal would claim the VAT and take it back before either exists`;
  }
  if (account.code === SYSTEM_ACCOUNT_CODES.TRADE_DEBTORS || account.code === SYSTEM_ACCOUNT_CODES.TRADE_CREDITORS) {
    return `${name} is kept by invoices and bills: use an accruals or prepayments account`;
  }
  if (account.code === CORPORATION_TAX_CODE) {
    return `${name} stays owed until it is paid: post it as an ordinary journal`;
  }
  if (account.code === SYSTEM_ACCOUNT_CODES.SUSPENSE) {
    return `${name} holds what is not yet classified: an accrual or prepayment would leave it there`;
  }
  const code = Number(account.code);
  if (code >= CODE_RANGES.EQUITY[0] && code <= CODE_RANGES.EQUITY[1]) {
    return `${name} is capital, not a cost or income: an accrual or prepayment has nothing to reverse`;
  }
  if (account.perCompany || account.holdsLoans) {
    return `${name} is a balance with a connected company: post it as an ordinary journal`;
  }
  return null;
}

/** What stops an auto-reversing journal posting, on top of the rules for any journal. */
export function adjustmentProblems(
  journal: { date: Date; lines: Pick<JournalLineDraft, "accountId" | "vatCode">[] },
  ctx: { yearStart: YearStart; accounts: ReadonlyMap<string, AccountRef> }
): JournalProblem[] {
  const problems: JournalProblem[] = [];
  if (!isYearEnd(journal.date, ctx.yearStart)) {
    const { end } = financialYearContaining(journal.date, ctx.yearStart.month, ctx.yearStart.day);
    problems.push({
      code: "NOT_YEAR_END",
      message: `An auto-reversing journal is dated the last day of a financial year, such as ${ledgerDateKey(end)}`,
    });
  }
  journal.lines.forEach((l, i) => {
    const account = ctx.accounts.get(l.accountId);
    const message = account && accountRefusal(account);
    if (message) problems.push({ code: "NOT_ADJUSTABLE", message, line: i + 1 });
    else if (l.vatCode) {
      problems.push({
        code: "NOT_ADJUSTABLE",
        message: `VAT code ${l.vatCode} would be claimed by this journal and unclaimed by its reversal, before a bill or invoice exists`,
        line: i + 1,
      });
    }
  });
  return problems;
}
