import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { recordAudit, type AuditActor } from "@/lib/audit";
import { AccountingError } from "./errors";
import { MAX_ATTACHMENT_BYTES, cleanAttachmentName, sniffAttachmentType } from "./bill-attachment";
import { userId } from "./invoices";
import {
  MAX_RECEIPTS_PER_JOURNAL,
  canRemoveReceipt,
  cleanWaiverReason,
  receiptRefusal,
  type JournalDocument,
} from "./receipts";

/**
 * The only code that writes `JournalAttachment` and `ReceiptWaiver`. Takes the
 * caller's transaction so the change and its audit row commit together. The
 * rules are in `receipts.ts`; the migration repeats them as triggers.
 */

type Tx = Prisma.TransactionClient;

/** Receipt metadata only: the bytes never go into an audit row, a list or a response. */
export const receiptMeta = {
  id: true,
  fileName: true,
  contentType: true,
  size: true,
  sha256: true,
  uploadedById: true,
  createdAt: true,
} satisfies Prisma.JournalAttachmentSelect;

/** What `receiptRefusal` needs to know about the documents behind a journal. */
export const journalDocumentInclude = {
  invoice: { select: { id: true } },
  creditNote: { select: { id: true } },
  customerPayment: { select: { id: true } },
  bill: { select: { id: true } },
  supplierPayment: { select: { id: true } },
  shareEvent: { select: { id: true } },
} satisfies Prisma.JournalEntryInclude;

export function journalDocument(entry: {
  invoice?: unknown;
  creditNote?: unknown;
  customerPayment?: unknown;
  bill?: unknown;
  supplierPayment?: unknown;
  shareEvent?: unknown;
}): JournalDocument | null {
  if (entry.bill) return "bill";
  if (entry.invoice) return "invoice";
  if (entry.creditNote) return "credit note";
  if (entry.customerPayment) return "customer payment";
  if (entry.supplierPayment) return "supplier payment";
  if (entry.shareEvent) return "share allotment";
  return null;
}

async function loadJournal(tx: Tx, entryId: string) {
  // Lock the journal so two uploads cannot both slip under the per-journal cap.
  await tx.$queryRaw`SELECT 1 FROM "journal_entries" WHERE "id" = ${entryId} FOR UPDATE`;
  const entry = await tx.journalEntry.findUnique({
    where: { id: entryId },
    include: {
      ...journalDocumentInclude,
      attachments: { select: receiptMeta, orderBy: { createdAt: "asc" } },
      receiptWaiver: true,
    },
  });
  if (!entry) throw new AccountingError("NOT_FOUND", "Journal not found", 404);
  return entry;
}

function assertTakesReceipts(entry: { sourceType: string } & Parameters<typeof journalDocument>[0]) {
  const refusal = receiptRefusal({ sourceType: entry.sourceType, document: journalDocument(entry) });
  if (refusal) throw new AccountingError("NO_RECEIPTS_HERE", refusal, 409);
}

/**
 * Stores a receipt against a journal. The type is read from the file's own
 * bytes; anything that is not a PDF, PNG or JPEG is refused. A receipt may be
 * added after posting — they often arrive late — and it clears any "no
 * receipt needed" mark, since there now is one.
 */
export async function addJournalReceipt(
  tx: Tx,
  entryId: string,
  file: { fileName: string; bytes: Uint8Array },
  actor: AuditActor
) {
  const entry = await loadJournal(tx, entryId);
  assertTakesReceipts(entry);
  if (entry.attachments.length >= MAX_RECEIPTS_PER_JOURNAL) {
    throw new AccountingError("TOO_MANY_FILES", `A journal can have at most ${MAX_RECEIPTS_PER_JOURNAL} receipts`, 422);
  }
  if (file.bytes.length === 0) throw new AccountingError("BAD_FILE", "The file is empty", 422);
  if (file.bytes.length > MAX_ATTACHMENT_BYTES) throw new AccountingError("BAD_FILE", "The file is larger than 5 MB", 422);
  const contentType = sniffAttachmentType(file.bytes);
  if (!contentType) throw new AccountingError("BAD_FILE", "Attach the receipt as a PDF, or a PNG or JPEG photo", 422);

  const sha256 = createHash("sha256").update(file.bytes).digest("hex");
  const same = entry.attachments.find((a) => a.sha256 === sha256);
  if (same) throw new AccountingError("ALREADY_ATTACHED", `That file is already attached as ${same.fileName}`, 409);

  const receipt = await tx.journalAttachment.create({
    data: {
      entryId,
      fileName: cleanAttachmentName(file.fileName, contentType),
      contentType,
      size: file.bytes.length,
      sha256,
      data: Buffer.from(file.bytes),
      uploadedById: userId(actor),
    },
    select: receiptMeta,
  });
  await recordAudit(tx, { actor, action: "journal.attach", entityType: "JournalEntry", entityId: entryId, after: receipt });

  if (entry.receiptWaiver) {
    await tx.receiptWaiver.delete({ where: { id: entry.receiptWaiver.id } });
    await recordAudit(tx, {
      actor,
      action: "journal.receipt_unwaive",
      entityType: "JournalEntry",
      entityId: entryId,
      before: { reason: entry.receiptWaiver.reason },
      reason: "A receipt was attached",
    });
  }
  return receipt;
}

/**
 * Takes a receipt off: anything while the journal is a draft, otherwise only
 * the uploader's own file within 24 hours (`canRemoveReceipt`). The audit row
 * keeps the name and hash of what was removed.
 */
export async function removeJournalReceipt(tx: Tx, entryId: string, receiptId: string, actor: AuditActor) {
  const entry = await loadJournal(tx, entryId);
  const receipt = entry.attachments.find((a) => a.id === receiptId);
  if (!receipt) throw new AccountingError("NOT_FOUND", "Receipt not found", 404);
  if (!canRemoveReceipt(receipt, entry.status, userId(actor))) {
    throw new AccountingError(
      "KEPT_AS_EVIDENCE",
      "This receipt is kept as evidence: only the person who uploaded it can remove it, within 24 hours",
      409
    );
  }
  await tx.journalAttachment.delete({ where: { id: receiptId } });
  await recordAudit(tx, { actor, action: "journal.detach", entityType: "JournalEntry", entityId: entryId, before: receipt });
}

/**
 * "No receipt needed", with the reason — for a bank charge, payroll or
 * depreciation, where no receipt exists. Only on a posted journal with no
 * receipt; recording it again replaces the reason.
 */
export async function waiveReceipt(tx: Tx, entryId: string, reason: string, actor: AuditActor) {
  const entry = await loadJournal(tx, entryId);
  assertTakesReceipts(entry);
  if (entry.status !== "POSTED") {
    throw new AccountingError("NOT_POSTED", "Only a posted journal can be marked as needing no receipt", 409);
  }
  if (entry.attachments.length > 0) {
    throw new AccountingError("HAS_RECEIPT", "This journal already has a receipt", 409);
  }
  const clean = cleanWaiverReason(reason);
  if (!clean) throw new AccountingError("BAD_REASON", "Say why no receipt is needed, in at most 300 characters", 422);

  if (entry.receiptWaiver) await tx.receiptWaiver.delete({ where: { id: entry.receiptWaiver.id } });
  const waiver = await tx.receiptWaiver.create({
    data: { entryId, reason: clean, createdById: userId(actor) },
  });
  await recordAudit(tx, {
    actor,
    action: "journal.receipt_waive",
    entityType: "JournalEntry",
    entityId: entryId,
    ...(entry.receiptWaiver ? { before: { reason: entry.receiptWaiver.reason } } : {}),
    after: { reason: clean },
  });
  return waiver;
}

/** Withdraws "No receipt needed": the journal goes back on the missing-receipts list. */
export async function withdrawReceiptWaiver(tx: Tx, entryId: string, actor: AuditActor) {
  const entry = await loadJournal(tx, entryId);
  if (!entry.receiptWaiver) throw new AccountingError("NOT_FOUND", "This journal is not marked as needing no receipt", 404);
  await tx.receiptWaiver.delete({ where: { id: entry.receiptWaiver.id } });
  await recordAudit(tx, {
    actor,
    action: "journal.receipt_unwaive",
    entityType: "JournalEntry",
    entityId: entryId,
    before: { reason: entry.receiptWaiver.reason },
  });
}
