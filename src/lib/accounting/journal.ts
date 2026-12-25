import { formatPence, sumPence, type Pence } from "@/lib/money";
import { formatMoney, formatRate, isForeignCurrency, toSterling, type RateMicros } from "@/lib/currency";
import { isOnOrBeforeLockDate, ledgerDateKey } from "./dates";
import { AccountingError, type JournalProblem } from "./errors";

/**
 * Journal rules as pure functions. The posting service runs these before
 * writing, and database triggers repeat the essential ones (balance,
 * immutability, lock date) as a backstop.
 */

/** What a line was in the currency it moved in. Debit and credit stay sterling. */
export interface ForeignAmount {
  currency: string;
  /** Integer minor units, signed like debit − credit. */
  amount: number;
  /** Foreign units per £1, in millionths. */
  rate: RateMicros;
}

export interface JournalLineDraft {
  accountId: string;
  debit: Pence;
  credit: Pence;
  description?: string | null;
  projectId?: string | null;
  phaseId?: string | null;
  milestoneId?: string | null;
  /** Set by document postings so the VAT return can read the ledger. */
  vatCode?: string | null;
  /** Absent on an ordinary sterling line. */
  foreign?: ForeignAmount | null;
  /** The connected company it was with. */
  connectedCompanyId?: string | null;
}

export interface AccountRef {
  id: string;
  code: string;
  name: string;
  isArchived: boolean;
  /** Set when this is a bank account kept in another currency. */
  currency?: string | null;
  /** A bank account or card. */
  isBank?: boolean;
  /** One of the accounts for connected companies: each line must say which. */
  perCompany?: boolean;
  /** One of those two for loans, which are in the currency agreed with the company. */
  holdsLoans?: boolean;
}

export interface JournalValidationContext {
  lockDate: Date | null;
  accounts: ReadonlyMap<string, AccountRef>;
  /**
   * Drafts are work in progress: they may be unbalanced, short of lines, or
   * dated in a locked period (the lock is checked again when posting). Line
   * shape and accounts are still checked so a draft can never hold nonsense.
   */
  mode: "draft" | "post";
  /**
   * A period-end revaluation, or a reversal of one: its lines move sterling
   * while the foreign amount is zero. Nowhere else may an amount be zero.
   */
  revaluation?: boolean;
}

export function journalTotals(lines: Pick<JournalLineDraft, "debit" | "credit">[]) {
  const debit = sumPence(lines.map((l) => l.debit));
  const credit = sumPence(lines.map((l) => l.credit));
  return { debit, credit, difference: debit - credit };
}

export function validateJournal(
  journal: { date: Date; lines: JournalLineDraft[] },
  ctx: JournalValidationContext
): JournalProblem[] {
  const problems: JournalProblem[] = [];
  const posting = ctx.mode === "post";
  let amountsUsable = true;

  if (posting && isOnOrBeforeLockDate(journal.date, ctx.lockDate)) {
    problems.push({
      code: "LOCKED_PERIOD",
      message: `The books are locked up to ${ledgerDateKey(ctx.lockDate!)}; date the journal after that`,
    });
  }

  if (posting && journal.lines.length < 2) {
    problems.push({ code: "TOO_FEW_LINES", message: "A journal needs at least two lines" });
  }

  journal.lines.forEach((l, i) => {
    const line = i + 1;
    if (!Number.isSafeInteger(l.debit) || !Number.isSafeInteger(l.credit)) {
      amountsUsable = false;
      problems.push({ code: "INVALID_AMOUNT", message: "Amounts must be whole pence", line });
    } else if (l.debit < 0 || l.credit < 0) {
      amountsUsable = false;
      problems.push({ code: "NEGATIVE_AMOUNT", message: "Amounts cannot be negative — use the other column", line });
    } else if (l.debit > 0 && l.credit > 0) {
      problems.push({ code: "BOTH_SIDES", message: "A line is either a debit or a credit, not both", line });
    } else if (l.debit === 0 && l.credit === 0) {
      problems.push({ code: "ZERO_LINE", message: "Line has no amount", line });
    }

    if (l.foreign && amountsUsable) {
      const problem = foreignProblem(l.foreign, l.debit - l.credit, ctx.revaluation ?? false);
      if (problem) problems.push({ ...problem, line });
    }

    const account = ctx.accounts.get(l.accountId);
    if (!account) {
      problems.push({ code: "UNKNOWN_ACCOUNT", message: "Account does not exist", line });
    } else if (account.currency && l.foreign?.currency !== account.currency) {
      problems.push({
        code: "ACCOUNT_CURRENCY",
        message: `${account.code} ${account.name} is kept in ${account.currency}: give the amount in ${account.currency} and the exchange rate`,
        line,
      });
    } else if (account.perCompany && !l.connectedCompanyId) {
      problems.push({
        code: "COMPANY_NEEDED",
        message: `Say which connected company this is with: ${account.code} ${account.name} is kept company by company`,
        line,
      });
    } else if (account.isArchived) {
      problems.push({
        code: "ARCHIVED_ACCOUNT",
        message: `${account.code} ${account.name} is archived`,
        line,
      });
    }
  });

  if (posting && amountsUsable) {
    const { debit, credit } = journalTotals(journal.lines);
    if (debit !== credit) {
      problems.push({
        code: "UNBALANCED",
        message: `Debits (${formatPence(debit)}) must equal credits (${formatPence(credit)})`,
      });
    }
  }

  return problems;
}

/**
 * Whether a line's foreign amount explains its sterling one. A penny either
 * way is allowed: converting several lines one by one can leave a journal a
 * penny out, and someone has to be able to put that penny somewhere. A rate holds
 * six decimal places, so one worked out from a large transfer's real figures can
 * miss them by half its last place; that much is allowed on top.
 */
function foreignProblem(foreign: ForeignAmount, sterling: Pence, revaluation: boolean): Omit<JournalProblem, "line"> | null {
  const { currency, amount, rate } = foreign;
  if (!isForeignCurrency(currency)) {
    return { code: "UNSUPPORTED_CURRENCY", message: `${currency} is not a currency the books can record` };
  }
  if (!Number.isSafeInteger(rate) || rate <= 0) {
    return { code: "INVALID_RATE", message: "The exchange rate must be more than zero" };
  }
  if (revaluation && amount === 0) return null;
  if (!Number.isSafeInteger(amount) || amount === 0) {
    return { code: "INVALID_AMOUNT", message: `Give the amount in ${currency}` };
  }
  const expected = toSterling(amount, rate);
  const allowed = 1 + Math.floor(Math.abs(sterling) / (2 * rate));
  if (Math.sign(amount) !== Math.sign(sterling) || Math.abs(expected - sterling) > allowed) {
    return {
      code: "RATE_MISMATCH",
      message:
        `${formatMoney(Math.abs(amount), currency)} at ${formatRate(rate, currency)} is ` +
        `${formatPence(Math.abs(expected))}, not ${formatPence(Math.abs(sterling))}`,
    };
  }
  return null;
}

/**
 * The number a posting should take.
 *
 * Normally that is the counter, but it must never be a number that already
 * exists: rows can arrive from outside the posting service — an opening-balance
 * import, a data migration, a restored backup — leaving the counter behind the
 * ledger. Taking the highest existing number into account keeps the sequence
 * gapless *and* collision-free; the caller writes the counter back afterwards.
 */
export function allocateJournalNumber(counter: number, highestExisting: number | null): number {
  const next = Math.max(counter, (highestExisting ?? 0) + 1);
  if (!Number.isSafeInteger(next) || next < 1) {
    throw new AccountingError("INVALID_NUMBER", "Journal numbering is out of range", 500);
  }
  return next;
}

/** The mirror image of a journal: every debit becomes a credit and vice versa. */
export function reverseLines<T extends Pick<JournalLineDraft, "debit" | "credit" | "foreign">>(lines: T[]): T[] {
  return lines.map((l) => ({
    ...l,
    debit: l.credit,
    credit: l.debit,
    // At the original rate: a reversal undoes the entry, it is not a new exchange.
    ...(l.foreign ? { foreign: { ...l.foreign, amount: 0 - l.foreign.amount } } : {}),
  }));
}
