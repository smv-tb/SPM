import type { ExchangeRate, Prisma } from "@prisma/client";
import { recordAudit, type AuditActor } from "@/lib/audit";
import { fromRate, toRate, type RateMicros } from "@/lib/currency";
import { ledgerDateKey } from "./dates";

/**
 * The only code that writes `ExchangeRate`: the rates people have typed, kept
 * so the next form can offer them. They are a convenience, not a source of
 * truth — each journal line holds the rate it was posted at.
 */

type Tx = Prisma.TransactionClient;

export interface RateOffer {
  currency: string;
  /** The day the rate is for, which may be before the day asked about. */
  date: string;
  rate: string;
  source: string;
}

/** The latest rate on or before a day, or null. The date goes with it so a stale one is visible. */
export async function latestRate(
  db: Pick<Tx, "exchangeRate">,
  currency: string,
  date: Date
): Promise<RateOffer | null> {
  const row = await db.exchangeRate.findFirst({
    where: { currency, date: { lte: date } },
    orderBy: { date: "desc" },
  });
  if (!row) return null;
  return { currency: row.currency, date: ledgerDateKey(row.date), rate: fromRate(toRate(row.rate)), source: row.source };
}

/** The rates used before, newest first, for a screen that posts lines of many dates. */
export async function offeredRates(db: Pick<Tx, "exchangeRate">, currency: string): Promise<RateOffer[]> {
  const rows = await db.exchangeRate.findMany({ where: { currency }, orderBy: { date: "desc" }, take: 500 });
  return rows.map(auditable);
}

const auditable = (row: ExchangeRate) => ({
  currency: row.currency,
  date: ledgerDateKey(row.date),
  rate: fromRate(toRate(row.rate)),
  source: row.source,
});

/** Remembers a rate for its day. A later one for the same day replaces it, and the audit log keeps both. */
export async function rememberRate(
  tx: Tx,
  input: { currency: string; date: Date; rate: RateMicros; source: string },
  actor: AuditActor
): Promise<void> {
  const where = { currency_date: { currency: input.currency, date: input.date } };
  const before = await tx.exchangeRate.findUnique({ where });
  const rate = fromRate(input.rate);
  if (before && fromRate(toRate(before.rate)) === rate && before.source === input.source) return;

  const createdById = actor.type === "USER" ? actor.id : null;
  const after = await tx.exchangeRate.upsert({
    where,
    create: { currency: input.currency, date: input.date, rate, source: input.source, createdById },
    update: { rate, source: input.source, createdById },
  });
  await recordAudit(tx, {
    actor,
    action: before ? "exchange_rate.update" : "exchange_rate.create",
    entityType: "ExchangeRate",
    entityId: after.id,
    ...(before ? { before: auditable(before) } : {}),
    after: auditable(after),
  });
}
