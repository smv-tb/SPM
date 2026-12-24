/**
 * Integration check for receipts on journals (src/lib/accounting/journal-receipts.ts,
 * receipts-query.ts and the `_add_journal_receipts` migration).
 *
 * Drives the real service against a real Postgres: attaching to a card
 * purchase, the missing-receipts list and overview sum, "no receipt needed",
 * the 24-hour removal window, refusals on reversals and on a bill's journal —
 * and then tries to get round each rule with raw SQL.
 *
 * Never point this at production. See prisma/checks/README.md.
 *
 *   DATABASE_URL=postgresql://… npx tsx prisma/checks/journal-receipts-service.ts
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { AccountingError } from "@/lib/accounting/errors";
import { toLedgerDate } from "@/lib/accounting/dates";
import { toMilli } from "@/lib/accounting/sales";
import { toPence } from "@/lib/money";
import { createDraftJournal, postNewJournal, reverseJournal } from "@/lib/accounting/posting";
import { approveBill, createDraftBill } from "@/lib/accounting/bills";
import {
  addJournalReceipt,
  removeJournalReceipt,
  waiveReceipt,
  withdrawReceiptWaiver,
} from "@/lib/accounting/journal-receipts";
import { loadMissingReceipts, missingReceiptSummary } from "@/lib/accounting/receipts-query";
import type { AuditActor } from "@/lib/audit";

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
const RUN = Date.now();

let passed = 0;
const failures: string[] = [];

function check(label: string, condition: boolean, detail = "") {
  if (condition) {
    passed++;
    console.log(`  pass  ${label}`);
  } else {
    failures.push(`${label}${detail ? ` — ${detail}` : ""}`);
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

async function expectRefusal(label: string, code: string, fn: () => Promise<unknown>) {
  try {
    await fn();
    check(label, false, "it was allowed");
  } catch (error) {
    const actual = error instanceof AccountingError ? error.code : `${error}`;
    check(label, actual === code, `expected ${code}, got ${actual}`);
  }
}

async function expectDbRefusal(label: string, because: RegExp, sql: string, ...values: unknown[]) {
  try {
    await prisma.$executeRawUnsafe(sql, ...values);
    check(label, false, "the database allowed it");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    check(label, because.test(message), message.split("\n").find((l) => l.trim()) ?? message);
  }
}

const PDF = new TextEncoder().encode(`%PDF-1.4\n% receipt check ${RUN}\n%%EOF\n`);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]);

async function account(code: string) {
  return (await prisma.ledgerAccount.findUniqueOrThrow({ where: { code } })).id;
}

async function main() {
  console.log("\nJournal receipts check\n");

  const [alice, bob] = await Promise.all(
    ["alice", "bob"].map((n) =>
      prisma.user.create({ data: { email: `${n}-${RUN}@receipts.test`, name: `Receipt ${n}`, role: "PM" } })
    )
  );
  const ALICE: AuditActor = { type: "USER", id: alice.id, label: alice.email };
  const BOB: AuditActor = { type: "USER", id: bob.id, label: bob.email };

  const software = await account("6400");
  const card = await account("2050");
  const bank = await account("1200");
  const charges = await account("6700");
  const loan = await account("2400");

  const before = await missingReceiptSummary(prisma);

  // A card purchase posted straight to a cost, as the Reconcile screen does.
  const purchase = await prisma.$transaction((tx) =>
    postNewJournal(
      tx,
      {
        date: toLedgerDate("2026-11-20"),
        memo: `Receipt check subscription ${RUN}`,
        sourceType: "SYSTEM",
        sourceId: `receipt-check:${RUN}:1`,
        lines: [
          { accountId: software, debit: 1499, credit: 0 },
          { accountId: card, debit: 0, credit: 1499 },
        ],
      },
      ALICE
    )
  );
  const fee = await prisma.$transaction((tx) =>
    postNewJournal(
      tx,
      {
        date: toLedgerDate("2026-11-21"),
        memo: `Receipt check bank fee ${RUN}`,
        lines: [
          { accountId: charges, debit: 500, credit: 0 },
          { accountId: bank, debit: 0, credit: 500 },
        ],
      },
      ALICE
    )
  );
  // Moving money between a card and the bank spends nothing.
  const transfer = await prisma.$transaction((tx) =>
    postNewJournal(
      tx,
      {
        date: toLedgerDate("2026-11-22"),
        memo: `Receipt check card repayment ${RUN}`,
        lines: [
          { accountId: card, debit: 10000, credit: 0 },
          { accountId: bank, debit: 0, credit: 10000 },
        ],
      },
      ALICE
    )
  );

  let rows = await loadMissingReceipts(prisma);
  const row = rows.find((r) => r.entryId === purchase.id);
  check("a posted card purchase with no receipt is on the list", Boolean(row));
  check("the row says what it was spent on and where it was paid from",
    row?.accounts[0]?.startsWith("6400") === true && row?.paidFrom[0]?.startsWith("2050") === true,
    JSON.stringify(row));
  check("the row's amount is the spending, in pence", row?.amount === 1499);
  check("a card repayment is not spending", !rows.some((r) => r.entryId === transfer.id));
  const mid = await missingReceiptSummary(prisma);
  check("the overview count and sum include both new journals",
    mid.count === before.count + 2 && mid.amount === before.amount + 1999, JSON.stringify({ before, mid }));
  check("the date filter applies",
    (await loadMissingReceipts(prisma, { from: toLedgerDate("2026-11-21") })).every((r) => r.date >= "2026-11-21"));

  // ── Attaching ─────────────────────────────────────────────────────────────
  const receipt = await prisma.$transaction((tx) =>
    addJournalReceipt(tx, purchase.id, { fileName: "../../etc/receipt.PDF", bytes: PDF }, ALICE)
  );
  check("the receipt is stored with its type from its bytes", receipt.contentType === "application/pdf");
  check("its name is cleaned of any path", receipt.fileName === "receipt.pdf", receipt.fileName);
  check("it leaves the missing list", !(await loadMissingReceipts(prisma)).some((r) => r.entryId === purchase.id));
  const audit = await prisma.auditLog.findFirst({ where: { entityId: purchase.id, action: "journal.attach" } });
  check("attaching is audited without the bytes", Boolean(audit) && !JSON.stringify(audit?.after ?? {}).includes("data"));

  await expectRefusal("the same file twice is refused", "ALREADY_ATTACHED", () =>
    prisma.$transaction((tx) => addJournalReceipt(tx, purchase.id, { fileName: "again.pdf", bytes: PDF }, ALICE))
  );
  await expectRefusal("a file that is not a PDF or image is refused", "BAD_FILE", () =>
    prisma.$transaction((tx) =>
      addJournalReceipt(tx, purchase.id, { fileName: "receipt.pdf", bytes: new TextEncoder().encode("<html>") }, ALICE)
    )
  );
  await expectRefusal("an empty file is refused", "BAD_FILE", () =>
    prisma.$transaction((tx) => addJournalReceipt(tx, purchase.id, { fileName: "x.pdf", bytes: new Uint8Array() }, ALICE))
  );

  // ── Removing ──────────────────────────────────────────────────────────────
  const photo = await prisma.$transaction((tx) =>
    addJournalReceipt(tx, purchase.id, { fileName: "photo.jpeg", bytes: JPEG }, ALICE)
  );
  await expectRefusal("someone else cannot remove it", "KEPT_AS_EVIDENCE", () =>
    prisma.$transaction((tx) => removeJournalReceipt(tx, purchase.id, photo.id, BOB))
  );
  await prisma.$transaction((tx) => removeJournalReceipt(tx, purchase.id, photo.id, ALICE));
  check("the uploader can remove their own within 24 hours",
    !(await prisma.journalAttachment.findUnique({ where: { id: photo.id } })));
  // Age the first receipt past the window, as if it had been there since yesterday.
  // Lifted inside one transaction, so a failure cannot leave the guard off.
  await prisma.$transaction([
    prisma.$executeRawUnsafe(`ALTER TABLE journal_attachments DISABLE TRIGGER journal_attachments_guard`),
    prisma.$executeRawUnsafe(`UPDATE journal_attachments SET "createdAt" = now() - interval '25 hours' WHERE id = $1`, receipt.id),
    prisma.$executeRawUnsafe(`ALTER TABLE journal_attachments ENABLE TRIGGER journal_attachments_guard`),
  ]);
  await expectRefusal("after 24 hours not even the uploader can remove it", "KEPT_AS_EVIDENCE", () =>
    prisma.$transaction((tx) => removeJournalReceipt(tx, purchase.id, receipt.id, ALICE))
  );
  await expectDbRefusal("the database keeps it after 24 hours, whoever asks", /kept as evidence/,
    `DELETE FROM journal_attachments WHERE id = $1`, receipt.id);
  await expectDbRefusal("the database refuses editing a receipt", /cannot be changed/,
    `UPDATE journal_attachments SET "fileName" = 'other.pdf' WHERE id = $1`, receipt.id);
  await expectDbRefusal("the database refuses a size that does not match the bytes", /journal_attachments_size_check/,
    `INSERT INTO journal_attachments (id, "entryId", "fileName", "contentType", size, sha256, data)
     VALUES (gen_random_uuid()::text, $1, 'x.png', 'image/png', 99, encode(sha256('\\x01'::bytea), 'hex'), '\\x01'::bytea)`,
    fee.id);

  // A draft's receipts go with it.
  const draft = await prisma.$transaction((tx) =>
    createDraftJournal(tx, { date: toLedgerDate("2026-11-23"), memo: `Receipt check draft ${RUN}`, lines: [
      { accountId: software, debit: 100, credit: 0 },
      { accountId: loan, debit: 0, credit: 100 },
    ] }, ALICE)
  );
  const onDraft = await prisma.$transaction((tx) => addJournalReceipt(tx, draft.id, { fileName: "d.png", bytes: PNG }, ALICE));
  await prisma.$transaction((tx) => removeJournalReceipt(tx, draft.id, onDraft.id, BOB));
  check("anyone with books:post may remove a receipt from a draft",
    !(await prisma.journalAttachment.findUnique({ where: { id: onDraft.id } })));
  check("a draft is not on the missing list", !(await loadMissingReceipts(prisma)).some((r) => r.entryId === draft.id));

  // ── No receipt needed ─────────────────────────────────────────────────────
  await expectRefusal("a draft cannot be marked as needing none", "NOT_POSTED", () =>
    prisma.$transaction((tx) => waiveReceipt(tx, draft.id, "Bank charge", ALICE))
  );
  await expectRefusal("a journal with a receipt cannot be marked as needing none", "HAS_RECEIPT", () =>
    prisma.$transaction((tx) => waiveReceipt(tx, purchase.id, "Bank charge", ALICE))
  );
  await expectRefusal("a blank reason is refused", "BAD_REASON", () =>
    prisma.$transaction((tx) => waiveReceipt(tx, fee.id, "   ", ALICE))
  );
  await prisma.$transaction((tx) => waiveReceipt(tx, fee.id, "Bank charge: the statement is the record", ALICE));
  check("a waived journal leaves the list", !(await loadMissingReceipts(prisma)).some((r) => r.entryId === fee.id));
  await prisma.$transaction((tx) => withdrawReceiptWaiver(tx, fee.id, BOB));
  check("withdrawing puts it back", (await loadMissingReceipts(prisma)).some((r) => r.entryId === fee.id));
  await prisma.$transaction((tx) => waiveReceipt(tx, fee.id, "Bank charge", ALICE));
  await prisma.$transaction((tx) => addJournalReceipt(tx, fee.id, { fileName: "fee.png", bytes: PNG }, ALICE));
  check("attaching a receipt clears the waiver", !(await prisma.receiptWaiver.findUnique({ where: { entryId: fee.id } })));
  await expectDbRefusal("the database refuses a waiver on a draft", /Only a posted journal/,
    `INSERT INTO receipt_waivers (id, "entryId", reason) VALUES (gen_random_uuid()::text, $1, 'x')`, draft.id);
  check("waivers are audited",
    (await prisma.auditLog.count({ where: { entityId: fee.id, action: { in: ["journal.receipt_waive", "journal.receipt_unwaive"] } } })) >= 3);

  // ── Journals that take no receipts ────────────────────────────────────────
  const reversal = await prisma.$transaction((tx) =>
    reverseJournal(tx, transfer.id, { date: toLedgerDate("2026-11-24") }, ALICE)
  );
  await expectRefusal("a reversal takes no receipt", "NO_RECEIPTS_HERE", () =>
    prisma.$transaction((tx) => addJournalReceipt(tx, reversal.id, { fileName: "r.png", bytes: PNG }, ALICE))
  );
  await expectDbRefusal("the database refuses a receipt on a reversal", /does not take receipts/,
    `INSERT INTO journal_attachments (id, "entryId", "fileName", "contentType", size, sha256, data)
     VALUES (gen_random_uuid()::text, $1, 'r.png', 'image/png', 1, encode(sha256('\\x01'::bytea), 'hex'), '\\x01'::bytea)`,
    reversal.id);

  const supplier = await prisma.contact.create({ data: { name: `Receipt check supplier ${RUN}`, type: "SUPPLIER" } });
  const bill = await prisma.$transaction(async (tx) => {
    const created = await createDraftBill(tx, {
      contactId: supplier.id,
      supplierReference: `RC-${RUN}`,
      issueDate: toLedgerDate("2026-11-25"),
      lines: [{ description: "Licence", quantity: toMilli("1"), unitPrice: toPence("80.00"), accountId: software }],
    }, ALICE);
    return approveBill(tx, created.id, ALICE);
  });
  const billJournal = bill.journalEntryId!;
  rows = await loadMissingReceipts(prisma);
  check("an approved bill with nothing attached is on the list, pointing at the bill",
    rows.find((r) => r.entryId === billJournal)?.bill?.id === bill.id);
  await expectRefusal("a bill's journal sends its receipt to the bill", "NO_RECEIPTS_HERE", () =>
    prisma.$transaction((tx) => addJournalReceipt(tx, billJournal, { fileName: "b.png", bytes: PNG }, ALICE))
  );
  await prisma.billAttachment.create({
    data: {
      billId: bill.id, fileName: "bill.pdf", contentType: "application/pdf", size: PDF.length,
      sha256: (await import("node:crypto")).createHash("sha256").update(PDF).digest("hex"), data: Buffer.from(PDF),
    },
  });
  check("once the bill has its document, it leaves the list",
    !(await loadMissingReceipts(prisma)).some((r) => r.entryId === billJournal));

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    for (const f of failures) console.log(`  ✘ ${f}`);
    process.exitCode = 1;
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
