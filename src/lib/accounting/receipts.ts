/**
 * Receipts — proof of expense — for journals that have no document of their
 * own: a card or bank line posted straight to a cost on the Reconcile screen,
 * or a manual journal. A bill's paperwork stays on the bill.
 *
 * Pure and Prisma-free, so the screens decide exactly as the service and the
 * missing-receipts list do. The `_add_journal_receipts` migration repeats the
 * essential rules (which journals take receipts, when one may be removed).
 * The file rules themselves (type from the bytes, 5 MB, safe names) are the
 * bill attachment ones in `bill-attachment.ts`.
 */

import { isBillAccount } from "./bill";

export const MAX_RECEIPTS_PER_JOURNAL = 10;

/** A wrong file can be taken off by whoever uploaded it within this long; after that it is evidence. */
export const RECEIPT_REMOVAL_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Journal source types that never need a receipt: a reversal undoes, an opening balance carries forward, an accrual is a cost not billed yet or one whose bill is already on file. */
export const NO_RECEIPT_SOURCES = ["REVERSAL", "OPENING_BALANCE", "REVALUATION", "ADJUSTMENT"] as const;

/** The document that posted a journal, if any; its paperwork lives there. */
export type JournalDocument = "invoice" | "credit note" | "customer payment" | "bill" | "supplier payment" | "share allotment";

/**
 * Whether a journal line is spending that needs proof: a debit to an expense,
 * or to an asset bought (equipment, prepayments) — the accounts a bill line
 * may use. Debtors, banks, cards, VAT and the rest are not purchases.
 */
export function lineNeedsReceipt(line: { debit: number; account: { code: string; type: string; connectedRole?: string | null } }): boolean {
  return line.debit > 0 && isBillAccount(line.account);
}

/**
 * Why a receipt cannot go on this journal, or null when it can. Mirrors
 * `journal_takes_receipts()` in the migration.
 */
export function receiptRefusal(entry: { sourceType: string; document: JournalDocument | null }): string | null {
  if (entry.sourceType === "REVERSAL") return "A reversal undoes another journal: it needs no receipt of its own";
  if (entry.document === "bill") return "This journal was posted by a supplier's bill: attach the document to the bill";
  if (entry.document) return `This journal was posted by a ${entry.document}: that document is its record`;
  return null;
}

/**
 * Whether a journal still lacks proof. Drafts are not spending yet; a reversed
 * journal or one that is a reversal or opening balance needs none; a bill's
 * journal is covered by the bill's attachments.
 */
export function journalMissingReceipt(entry: {
  status: string;
  sourceType: string;
  reversed: boolean;
  waived: boolean;
  receipts: number;
  /** For a bill's journal: how many files the bill holds. */
  billAttachments?: number | null;
  document: JournalDocument | null;
  lines: { debit: number; account: { code: string; type: string } }[];
}): boolean {
  if (entry.status !== "POSTED" || entry.reversed || entry.waived) return false;
  if ((NO_RECEIPT_SOURCES as readonly string[]).includes(entry.sourceType)) return false;
  if (!entry.lines.some(lineNeedsReceipt)) return false;
  if (entry.document === "bill") return (entry.billAttachments ?? 0) === 0;
  if (entry.document) return false;
  return entry.receipts === 0;
}

/**
 * Whether this person may take a receipt off: anything while the journal is a
 * draft; afterwards only their own upload, within the removal window.
 */
export function canRemoveReceipt(
  receipt: { uploadedById: string | null; createdAt: Date },
  journalStatus: string,
  userId: string | null,
  now: Date = new Date()
): boolean {
  return journalStatus === "DRAFT" || isOwnRecentUpload(receipt, userId, now);
}

/** Their own upload, still within the removal window. */
export function isOwnRecentUpload(
  file: { uploadedById: string | null; createdAt: Date },
  userId: string | null,
  now: Date = new Date()
): boolean {
  if (!userId || file.uploadedById !== userId) return false;
  return now.getTime() - file.createdAt.getTime() < RECEIPT_REMOVAL_WINDOW_MS;
}

/** Offered as one-click reasons for "No receipt needed"; any other wording may be typed. */
export const WAIVER_REASONS = [
  "Bank charge or interest: the statement is the record",
  "Payroll: payslips are kept with the payroll records",
  "Depreciation or adjustment: no document exists",
  "Receipt lost: the statement line is the only record",
] as const;

export const MAX_WAIVER_REASON = 300;

/** The reason as stored, or null when it is unusable. */
export function cleanWaiverReason(reason: string): string | null {
  const clean = reason.replace(/\s+/g, " ").trim();
  if (!clean || clean.length > MAX_WAIVER_REASON) return null;
  return clean;
}
