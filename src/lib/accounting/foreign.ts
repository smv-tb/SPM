import { toPence, type MoneyInput, type Pence } from "@/lib/money";
import { BASE_CURRENCY, toRate } from "@/lib/currency";
import type { ForeignAmount } from "./journal";

/** A journal line's three currency columns, as Prisma returns them. */
export interface ForeignColumns {
  currency: string | null;
  currencyAmount: MoneyInput | null;
  exchangeRate: MoneyInput | null;
}

/** Those columns as integers, or null for a sterling line. The three are set together (CHECK). */
export function readForeign(line: ForeignColumns): ForeignAmount | null {
  if (line.currency === null || line.currencyAmount === null || line.exchangeRate === null) return null;
  return { currency: line.currency, amount: toPence(line.currencyAmount), rate: toRate(line.exchangeRate) };
}

/**
 * What a ledger line moved on a bank account, in the account's own currency:
 * debit less credit in sterling, the foreign amount otherwise. This is what a
 * statement line is compared with. Every line on a foreign account has one
 * (trigger); a period-end revaluation has zero, because no money moved.
 */
export function amountIn(
  line: { debit: MoneyInput; credit: MoneyInput; currencyAmount: MoneyInput | null },
  currency: string
): Pence {
  return currency === BASE_CURRENCY ? toPence(line.debit) - toPence(line.credit) : toPence(line.currencyAmount ?? 0);
}
