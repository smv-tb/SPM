import type { Prisma } from "@prisma/client";
import { recordAudit, type AuditActor } from "@/lib/audit";
import { fromRate, type RateMicros } from "@/lib/currency";
import { SYSTEM_ACCOUNT_CODES } from "./chart";
import { ledgerDateKey, isOnOrBeforeLockDate, toLedgerDate } from "./dates";
import { AccountingError } from "./errors";
import { rememberRate } from "./exchange-rates";
import { COMPANY_SETTINGS_ID, postNewJournal, reverseJournal } from "./posting";
import { revalue, revaluationLines, type RevaluedBalance } from "./revaluation";
import { loadForeignBalances, loadRuns } from "./revaluation-query";

/** The only code that writes `CurrencyRevaluation`: period-end restatement of foreign balances. */

type Tx = Prisma.TransactionClient;

export interface RevaluationInput {
  date: Date;
  rates: { currency: string; rate: RateMicros; source: string }[];
}

export interface RevaluationResult {
  /** Null when the balances were already at those rates. */
  journal: { id: string; number: number | null } | null;
  reversal: { id: string; number: number | null } | null;
  balances: RevaluedBalance[];
}

/** Exchange gains and losses: 8100, or the next free code where that was already someone's own account. */
export async function exchangeAccount(db: Pick<Tx, "ledgerAccount">) {
  const account = await db.ledgerAccount.findFirst({
    where: { isSystem: true, code: { gte: SYSTEM_ACCOUNT_CODES.EXCHANGE_DIFFERENCES, lte: "8199" } },
    orderBy: { code: "asc" },
    select: { id: true, code: true, name: true },
  });
  if (!account) throw new AccountingError("NO_EXCHANGE_ACCOUNT", "The chart has no account for exchange gains and losses", 500);
  return account;
}

/**
 * Restates every foreign balance at the day's closing rate and reverses it the
 * next day, so settlements afterwards still compare with the original rate.
 */
export async function postRevaluation(tx: Tx, input: RevaluationInput, actor: AuditActor, today: string): Promise<RevaluationResult> {
  const day = ledgerDateKey(input.date);
  if (day > today) {
    throw new AccountingError("INVALID_DATE", "The closing rate for a day in the future is not known yet", 422);
  }

  // Holds off every other posting until this commits, so two runs at once
  // cannot both post the same difference.
  const [settings] = await tx.$queryRaw<{ lockDate: Date | null }[]>`
    SELECT "lockDate" FROM "company_settings" WHERE "id" = ${COMPANY_SETTINGS_ID} FOR UPDATE
  `;
  if (isOnOrBeforeLockDate(input.date, settings?.lockDate ?? null)) {
    throw new AccountingError("LOCKED_PERIOD", `The books are locked up to ${ledgerDateKey(settings.lockDate!)}`, 422);
  }

  const held = await loadForeignBalances(tx, input.date);
  if (held.length === 0) {
    throw new AccountingError("NOTHING_TO_REVALUE", `No balance is held in another currency at ${day}`, 409);
  }
  const currencies = new Set(held.map((b) => b.currency));
  const rates = new Map(input.rates.map((r) => [r.currency, r.rate]));
  const missing = [...currencies].filter((c) => !rates.has(c));
  if (missing.length > 0) {
    throw new AccountingError("RATE_NEEDED", `Give the closing rate for ${missing.join(", ")}`, 422);
  }
  const unused = [...rates.keys()].filter((c) => !currencies.has(c));
  if (unused.length > 0) {
    throw new AccountingError("NOT_HELD", `No balance is held in ${unused.join(", ")} at ${day}`, 422);
  }

  const balances = revalue(held, rates);
  const lines = revaluationLines(balances, (await exchangeAccount(tx)).id);
  let journal = null;
  let reversal = null;
  if (lines.length > 0) {
    const uk = day.split("-").reverse().join("/");
    journal = await postNewJournal(
      tx,
      { date: input.date, memo: `Foreign balances at the closing rate, ${uk}`, lines, sourceType: "REVALUATION" },
      actor
    );
    reversal = await reverseJournal(
      tx,
      journal.id,
      {
        date: toLedgerDate(new Date(input.date.getTime() + 24 * 60 * 60 * 1000)),
        memo: `Reversal of the closing rate adjustment, ${uk}`,
      },
      actor
    );
  }

  const before = await loadRuns(tx, input.date);
  const posted = new Set(balances.filter((b) => b.difference !== 0).map((b) => b.currency));
  for (const { currency, rate, source } of input.rates) {
    const last = before.find((r) => r.currency === currency);
    // The same rate again, with nothing to post, has nothing to add.
    if (!posted.has(currency) && last && last.rate === rate && last.source === source) continue;
    const row = await tx.currencyRevaluation.create({
      data: {
        date: input.date,
        currency,
        rate: fromRate(rate),
        source,
        entryId: posted.has(currency) ? journal!.id : null,
        createdById: actor.type === "USER" ? actor.id : null,
      },
    });
    await recordAudit(tx, {
      actor,
      action: "books.revalue",
      entityType: "CurrencyRevaluation",
      entityId: row.id,
      after: { date: day, currency, rate: fromRate(rate), source, entryId: row.entryId },
    });
    await rememberRate(tx, { currency, date: input.date, rate, source }, actor);
  }

  const ref = (j: { id: string; number: number | null } | null) => (j ? { id: j.id, number: j.number } : null);
  return { journal: ref(journal), reversal: ref(reversal), balances };
}
