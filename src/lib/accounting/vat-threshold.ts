/**
 * How close an unregistered company is to having to register for VAT.
 *
 * The rule (https://www.gov.uk/register-for-vat): register when taxable
 * turnover for the last 12 months goes over £90,000, or is expected to in the
 * next 30 days. Only the first can be read from the books.
 *
 * Taxable turnover is taken as what posted to INCOME accounts, less grant
 * income (outside the scope of VAT). Without VAT codes on an unregistered
 * company's documents, exempt and outside-scope income booked elsewhere is
 * counted too, so the figure errs high. Reverse-charge services bought from
 * abroad also count in law and are not included.
 */
import { formatPence } from "@/lib/money";
import { formatDate } from "@/lib/utils";

export const VAT_REGISTRATION_THRESHOLD_PENCE = 9_000_000;
/** Warn from 80% of the threshold: time to talk to the accountant. */
export const VAT_APPROACHING_PENCE = 7_200_000;

export type VatThresholdStatus = "ok" | "approaching" | "over";

export interface VatThreshold {
  status: VatThresholdStatus;
  turnoverPence: number;
  /** The 12 months counted, YYYY-MM-DD, both inclusive. */
  from: string;
  to: string;
  /** Set when the books start part-way through the window, so sales are missing. */
  booksStart: string | null;
}

/** The 12 months ending on `today` (YYYY-MM-DD). */
export function vatThresholdWindow(today: string): { from: string; to: string } {
  const [year, month, day] = today.split("-").map(Number);
  return { from: new Date(Date.UTC(year - 1, month - 1, day + 1)).toISOString().slice(0, 10), to: today };
}

export function vatThresholdStatus(turnoverPence: number): VatThresholdStatus {
  if (turnoverPence > VAT_REGISTRATION_THRESHOLD_PENCE) return "over";
  return turnoverPence >= VAT_APPROACHING_PENCE ? "approaching" : "ok";
}

export function vatThresholdNotice(t: VatThreshold): { title: string; detail: string } {
  const sales = formatPence(t.turnoverPence);
  const limit = formatPence(VAT_REGISTRATION_THRESHOLD_PENCE);
  const missing = t.booksStart
    ? ` The books start on ${formatDate(t.booksStart)}, so earlier sales are not counted.`
    : "";
  if (t.status === "over") {
    return {
      title: `Over the VAT registration threshold: ${sales} of sales in 12 months`,
      detail: `Register within 30 days of the end of the month you went over ${limit}. Check with your accountant.${missing}`,
    };
  }
  return {
    title:
      t.status === "approaching"
        ? `Nearing the VAT registration threshold: ${sales} of ${limit}`
        : `VAT registration: ${sales} of ${limit} sales in 12 months`,
    detail: `Sales less grants. Register sooner if you expect to pass ${limit} in the next 30 days.${missing}`,
  };
}
