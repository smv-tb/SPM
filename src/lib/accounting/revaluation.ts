import { toSterling, type RateMicros } from "@/lib/currency";
import type { Pence } from "@/lib/money";
import type { JournalLineDraft } from "./journal";

/**
 * Restating balances held in another currency at a closing rate. Pure and
 * Prisma-free, so the screen shows exactly what the service will post.
 *
 * Only what differs from the books on the day is posted. A second run with
 * the same rate therefore posts nothing, and one after a corrected rate or a
 * late entry posts just the difference.
 */

export interface ForeignBalance {
  /** Tells apart balances on one ledger account, such as loans to two companies. */
  key: string;
  accountId: string;
  code: string;
  name: string;
  /** Set when it is a loan with a connected company. */
  connectedCompanyId?: string;
  currency: string;
  /** Integer minor units, a debit balance positive. */
  foreign: number;
  /** What the books hold it at. */
  sterling: Pence;
}

export interface RevaluedBalance extends ForeignBalance {
  rate: RateMicros;
  closing: Pence;
  /** Closing less held: positive is a gain, on money owned and owed alike. */
  difference: Pence;
}

/** Balances whose currency has no rate are left out; the caller decides whether that is allowed. */
export function revalue(balances: ForeignBalance[], rates: ReadonlyMap<string, RateMicros>): RevaluedBalance[] {
  return balances.flatMap((b) => {
    const rate = rates.get(b.currency);
    if (rate === undefined) return [];
    const closing = toSterling(b.foreign, rate);
    return [{ ...b, rate, closing, difference: closing - b.sterling }];
  });
}

/** Each balance against exchange gains and losses, pair by pair, so an account's own effect can be read off. */
export function revaluationLines(balances: RevaluedBalance[], exchangeAccountId: string): JournalLineDraft[] {
  return balances
    .filter((b) => b.difference !== 0)
    .flatMap((b) => {
      const size = Math.abs(b.difference);
      const gain = b.difference > 0;
      const description = `${b.code} ${b.name} at the closing rate`.slice(0, 300);
      return [
        {
          accountId: b.accountId,
          debit: gain ? size : 0,
          credit: gain ? 0 : size,
          description,
          // No money moved: the foreign balance stays where it is.
          foreign: { currency: b.currency, amount: 0, rate: b.rate },
          ...(b.connectedCompanyId ? { connectedCompanyId: b.connectedCompanyId } : {}),
        },
        { accountId: exchangeAccountId, debit: gain ? 0 : size, credit: gain ? size : 0, description },
      ];
    });
}
