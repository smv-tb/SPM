import { toPence, type MoneyInput } from "@/lib/money";
import { toRate } from "@/lib/currency";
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
