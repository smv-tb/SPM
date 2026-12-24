/**
 * Integration check for the customer payment service
 * (src/lib/accounting/payments.ts) against a real Postgres: receipts and the
 * journal they post, allocation across invoices with credit notes counted
 * alongside, overpayments, refunds from either kind of unused credit, voids
 * releasing what they settled, the aged debtors report as at past dates, and
 * receipts and credits racing for one invoice.
 *
 * Never point this at production — it records payments and posts journals.
 * See prisma/checks/README.md.
 *
 *   DATABASE_URL=postgresql://… npx tsx prisma/checks/payment-service.ts
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { toPence } from "@/lib/money";
import { AccountingError } from "@/lib/accounting/errors";
import { ledgerDateKey, toLedgerDate } from "@/lib/accounting/dates";
import { SYSTEM_ACCOUNT_CODES } from "@/lib/accounting/chart";
import { toMilli } from "@/lib/accounting/sales";
import { approveInvoice, createDraftInvoice, voidInvoice } from "@/lib/accounting/invoices";
import { approveCreditNote, createDraftCreditNote, allocateCredit, voidCreditNote } from "@/lib/accounting/credit-notes";
import { allocatePayment, allocatedByPayment, recordReceipt, recordRefund, voidPayment } from "@/lib/accounting/payments";
import { settledByInvoice } from "@/lib/accounting/settlement";
import { loadAgedDebtors } from "@/lib/accounting/aged-debtors-query";
import { postNewJournal } from "@/lib/accounting/posting";
import type { AuditActor } from "@/lib/audit";
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

const ACTOR: AuditActor = { type: "SYSTEM", label: "payment-service check" };
const RUN = Date.now();
const slow = { maxWait: 30_000, timeout: 30_000 };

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
    const actual = error instanceof AccountingError ? error.code : `${error}`.slice(0, 120);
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
  unit: "day",
  quantity: toMilli(quantity),
  unitPrice: toPence("500.00"),
});

const date = toLedgerDate;

async function invoiceFor(contactId: string, issued: string, quantity: string, terms = 30) {
  return prisma.$transaction(async (tx) => {
    const draft = await createDraftInvoice(
      tx,
      { contactId, issueDate: date(issued), paymentTermsDays: terms, lines: [day(quantity)] },
      ACTOR
    );
    return approveInvoice(tx, draft.id, ACTOR);
  });
}

async function creditFor(contactId: string, issued: string, quantity: string, invoiceId?: string) {
  return prisma.$transaction(async (tx) => {
    const draft = await createDraftCreditNote(
      tx,
      { contactId, invoiceId, issueDate: date(issued), lines: [day(quantity)] },
      ACTOR
    );
    return approveCreditNote(tx, draft.id, ACTOR);
  });
}

const statusOf = async (id: string) => (await prisma.invoice.findUniqueOrThrow({ where: { id } })).status;
const settled = async (id: string) => (await settledByInvoice(prisma, [id])).settled.get(id) ?? 0;
const today = () => ledgerDateKey(new Date());

async function main() {
  console.log("\nPayment service check\n");
  const differenceBefore = (await loadAgedDebtors(prisma, date(today()))).difference;
  const pastDifferenceBefore = (await loadAgedDebtors(prisma, date("2026-07-15"))).difference;

  const customer = await prisma.contact.create({ data: { name: `Payment check ${RUN}` } });
  const supplier = await prisma.contact.create({ data: { name: `Payment check supplier ${RUN}`, type: "SUPPLIER" } });
  const debtors = await prisma.ledgerAccount.findUniqueOrThrow({ where: { code: SYSTEM_ACCOUNT_CODES.TRADE_DEBTORS } });
  const savings = await prisma.ledgerAccount.findUniqueOrThrow({ where: { code: "1210" } });

  // INV018's shape (£1,250, due 25 June) and a half-day invoice (£250 → £500 at 1 day).
  const a = await invoiceFor(customer.id, "2026-05-26", "2.5");
  const b = await invoiceFor(customer.id, "2026-06-01", "1");
  const draft = await prisma.$transaction((tx) =>
    createDraftInvoice(tx, { contactId: customer.id, issueDate: date("2026-06-01"), lines: [day("1")] }, ACTOR)
  );

  // ── Refusals before anything is written ──────────────────────────────────
  await expectRefusal("a supplier cannot pay a customer invoice", "NOT_A_CUSTOMER", () =>
    prisma.$transaction((tx) =>
      recordReceipt(tx, { contactId: supplier.id, date: date("2026-06-10"), amount: 100 }, ACTOR)
    )
  );
  await expectRefusal("money cannot be received into trade debtors", "NOT_A_BANK_ACCOUNT", () =>
    prisma.$transaction((tx) =>
      recordReceipt(tx, { contactId: customer.id, date: date("2026-06-10"), amount: 100, bankAccountId: debtors.id }, ACTOR)
    )
  );
  await expectRefusal("a draft invoice cannot be paid", "NOT_PAYABLE", () =>
    prisma.$transaction((tx) =>
      recordReceipt(
        tx,
        { contactId: customer.id, date: date("2026-06-10"), amount: 100, allocations: [{ invoiceId: draft.id }] },
        ACTOR
      )
    )
  );
  await expectRefusal("a payment cannot settle an invoice before it was raised", "ALLOCATION_TOO_EARLY", () =>
    prisma.$transaction((tx) =>
      recordReceipt(
        tx,
        { contactId: customer.id, date: date("2026-05-20"), amount: 100, allocations: [{ invoiceId: a.id }] },
        ACTOR
      )
    )
  );
  check(
    "a refused receipt leaves no journal behind",
    (await prisma.journalEntry.count({ where: { memo: `Payment from ${customer.name}` } })) === 0
  );

  // ── A part payment ────────────────────────────────────────────────────────
  const first = await prisma.$transaction((tx) =>
    recordReceipt(
      tx,
      {
        contactId: customer.id,
        date: date("2026-06-10"),
        amount: toPence("1000.00"),
        reference: "EXAMPLE INV",
        allocations: [{ invoiceId: a.id }],
      },
      ACTOR
    )
  );
  const journal = await prisma.journalEntry.findUniqueOrThrow({
    where: { id: first.journalEntryId },
    include: { lines: { include: { account: true } } },
  });
  check("the receipt is posted on the payment date", journal.status === "POSTED" && ledgerDateKey(journal.date) === "2026-06-10");
  check("it debits the bank £1,000.00", journal.lines.find((l) => l.account.code === "1200")?.debit.toFixed(2) === "1000.00");
  check("it credits trade debtors £1,000.00", journal.lines.find((l) => l.account.code === "1100")?.credit.toFixed(2) === "1000.00");
  check("it points back at the payment", journal.sourceId === `payment:${first.id}`);
  check("the invoice is part paid with £250.00 left", (await statusOf(a.id)) === "PART_PAID" && (await settled(a.id)) === 100000);

  // ── An overpayment across two invoices ───────────────────────────────────
  const second = await prisma.$transaction((tx) =>
    recordReceipt(
      tx,
      {
        contactId: customer.id,
        date: date("2026-06-20"),
        amount: toPence("800.00"),
        bankAccountId: savings.id,
        allocations: [{ invoiceId: a.id }, { invoiceId: b.id }],
      },
      ACTOR
    )
  );
  check("the rest of the first invoice is paid", (await statusOf(a.id)) === "PAID");
  check("the second invoice is paid in full", (await statusOf(b.id)) === "PAID");
  check(
    "£50.00 of the payment is left as the customer's credit",
    (await allocatedByPayment(prisma, [second.id])).get(second.id) === 75000
  );
  check("it went into the savings account", second.bankAccountId === savings.id);
  await expectRefusal("a fully paid invoice cannot be voided", "PAID", () =>
    prisma.$transaction((tx) => voidInvoice(tx, a.id, "check", ACTOR))
  );

  // ── Credits and payments settle together ─────────────────────────────────
  const c = await invoiceFor(customer.id, "2026-07-01", "1");
  await creditFor(customer.id, "2026-07-02", "0.2", c.id); // £100 credited
  await expectRefusal("a payment cannot cover what a credit note already settled", "OVER_ALLOCATED", () =>
    prisma.$transaction((tx) =>
      recordReceipt(
        tx,
        {
          contactId: customer.id,
          date: date("2026-07-03"),
          amount: toPence("450.00"),
          allocations: [{ invoiceId: c.id, amount: toPence("450.00") }],
        },
        ACTOR
      )
    )
  );
  await prisma.$transaction((tx) =>
    recordReceipt(
      tx,
      { contactId: customer.id, date: date("2026-07-03"), amount: toPence("400.00"), allocations: [{ invoiceId: c.id }] },
      ACTOR
    )
  );
  check("credit £100 + payment £400 settle a £500 invoice", (await statusOf(c.id)) === "PAID" && (await settled(c.id)) === 50000);
  const extra = await creditFor(customer.id, "2026-07-04", "1"); // £500 standalone, unallocated
  await expectDbRefusal("the database refuses settling past the total across both kinds", () =>
    prisma.creditAllocation.create({
      data: { creditNoteId: extra.id, invoiceId: c.id, amount: "0.01", date: date("2026-07-04") },
    })
  );
  // Voided today: it stops counting from today, not retrospectively.
  await prisma.$transaction((tx) => voidCreditNote(tx, extra.id, "Check fixture", ACTOR));

  // ── Aged debtors as at past dates ────────────────────────────────────────
  const midJune = await loadAgedDebtors(prisma, date("2026-06-15"));
  const juneRow = midJune.rows.find((r) => r.contactId === customer.id);
  check(
    "as at 15 June: £250.00 left on the first invoice, the second not yet due",
    juneRow?.current === 25000 + 50000 && juneRow.days1to30 === 0,
    JSON.stringify(juneRow && { current: juneRow.current, d: juneRow.days1to30 })
  );
  const lateJuly = await loadAgedDebtors(prisma, date("2026-07-31"));
  const julyRow = lateJuly.rows.find((r) => r.contactId === customer.id);
  // £50 overpaid, plus the spare £500 credit note of 4 July: it is voided
  // today, so on 31 July it was still the customer's.
  check(
    "as at 31 July: nothing owed, £550.00 in credit",
    julyRow?.balance === -55000 && julyRow.unusedCredit === 55000,
    JSON.stringify(julyRow && { balance: julyRow.balance, credit: julyRow.unusedCredit })
  );

  // ── Refunds ───────────────────────────────────────────────────────────────
  await expectRefusal("a refund cannot pay out more than the overpayment", "OVER_REFUNDED", () =>
    prisma.$transaction((tx) =>
      recordRefund(tx, { source: { paymentId: second.id }, date: date("2026-07-10"), amount: toPence("50.01") }, ACTOR)
    )
  );
  const refund = await prisma.$transaction((tx) =>
    recordRefund(tx, { source: { paymentId: second.id }, date: date("2026-07-10") }, ACTOR)
  );
  const refundJournal = await prisma.journalEntry.findUniqueOrThrow({
    where: { id: refund.journalEntryId },
    include: { lines: { include: { account: true } } },
  });
  check("a refund pays back the £50.00 overpayment", refund.amount.toFixed(2) === "50.00");
  check(
    "it debits trade debtors and credits the bank",
    refundJournal.lines.find((l) => l.account.code === "1100")?.debit.toFixed(2) === "50.00" &&
      refundJournal.lines.find((l) => l.account.code === "1200")?.credit.toFixed(2) === "50.00"
  );
  await expectRefusal("nothing is left to refund twice", "NOTHING_TO_REFUND", () =>
    prisma.$transaction((tx) => recordRefund(tx, { source: { paymentId: second.id }, date: date("2026-07-11") }, ACTOR))
  );
  await expectRefusal("a refunded payment cannot be voided first", "REFUNDED", () =>
    prisma.$transaction((tx) => voidPayment(tx, second.id, "check", ACTOR))
  );

  const spare = await creditFor(customer.id, "2026-07-05", "0.6"); // £300 standalone
  await prisma.$transaction((tx) => recordRefund(tx, { source: { creditNoteId: spare.id }, date: date("2026-07-12") }, ACTOR));
  await expectRefusal("a refunded credit note cannot be voided", "REFUNDED", () =>
    prisma.$transaction((tx) => voidCreditNote(tx, spare.id, "check", ACTOR))
  );

  // ── Database backstops ────────────────────────────────────────────────────
  await expectDbRefusal("a recorded payment cannot be edited", () =>
    prisma.customerPayment.update({ where: { id: first.id }, data: { amount: "1.00" } })
  );
  await expectDbRefusal("a payment cannot be deleted", () => prisma.customerPayment.delete({ where: { id: first.id } }));
  await expectDbRefusal("a refund with no credit behind it is refused at commit", () =>
    prisma.$transaction(async (tx) => {
      const bank = await tx.ledgerAccount.findUniqueOrThrow({ where: { code: "1200" } });
      const journal = await postNewJournal(
        tx,
        {
          date: date("2026-07-13"),
          memo: "Unsourced refund",
          sourceType: "SYSTEM",
          sourceId: `unsourced-refund:${RUN}`,
          lines: [
            { accountId: debtors.id, debit: 1000, credit: 0 },
            { accountId: bank.id, debit: 0, credit: 1000 },
          ],
        },
        ACTOR
      );
      await tx.customerPayment.create({
        data: {
          kind: "REFUND",
          contactId: customer.id,
          date: date("2026-07-13"),
          amount: "10.00",
          bankAccountId: bank.id,
          journalEntryId: journal.id,
        },
      });
    })
  );
  check(
    "and its journal rolled back with it",
    (await prisma.journalEntry.count({ where: { sourceId: `unsourced-refund:${RUN}` } })) === 0
  );
  await expectDbRefusal("a live payment's allocation cannot be removed", () =>
    prisma.paymentAllocation.deleteMany({ where: { paymentId: first.id } })
  );

  // ── Voids release what they settled ──────────────────────────────────────
  await prisma.$transaction((tx) => voidPayment(tx, refund.id, "Check run", ACTOR));
  check(
    "voiding the refund gives the £50.00 credit back",
    (await allocatedByPayment(prisma, [second.id])).get(second.id) === 75000
  );
  await prisma.$transaction((tx) => voidPayment(tx, second.id, "Check run", ACTOR));
  check("voiding the second payment re-opens the first invoice", (await statusOf(a.id)) === "PART_PAID" && (await settled(a.id)) === 100000);
  check("and the second invoice is owed in full again", (await statusOf(b.id)) === "APPROVED");
  const reversal = await prisma.journalEntry.findFirst({ where: { reversesId: second.journalEntryId } });
  check("its journal is reversed, not deleted", reversal?.status === "POSTED");
  // History survives the voids: as at 30 June the second payment had been
  // received and applied, and the refund was still to come.
  const juneAfterVoids = (await loadAgedDebtors(prisma, date("2026-06-30"))).rows.find(
    (r) => r.contactId === customer.id
  );
  check(
    "after the voids, 30 June still shows both invoices paid and £50.00 in credit",
    juneAfterVoids?.balance === -5000 && juneAfterVoids.invoices.length === 0,
    JSON.stringify(juneAfterVoids && { balance: juneAfterVoids.balance, open: juneAfterVoids.invoices.length })
  );
  const todayRow = (await loadAgedDebtors(prisma, date(today()))).rows.find((r) => r.contactId === customer.id);
  check(
    "while today the first invoice owes £250.00 again and the second in full",
    todayRow?.invoices.map((i) => i.outstanding).sort((x, y) => x - y).join(",") === "25000,50000",
    JSON.stringify(todayRow?.invoices.map((i) => i.outstanding))
  );

  await expectRefusal("a void payment cannot be allocated", "NOT_ALLOCATABLE", () =>
    prisma.$transaction((tx) =>
      allocatePayment(tx, { paymentId: second.id, invoiceId: b.id, date: date("2026-07-20") }, ACTOR)
    )
  );

  // ── Races: receipts and credits for one invoice ──────────────────────────
  const raced = await invoiceFor(customer.id, "2026-08-01", "2"); // £1,000
  const receipts = await Promise.all(
    [0, 1, 2].map(() =>
      prisma.$transaction(
        (tx) => recordReceipt(tx, { contactId: customer.id, date: date("2026-08-02"), amount: toPence("500.00") }, ACTOR),
        slow
      )
    )
  );
  const credits = await Promise.all([0, 1].map(() => creditFor(customer.id, "2026-08-02", "1")));
  const outcomes = await Promise.allSettled([
    ...receipts.map((r) =>
      prisma.$transaction(
        (tx) => allocatePayment(tx, { paymentId: r.id, invoiceId: raced.id, date: date("2026-08-03") }, ACTOR),
        slow
      )
    ),
    ...credits.map((n) =>
      prisma.$transaction(
        (tx) => allocateCredit(tx, { creditNoteId: n.id, invoiceId: raced.id, date: date("2026-08-03") }, ACTOR),
        slow
      )
    ),
  ]);
  const won = outcomes.filter((o) => o.status === "fulfilled").length;
  const clean = outcomes.every(
    (o) => o.status === "fulfilled" || (o.reason instanceof AccountingError && o.reason.code === "NOTHING_TO_ALLOCATE")
  );
  check("two of five racing allocations settle the £1,000 invoice", won === 2, `${won}`);
  check("the rest are refused as nothing left, not by a database error", clean);
  check("the invoice is settled exactly its total", (await settled(raced.id)) === 100000);

  // ── The books ─────────────────────────────────────────────────────────────
  const differenceAfter = (await loadAgedDebtors(prisma, date(today()))).difference;
  check(
    "aged debtors and the 1100 ledger stay in step through all of it",
    differenceAfter === differenceBefore,
    `${differenceBefore} → ${differenceAfter}`
  );
  const pastDifferenceAfter = (await loadAgedDebtors(prisma, date("2026-07-15"))).difference;
  check(
    "including as at a past date, after documents dated before it were voided",
    pastDifferenceAfter === pastDifferenceBefore,
    `${pastDifferenceBefore} → ${pastDifferenceAfter}`
  );

  const audit = await prisma.auditLog.findMany({
    where: { entityType: "CustomerPayment", entityId: { in: [first.id, second.id, refund.id] } },
  });
  const actions = new Set(audit.map((a) => a.action));
  check(
    "create, allocate, refund and void are audited",
    ["payment.create", "payment.allocate", "payment.refund", "payment.void"].every((a) => actions.has(a)),
    [...actions].join(" ")
  );
  check(
    "the void records why",
    audit.some((a) => a.action === "payment.void" && a.reason === "Check run")
  );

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
