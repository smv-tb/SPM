/** Helpers shared by the books wire-format modules. */
import { toPence, type Pence } from "@/lib/money";

export type Money = { toFixed(): string } | string | number;

/** The exact decimal as stored: "0.5", not 0.5 through a float. */
export function exactQuantity(quantity: Money): string {
  return typeof quantity === "object" ? quantity.toFixed() : String(quantity);
}

export interface AllocationRow {
  id?: string;
  amount: Money;
  date?: Date;
  /** Set once a void released it: shown as history, never counted. */
  releasedOn?: Date | null;
  creditNote?: { id: string; number: string | null } | null;
  invoice?: { id: string; number: string | null } | null;
  refund?: { id: string; date: Date } | null;
}

/** Only allocations still in force count; released ones are history. */
export const sumAllocations = (rows: AllocationRow[] | undefined): Pence =>
  (rows ?? []).reduce((sum, row) => (row.releasedOn ? sum : sum + toPence(row.amount)), 0);
