/**
 * Integration check for the credit note service
 * (src/lib/accounting/credit-notes.ts) against a real Postgres: the CN number
 * sequence, the journal an approval posts, allocation to the invoice and the
 * status that follows, the limits on allocating, and a void that reverses the
 * journal and releases the invoice again.
 *
 * Never point this at production — it raises documents and posts journals.
 * See prisma/checks/README.md.
 *
 *   DATABASE_URL=postgresql://… npx tsx prisma/checks/credit-note-service.ts
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { toPence } from "@/lib/money";
import { AccountingError } from "@/lib/accounting/errors";
import { ledgerDateKey, toLedgerDate } from "@/lib/accounting/dates";
import { SYSTEM_ACCOUNT_CODES } from "@/lib/accounting/chart";
import { toMilli } from "@/lib/accounting/sales";
import { approveInvoice, createDraftInvoice, voidInvoice } from "@/lib/accounting/invoices";
import {
  allocateCredit,
  approveCreditNote,
  createDraftCreditNote,
  creditedByInvoice,
  updateDraftCreditNote,
  voidCreditNote,
} from "@/lib/accounting/credit-notes";
import type { AuditActor } from "@/lib/audit";
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

const ACTOR: AuditActor = { type: "SYSTEM", label: "credit-note-service check" };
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

async function expectDbRefusal(label: string, fn: () => Promise<unknown>) {
  try {
    await fn();
    check(label, false, "it was allowed");
  } catch {
    check(label, true);
  }
}

const day = (quantity: string) => ({
  name: "BI Consultation",
  code: "SMV0002",
  unit: "day",
  quantity: toMilli(quantity),
  unitPrice: toPence("500.00"),
});

async function status(invoiceId: string) {
  return (await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } })).status;
}

async function main() {
  console.log("\nCredit note service check\n");

  const customer = await prisma.contact.create({
    data: { name: `Credit check ${RUN}`, billingAddress: "1 Quay\nNewcastle NE1 3AF", paymentTermsDays: 30 },
  });
  const other = await prisma.contact.create({ data: { name: `Credit check other ${RUN}` } });
  const supplier = await prisma.contact.create({
    data: { name: `Credit check supplier ${RUN}`, type: "SUPPLIER" },
  });

  // INV018's shape: 2.5 days at £500 = £1,250.00.
  const invoice = await prisma.$transaction(async (tx) => {
    const draft = await createDraftInvoice(
      tx,
      { contactId: customer.id, issueDate: toLedgerDate("2026-05-26"), lines: [day("2.5")] },
      ACTOR
    );
    return approveInvoice(tx, draft.id, ACTOR);
  });
  const draftInvoice = await prisma.$transaction((tx) =>
    createDraftInvoice(
      tx,
      { contactId: customer.id, issueDate: toLedgerDate("2026-05-26"), lines: [day("1")] },
      ACTOR
    )
  );

  // ── Drafts ────────────────────────────────────────────────────────────────
  await expectRefusal("a draft invoice cannot be credited", "NOT_CREDITABLE", () =>
    prisma.$transaction((tx) =>
      createDraftCreditNote(
        tx,
        { contactId: customer.id, invoiceId: draftInvoice.id, issueDate: toLedgerDate("2026-06-01"), lines: [day("1")] },
        ACTOR
      )
    )
  );
  await expectRefusal("another customer's invoice cannot be credited", "WRONG_CUSTOMER", () =>
    prisma.$transaction((tx) =>
      createDraftCreditNote(
        tx,
        { contactId: other.id, invoiceId: invoice.id, issueDate: toLedgerDate("2026-06-01"), lines: [day("1")] },
        ACTOR
      )
    )
  );
  await expectRefusal("a supplier cannot be credited", "NOT_A_CUSTOMER", () =>
    prisma.$transaction((tx) =>
      createDraftCreditNote(
        tx,
        { contactId: supplier.id, issueDate: toLedgerDate("2026-06-01"), lines: [day("1")] },
        ACTOR
      )
    )
  );

  let cn1 = await prisma.$transaction((tx) =>
    createDraftCreditNote(
      tx,
      { contactId: customer.id, invoiceId: invoice.id, issueDate: toLedgerDate("2026-06-01"), lines: [day("1")] },
      ACTOR
    )
  );
  check("a draft credit note has no number", cn1.number === null && cn1.status === "DRAFT");
  check("the billing is copied from the invoice", cn1.billToName === invoice.billToName && cn1.billToAddress === invoice.billToAddress);

  cn1 = await prisma.$transaction((tx) =>
    updateDraftCreditNote(
      tx,
      cn1.id,
      { contactId: customer.id, invoiceId: invoice.id, issueDate: toLedgerDate("2026-06-01"), lines: [day("0.5")] },
      ACTOR
    )
  );
  check("a draft can be re-lined: half a day is £250.00", cn1.total.toFixed(2) === "250.00");

  // ── Approval ──────────────────────────────────────────────────────────────
  const before = await prisma.companySettings.findUniqueOrThrow({ where: { id: "default" } });
  cn1 = await prisma.$transaction((tx) => approveCreditNote(tx, cn1.id, ACTOR));
  const expectedNumber = `${before.creditNotePrefix}${String(before.nextCreditNoteNumber).padStart(before.invoiceNumberPad, "0")}`;
  check("approval takes the next CN number", cn1.number === expectedNumber, `${cn1.number} vs ${expectedNumber}`);

  const journal = await prisma.journalEntry.findUniqueOrThrow({
    where: { id: cn1.journalEntryId! },
    include: { lines: { include: { account: true } } },
  });
  const debtorsLine = journal.lines.find((l) => l.account.code === SYSTEM_ACCOUNT_CODES.TRADE_DEBTORS);
  const salesLine = journal.lines.find((l) => l.account.code === SYSTEM_ACCOUNT_CODES.SALES);
  check("the journal is posted", journal.status === "POSTED");
  check("it credits trade debtors £250.00", debtorsLine?.credit.toFixed(2) === "250.00");
  check("it debits sales £250.00", salesLine?.debit.toFixed(2) === "250.00");
  check("it is dated on the credit note's issue date", ledgerDateKey(journal.date) === "2026-06-01");
  check("it points back at the credit note", journal.sourceId === `credit-note:${cn1.id}`);

  const credited = (await creditedByInvoice(prisma, [invoice.id])).get(invoice.id);
  check("approval allocates the credit to the invoice", credited === 25000, `${credited}`);
  check("the invoice is now part paid", (await status(invoice.id)) === "PART_PAID");

  // ── Fixed once approved ───────────────────────────────────────────────────
  await expectRefusal("an approved credit note cannot be edited", "NOT_EDITABLE", () =>
    prisma.$transaction((tx) =>
      updateDraftCreditNote(
        tx,
        cn1.id,
        { contactId: customer.id, invoiceId: invoice.id, issueDate: toLedgerDate("2026-06-01"), lines: [day("1")] },
        ACTOR
      )
    )
  );
  await expectDbRefusal("the database refuses editing it directly", () =>
    prisma.creditNote.update({ where: { id: cn1.id }, data: { total: 1, subtotal: 1 } })
  );
  await expectDbRefusal("the database refuses deleting its allocation while live", () =>
    prisma.creditAllocation.deleteMany({ where: { creditNoteId: cn1.id } })
  );
  await expectRefusal("a credited invoice cannot be voided", "CREDITED", () =>
    prisma.$transaction((tx) => voidInvoice(tx, invoice.id, "check", ACTOR))
  );

  // ── A standalone credit, allocated afterwards ─────────────────────────────
  let cn2 = await prisma.$transaction(async (tx) => {
    const draft = await createDraftCreditNote(
      tx,
      { contactId: customer.id, issueDate: toLedgerDate("2026-06-02"), lines: [day("3")] },
      ACTOR
    );
    return approveCreditNote(tx, draft.id, ACTOR);
  });
  check(
    "numbers run on: the second credit note is the next one",
    Number(cn2.number!.replace(/\D/g, "")) === Number(cn1.number!.replace(/\D/g, "")) + 1
  );
  check(
    "a standalone credit note is not allocated anywhere",
    (await prisma.creditAllocation.count({ where: { creditNoteId: cn2.id } })) === 0
  );

  await expectRefusal("allocating more than the invoice owes is refused", "OVER_ALLOCATED", () =>
    prisma.$transaction((tx) =>
      allocateCredit(
        tx,
        { creditNoteId: cn2.id, invoiceId: invoice.id, amount: toPence("1000.01"), date: toLedgerDate("2026-06-03") },
        ACTOR
      )
    )
  );
  await prisma.$transaction((tx) =>
    allocateCredit(tx, { creditNoteId: cn2.id, invoiceId: invoice.id, date: toLedgerDate("2026-06-03") }, ACTOR)
  );
  check(
    "with no amount, it applies what the invoice still owes (£1,000.00)",
    (await creditedByInvoice(prisma, [invoice.id])).get(invoice.id) === 125000
  );
  check("the invoice is now paid", (await status(invoice.id)) === "PAID");
  await expectRefusal("a settled invoice takes no more credit", "NOTHING_TO_ALLOCATE", () =>
    prisma.$transaction((tx) =>
      allocateCredit(tx, { creditNoteId: cn2.id, invoiceId: invoice.id, date: toLedgerDate("2026-06-03") }, ACTOR)
    )
  );
  await expectDbRefusal("the database refuses over-crediting an invoice", () =>
    prisma.creditAllocation.create({
      data: { creditNoteId: cn2.id, invoiceId: invoice.id, amount: "0.01", date: toLedgerDate("2026-06-03") },
    })
  );

  // ── Voids ─────────────────────────────────────────────────────────────────
  cn2 = await prisma.$transaction((tx) => voidCreditNote(tx, cn2.id, "Check run", ACTOR));
  check(
    "voiding releases its allocation, keeping it on record",
    (await prisma.creditAllocation.count({ where: { creditNoteId: cn2.id, releasedOn: null } })) === 0 &&
      (await prisma.creditAllocation.count({ where: { creditNoteId: cn2.id } })) === 1
  );
  check("the invoice goes back to part paid", (await status(invoice.id)) === "PART_PAID");
  const reversal = await prisma.journalEntry.findFirst({ where: { reversesId: cn2.journalEntryId! } });
  check("its journal is reversed, not deleted", reversal?.status === "POSTED");
  await expectRefusal("a void credit note cannot be allocated", "NOT_ALLOCATABLE", () =>
    prisma.$transaction((tx) =>
      allocateCredit(tx, { creditNoteId: cn2.id, invoiceId: invoice.id, date: toLedgerDate("2026-06-03") }, ACTOR)
    )
  );

  await prisma.$transaction((tx) => voidCreditNote(tx, cn1.id, "Check run", ACTOR));
  check("with no credit left the invoice is approved again", (await status(invoice.id)) === "APPROVED");
  await prisma.$transaction((tx) => voidInvoice(tx, invoice.id, "Check run", ACTOR));
  check("and can now be voided", (await status(invoice.id)) === "VOID");

  // A draft raised before the invoice was voided cannot then be approved,
  // and the refusal spends no number.
  const cn3 = await prisma.$transaction(async (tx) => {
    // Written directly: the service would (rightly) refuse to raise it now.
    return tx.creditNote.create({
      data: {
        contactId: customer.id,
        invoiceId: invoice.id,
        issueDate: toLedgerDate("2026-06-04"),
        billToName: customer.name,
        subtotal: "500.00",
        total: "500.00",
        lines: { create: [{ lineNumber: 1, name: "BI Consultation", unit: "day", quantity: "1", unitPrice: "500.00", amount: "500.00" }] },
      },
    });
  });
  const counter = (await prisma.companySettings.findUniqueOrThrow({ where: { id: "default" } })).nextCreditNoteNumber;
  await expectRefusal("a credit note against a voided invoice cannot be approved", "NOT_CREDITABLE", () =>
    prisma.$transaction((tx) => approveCreditNote(tx, cn3.id, ACTOR))
  );
  check(
    "the refused approval spent no number",
    (await prisma.companySettings.findUniqueOrThrow({ where: { id: "default" } })).nextCreditNoteNumber === counter
  );
  await prisma.creditNote.delete({ where: { id: cn3.id } });

  // ── Races ─────────────────────────────────────────────────────────────────
  // Five £500 credits approved at once take five consecutive numbers; then
  // all five race to settle one £1,250 invoice. The invoice row lock must
  // make them queue: £500 + £500 + £250, and the other two find nothing left.
  const raceInvoice = await prisma.$transaction(async (tx) => {
    const draft = await createDraftInvoice(
      tx,
      { contactId: customer.id, issueDate: toLedgerDate("2026-07-01"), lines: [day("2.5")] },
      ACTOR
    );
    return approveInvoice(tx, draft.id, ACTOR);
  });
  const raceDrafts = await Promise.all(
    Array.from({ length: 5 }, () =>
      prisma.$transaction((tx) =>
        createDraftCreditNote(
          tx,
          { contactId: customer.id, issueDate: toLedgerDate("2026-07-02"), lines: [day("1")] },
          ACTOR
        )
      )
    )
  );
  const slow = { maxWait: 30_000, timeout: 30_000 };
  const raced = await Promise.all(
    raceDrafts.map((d) => prisma.$transaction((tx) => approveCreditNote(tx, d.id, ACTOR), slow))
  );
  const numbers = raced.map((n) => Number(n.number!.replace(/\D/g, ""))).sort((a, b) => a - b);
  check(
    "parallel approvals take five consecutive numbers",
    numbers.every((n, i) => i === 0 || n === numbers[i - 1] + 1) && new Set(numbers).size === 5,
    numbers.join(",")
  );

  const outcomes = await Promise.allSettled(
    raced.map((n) =>
      prisma.$transaction(
        (tx) =>
          allocateCredit(tx, { creditNoteId: n.id, invoiceId: raceInvoice.id, date: toLedgerDate("2026-07-03") }, ACTOR),
        slow
      )
    )
  );
  const won = outcomes.filter((o) => o.status === "fulfilled").length;
  const lostCleanly = outcomes.every(
    (o) => o.status === "fulfilled" || (o.reason instanceof AccountingError && o.reason.code === "NOTHING_TO_ALLOCATE")
  );
  check("three allocations win the race", won === 3, `${won}`);
  check("the rest are refused as nothing left, not by a database error", lostCleanly);
  check(
    "the invoice is credited exactly its total, never more",
    (await creditedByInvoice(prisma, [raceInvoice.id])).get(raceInvoice.id) === 125000
  );
  for (const n of raced) {
    await prisma.$transaction((tx) => voidCreditNote(tx, n.id, "Race tidy-up", ACTOR));
  }
  await prisma.$transaction((tx) => voidInvoice(tx, raceInvoice.id, "Race tidy-up", ACTOR));

  // ── The books ─────────────────────────────────────────────────────────────
  const originals = [invoice.journalEntryId!, cn1.journalEntryId!, cn2.journalEntryId!];
  const reversals = await prisma.journalEntry.findMany({ where: { reversesId: { in: originals } } });
  const debtors = await prisma.journalLine.findMany({
    where: {
      entryId: { in: [...originals, ...reversals.map((r) => r.id)] },
      account: { code: SYSTEM_ACCOUNT_CODES.TRADE_DEBTORS },
    },
  });
  const net = debtors.reduce((sum, l) => sum + toPence(l.debit) - toPence(l.credit), 0);
  check("after every void, the customer's debtors balance nets to zero", net === 0, `${net}`);
  check("six journals: sale, two credits, three reversals", originals.length + reversals.length === 6);

  const audit = await prisma.auditLog.findMany({
    where: { entityType: "CreditNote", entityId: { in: [cn1.id, cn2.id] } },
    orderBy: { occurredAt: "asc" },
  });
  const actions = audit.map((a) => a.action);
  check(
    "create, update, approve, allocate and void are audited",
    ["credit_note.create", "credit_note.update", "credit_note.approve", "credit_note.allocate", "credit_note.void"].every(
      (a) => actions.includes(a)
    ),
    actions.join(" ")
  );
  const settles = await prisma.auditLog.count({
    where: { entityType: "Invoice", entityId: invoice.id, action: "invoice.settle" },
  });
  check("each change of settled status is audited on the invoice", settles === 4, `${settles}`);

  console.log(`\n  ${passed} passed, ${failures.length} failed\n`);
  if (failures.length > 0) {
    for (const failure of failures) console.log(`  - ${failure}`);
    process.exitCode = 1;
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
