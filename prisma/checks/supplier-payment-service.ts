/**
 * Integration check for supplier payments (src/lib/accounting/supplier-payments.ts
 * and the `_add_supplier_payments` migration).
 *
 * Drives the real service against a real Postgres: the journal a payment
 * posts, part payments and overpayments, bill status following settlement,
 * voids that release allocations, aged creditors as at a date, matching money
 * out on the reconcile screen — and then tries to get round each rule with
 * raw SQL, which is what the triggers are for. Ends with anonymisation of a
 * supplier past retention.
 *
 * Never point this at production. See prisma/checks/README.md.
 *
 *   DATABASE_URL=postgresql://… npx tsx prisma/checks/supplier-payment-service.ts
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { toPence } from "@/lib/money";
import { AccountingError } from "@/lib/accounting/errors";
import { calendarDateKey, ledgerDateKey, toLedgerDate } from "@/lib/accounting/dates";
import { toMilli } from "@/lib/accounting/sales";
import { BUSINESS_TIME_ZONE } from "@/lib/constants";
import { approveBill, asBillError, createDraftBill, voidBill } from "@/lib/accounting/bills";
import {
  allocateSupplierPayment,
  recordSupplierPayment,
  settledByBill,
  voidSupplierPayment,
} from "@/lib/accounting/supplier-payments";
import { loadAgedCreditors } from "@/lib/accounting/aged-creditors-query";
import { createBankAccount, importStatement } from "@/lib/accounting/statements";
import {
  autoReconcile,
  createAndReconcile,
  reconcileView,
  reconcileWithBills,
  unreconcile,
} from "@/lib/accounting/reconciliation";
import { anonymiseContact } from "@/lib/accounting/contact-privacy";
import type { AuditActor } from "@/lib/audit";
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

const ACTOR: AuditActor = { type: "SYSTEM", label: "supplier-payment check" };
const RUN = Date.now();
const slow = { maxWait: 10_000, timeout: 60_000 };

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
    const mapped = asBillError(error);
    const actual = mapped instanceof AccountingError ? mapped.code : `${error}`;
    check(label, actual === code, `expected ${code}, got ${actual}`);
  }
}

/** The database must refuse this statement, and for the expected reason. */
async function expectDbRefusal(label: string, because: RegExp, sql: string, ...values: unknown[]) {
  try {
    await prisma.$executeRawUnsafe(sql, ...values);
    check(label, false, "the database allowed it");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    check(label, because.test(message), message.split("\n").find((l) => l.trim()) ?? message);
  }
}

async function account(code: string) {
  return (await prisma.ledgerAccount.findUniqueOrThrow({ where: { code } })).id;
}

async function main() {
  console.log("\nSupplier payment check\n");

  const supplierName = `Paper Mill ${RUN}`;
  const supplier = await prisma.contact.create({ data: { name: supplierName, type: "SUPPLIER", paymentTermsDays: 30 } });
  const other = await prisma.contact.create({ data: { name: `Ink Works ${RUN}`, type: "SUPPLIER" } });
  const customer = await prisma.contact.create({ data: { name: `Payment check customer ${RUN}`, type: "CUSTOMER" } });
  const software = await account("6400");
  const creditors = await account("2100");
  const bank1200 = await account("1200");
  const sales = await account("4000");

  const bill = (contactId: string, reference: string | null, amount: string, issueDate = "2026-10-01") =>
    prisma.$transaction(async (tx) => {
      const draft = await createDraftBill(
        tx,
        {
          contactId,
          supplierReference: reference,
          issueDate: toLedgerDate(issueDate),
          lines: [{ description: "Paper", quantity: toMilli("1"), unitPrice: toPence(amount), accountId: software }],
        },
        ACTOR
      );
      return approveBill(tx, draft.id, ACTOR);
    });
  const status = async (id: string) => (await prisma.bill.findUniqueOrThrow({ where: { id } })).status;
  const paidOn = async (id: string) => (await settledByBill(prisma, [id])).get(id) ?? 0;

  const agedBefore = await loadAgedCreditors(prisma, toLedgerDate(calendarDateKey(new Date(), BUSINESS_TIME_ZONE)));

  const a = await bill(supplier.id, `PMA${RUN}`, "149.99");
  const b = await bill(supplier.id, `PMB${RUN}`, "200.00");
  const c = await bill(supplier.id, `PMC${RUN}`, "50.00");
  const theirs = await bill(other.id, `IW${RUN}`, "10.00");
  const draft = await prisma.$transaction((tx) =>
    createDraftBill(
      tx,
      {
        contactId: supplier.id,
        issueDate: toLedgerDate("2026-10-01"),
        lines: [{ description: "Draft", quantity: toMilli("1"), unitPrice: toPence("5.00"), accountId: software }],
      },
      ACTOR
    )
  );

  // ── A part payment ────────────────────────────────────────────────────────
  const p1 = await prisma.$transaction((tx) =>
    recordSupplierPayment(
      tx,
      {
        contactId: supplier.id,
        date: toLedgerDate("2026-10-05"),
        amount: toPence("100.00"),
        reference: "First instalment",
        allocations: [{ billId: a.id }],
      },
      ACTOR
    )
  );
  const j1 = await prisma.journalEntry.findUniqueOrThrow({ where: { id: p1.journalEntryId }, include: { lines: true } });
  const line = (accountId: string) => j1.lines.find((l) => l.accountId === accountId);
  check("a payment posts on its own date", ledgerDateKey(j1.date) === "2026-10-05" && j1.status === "POSTED");
  check(
    "it debits trade creditors and credits the bank",
    line(creditors)?.debit.toFixed(2) === "100.00" && line(bank1200)?.credit.toFixed(2) === "100.00"
  );
  check("the source is the payment", j1.sourceId === `supplier-payment:${p1.id}`);
  check("an omitted allocation amount takes what the payment has", (await paidOn(a.id)) === 10000);
  check("a part-paid bill is PART_PAID", (await status(a.id)) === "PART_PAID");

  // ── One payment settling two bills ───────────────────────────────────────
  await prisma.$transaction((tx) =>
    recordSupplierPayment(
      tx,
      {
        contactId: supplier.id,
        date: toLedgerDate("2026-10-06"),
        amount: toPence("99.99"),
        allocations: [{ billId: a.id }, { billId: c.id }],
      },
      ACTOR
    )
  );
  check("the rest of a bill settles it", (await status(a.id)) === "PAID" && (await paidOn(a.id)) === 14999);
  check("what is left pays the next bill", (await status(c.id)) === "PAID");

  // ── An overpayment is held on account, then applied ──────────────────────
  const p3 = await prisma.$transaction((tx) =>
    recordSupplierPayment(
      tx,
      { contactId: supplier.id, date: toLedgerDate("2026-10-07"), amount: toPence("250.00"), allocations: [{ billId: b.id }] },
      ACTOR
    )
  );
  check("an overpaid bill is PAID, never beyond its total", (await status(b.id)) === "PAID" && (await paidOn(b.id)) === 20000);
  const e = await bill(supplier.id, `PME${RUN}`, "80.00", "2026-10-08");
  await prisma.$transaction((tx) =>
    allocateSupplierPayment(tx, { paymentId: p3.id, billId: e.id, date: toLedgerDate("2026-10-08") }, ACTOR)
  );
  check("money on account is applied later", (await paidOn(e.id)) === 5000 && (await status(e.id)) === "PART_PAID");

  // ── The service refuses ──────────────────────────────────────────────────
  const p4 = await prisma.$transaction((tx) =>
    recordSupplierPayment(tx, { contactId: supplier.id, date: toLedgerDate("2026-10-09"), amount: toPence("20.00") }, ACTOR)
  );
  await expectRefusal("a draft bill cannot be paid", "NOT_PAYABLE", () =>
    prisma.$transaction((tx) => allocateSupplierPayment(tx, { paymentId: p4.id, billId: draft.id, date: toLedgerDate("2026-10-09") }, ACTOR))
  );
  await expectRefusal("another supplier's bill cannot be paid", "WRONG_SUPPLIER", () =>
    prisma.$transaction((tx) => allocateSupplierPayment(tx, { paymentId: p4.id, billId: theirs.id, date: toLedgerDate("2026-10-09") }, ACTOR))
  );
  await expectRefusal("an allocation beyond the payment is refused", "OVER_ALLOCATED", () =>
    prisma.$transaction((tx) =>
      allocateSupplierPayment(tx, { paymentId: p4.id, billId: e.id, amount: toPence("20.01"), date: toLedgerDate("2026-10-09") }, ACTOR)
    )
  );
  await expectRefusal("an allocation beyond the bill is refused", "OVER_ALLOCATED", () =>
    prisma.$transaction((tx) =>
      allocateSupplierPayment(tx, { paymentId: p3.id, billId: c.id, amount: toPence("1.00"), date: toLedgerDate("2026-10-09") }, ACTOR)
    )
  );
  await expectRefusal("an allocation cannot predate the payment", "ALLOCATION_TOO_EARLY", () =>
    prisma.$transaction((tx) => allocateSupplierPayment(tx, { paymentId: p4.id, billId: e.id, date: toLedgerDate("2026-10-08") }, ACTOR))
  );
  await expectRefusal("a customer is not paid as a supplier", "NOT_A_SUPPLIER", () =>
    prisma.$transaction((tx) =>
      recordSupplierPayment(tx, { contactId: customer.id, date: toLedgerDate("2026-10-09"), amount: toPence("1.00") }, ACTOR)
    )
  );
  await expectRefusal("money only leaves a bank account", "NOT_A_BANK_ACCOUNT", () =>
    prisma.$transaction((tx) =>
      recordSupplierPayment(
        tx,
        { contactId: supplier.id, date: toLedgerDate("2026-10-09"), amount: toPence("1.00"), bankAccountId: sales },
        ACTOR
      )
    )
  );
  await expectRefusal("a part-paid bill cannot be voided", "BILL_PAID", () =>
    prisma.$transaction((tx) => voidBill(tx, e.id, "Check", ACTOR))
  );
  await expectRefusal("nor can a paid one", "INVALID_STATUS", () =>
    prisma.$transaction((tx) => voidBill(tx, a.id, "Check", ACTOR))
  );

  // ── The database refuses ─────────────────────────────────────────────────
  const live = await prisma.billPaymentAllocation.findFirstOrThrow({ where: { paymentId: p1.id } });
  await expectDbRefusal("a payment row cannot be deleted", /never deleted/, `DELETE FROM "supplier_payments" WHERE "id" = $1`, p1.id);
  await expectDbRefusal(
    "a recorded payment cannot be edited",
    /cannot be edited/,
    `UPDATE "supplier_payments" SET "amount" = 1 WHERE "id" = $1`,
    p1.id
  );
  await expectDbRefusal(
    "a payment to a customer is refused",
    /must be to a supplier/,
    `INSERT INTO "supplier_payments" ("id", "contactId", "date", "amount", "bankAccountId", "journalEntryId", "updatedAt")
     VALUES (gen_random_uuid()::text, $1, '2026-10-09', 1, $2, $3, now())`,
    customer.id,
    bank1200,
    p1.journalEntryId
  );
  await expectDbRefusal(
    "a bill cannot be paid beyond its total",
    /beyond its total/,
    `INSERT INTO "bill_payment_allocations" ("id", "paymentId", "billId", "amount", "date") VALUES (gen_random_uuid()::text, $1, $2, 0.01, '2026-10-09')`,
    p4.id,
    a.id
  );
  await expectDbRefusal(
    "a payment cannot be allocated beyond its amount",
    /beyond its amount/,
    `INSERT INTO "bill_payment_allocations" ("id", "paymentId", "billId", "amount", "date") VALUES (gen_random_uuid()::text, $1, $2, 20.01, '2026-10-09')`,
    p4.id,
    e.id
  );
  await expectDbRefusal(
    "a draft bill cannot be paid",
    /approved, unvoided bill/,
    `INSERT INTO "bill_payment_allocations" ("id", "paymentId", "billId", "amount", "date") VALUES (gen_random_uuid()::text, $1, $2, 1, '2026-10-09')`,
    p4.id,
    draft.id
  );
  await expectDbRefusal(
    "another supplier's bill cannot be paid",
    /different supplier/,
    `INSERT INTO "bill_payment_allocations" ("id", "paymentId", "billId", "amount", "date") VALUES (gen_random_uuid()::text, $1, $2, 1, '2026-10-09')`,
    p4.id,
    theirs.id
  );
  await expectDbRefusal(
    "an allocation cannot predate its documents",
    /dated before/,
    `INSERT INTO "bill_payment_allocations" ("id", "paymentId", "billId", "amount", "date") VALUES (gen_random_uuid()::text, $1, $2, 1, '2026-10-01')`,
    p4.id,
    e.id
  );
  await expectDbRefusal("an allocation cannot be deleted", /never deleted/, `DELETE FROM "bill_payment_allocations" WHERE "id" = $1`, live.id);
  await expectDbRefusal(
    "an allocation cannot be edited",
    /not edited/,
    `UPDATE "bill_payment_allocations" SET "amount" = 1 WHERE "id" = $1`,
    live.id
  );
  await expectDbRefusal(
    "a live payment's allocation cannot be released",
    /still live/,
    `UPDATE "bill_payment_allocations" SET "releasedOn" = '2026-10-31' WHERE "id" = $1`,
    live.id
  );
  await expectDbRefusal(
    "a bill with payments cannot be voided",
    /payments allocated/,
    `UPDATE "bills" SET "status" = 'VOID' WHERE "id" = $1`,
    e.id
  );

  // ── Voiding a payment ────────────────────────────────────────────────────
  const voided = await prisma.$transaction((tx) => voidSupplierPayment(tx, p1.id, "Check: recorded twice", ACTOR));
  const today = calendarDateKey(new Date(), BUSINESS_TIME_ZONE);
  const released = await prisma.billPaymentAllocation.findUniqueOrThrow({ where: { id: live.id } });
  check("a void keeps the payment", voided.status === "VOID" && voided.voidedAt !== null);
  check("and reverses its journal", (await prisma.journalEntry.count({ where: { reversesId: p1.journalEntryId } })) === 1);
  check("its allocation is released on the day of the void", released.releasedOn !== null && ledgerDateKey(released.releasedOn) === today);
  check("the bill is owed again", (await status(a.id)) === "PART_PAID" && (await paidOn(a.id)) === 4999);
  await expectRefusal("a void is final", "INVALID_STATUS", () =>
    prisma.$transaction((tx) => voidSupplierPayment(tx, p1.id, "Again", ACTOR))
  );

  // ── Aged creditors ───────────────────────────────────────────────────────
  const now = await loadAgedCreditors(prisma, toLedgerDate(today));
  const row = now.rows.find((r) => r.contactId === supplier.id);
  // Owed: A 100.00 + E 30.00 = 130.00; on account: p4 20.00.
  const owed = row ? row.current + row.days1to30 + row.days31to60 + row.days61to90 + row.over90 : -1;
  check("aged creditors shows what is still owed", owed === 13000, String(owed));
  check("and money paid on account against it", row?.unusedCredit === 2000 && row?.balance === 11000, JSON.stringify(row?.balance));
  check(
    "it still agrees with trade creditors (2100)",
    now.difference === agedBefore.difference,
    `${agedBefore.difference} before, ${now.difference} after`
  );
  const past = await loadAgedCreditors(prisma, toLedgerDate("2026-10-31"));
  const pastRow = past.rows.find((r) => r.contactId === supplier.id);
  const pastOwed = pastRow ? pastRow.current + pastRow.days1to30 + pastRow.days31to60 + pastRow.days61to90 + pastRow.over90 : -1;
  check("as at a date before the void, the voided payment still counted", pastOwed === 3000, String(pastOwed));
  const early = await loadAgedCreditors(prisma, toLedgerDate("2026-10-04"));
  const earlyRow = early.rows.find((r) => r.contactId === supplier.id);
  check("as at a date before any payment, every bill is owed in full", earlyRow?.balance === 39999, JSON.stringify(earlyRow?.balance));

  // ── Paying bills from the bank statement ─────────────────────────────────
  const taken = new Set((await prisma.ledgerAccount.findMany({ select: { code: true } })).map((x) => x.code));
  const code = Array.from({ length: 80 }, (_, i) => String(1220 + i)).find((x) => !taken.has(x))!;
  const ledger = await prisma.ledgerAccount.create({ data: { code, name: `Supplier check ${RUN}`, type: "ASSET" } });
  const number = String(RUN).slice(-8);
  const bankAccount = await prisma.$transaction((tx) =>
    createBankAccount(tx, { name: `Supplier check ${RUN}`, ledgerAccountId: ledger.id, sortCode: "309950", accountNumber: number }, ACTOR)
  );
  const f = await bill(supplier.id, `PMF${RUN}`, "75.00", "2026-10-10");
  const g = await bill(supplier.id, `PMG${RUN}`, "30.00", "2026-10-10");
  const rows: [string, string, string, string, string][] = [
    ["15/10/2026", "FPI", `PAPER MILL ${RUN} REFUND`, "", "4.20"],
    ["14/10/2026", "DEB", "STAMPS", "4.20", ""],
    ["13/10/2026", "FPO", `PAPER MILL ${RUN}`, "30.00", ""],
    ["12/10/2026", "FPO", `PAPER MILL PMF${RUN}`, "75.00", ""],
  ];
  let balance = 100000;
  const withBalance = [...rows]
    .reverse()
    .map((r) => {
      balance += toPence(r[4] || "0") - toPence(r[3] || "0");
      return [...r, (balance / 100).toFixed(2)];
    })
    .reverse();
  const csv = [
    "Transaction Date,Transaction Type,Sort Code,Account Number,Transaction Description,Debit Amount,Credit Amount,Balance",
    ...withBalance.map(([dt, t, desc, out, inn, bal]) => `${dt},${t},'30-99-50,${number},"${desc}",${out},${inn},${bal}`),
  ].join("\r\n");
  await prisma.$transaction((tx) => importStatement(tx, bankAccount.id, { fileName: "october.csv", bytes: new TextEncoder().encode(csv) }, ACTOR));

  const view = await reconcileView(prisma, bankAccount.id);
  const lineFor = (text: string) => view.lines.find((l) => l.description === text)!;
  const suggestionFor = (text: string) => view.suggestions.find((s) => s.statementLineId === lineFor(text).id)!;
  const quoted = suggestionFor(`PAPER MILL PMF${RUN}`);
  check("money out quoting a bill and paying it exactly is applied automatically", quoted.auto?.kind === "BILL" && quoted.auto.billIds[0] === f.id);
  check("money out that only names the supplier is suggested, not applied", suggestionFor(`PAPER MILL ${RUN}`).auto === null);
  check("open bills are offered on the reconcile screen", view.openBills.some((x) => x.id === g.id));

  const auto = await prisma.$transaction((tx) => autoReconcile(tx, bankAccount.id, ACTOR), slow);
  check("auto-reconcile records the supplier payment", auto.matched === 1 && auto.paymentsRecorded === 1, JSON.stringify(auto));
  check("the bill it paid is PAID", (await status(f.id)) === "PAID");
  const fromBank = await prisma.supplierPayment.findFirstOrThrow({
    where: { allocations: { some: { billId: f.id } } },
    include: { journalEntry: { include: { lines: true } } },
  });
  check(
    "dated on the statement day, from that bank account",
    ledgerDateKey(fromBank.date) === "2026-10-12" && fromBank.bankAccountId === ledger.id
  );

  const named = lineFor(`PAPER MILL ${RUN}`);
  const manual = await prisma.$transaction((tx) =>
    reconcileWithBills(tx, { bankAccountId: bankAccount.id, statementLineId: named.id, billIds: [g.id] }, ACTOR)
  );
  check("a line tagged to a bill by hand pays it", (await status(g.id)) === "PAID" && !!manual.supplierPaymentId);
  await expectRefusal("money in cannot pay a bill", "NOT_MONEY_OUT", () =>
    prisma.$transaction((tx) =>
      reconcileWithBills(
        tx,
        { bankAccountId: bankAccount.id, statementLineId: lineFor(`PAPER MILL ${RUN} REFUND`).id, billIds: [b.id] },
        ACTOR
      )
    )
  );
  await expectRefusal("trade creditors is not a spend account", "USE_BILLS", () =>
    prisma.$transaction((tx) =>
      createAndReconcile(tx, { bankAccountId: bankAccount.id, statementLineId: lineFor("STAMPS").id, accountId: creditors }, ACTOR)
    )
  );
  await expectRefusal("a payment the bank has matched cannot be voided", "RECONCILED", () =>
    prisma.$transaction((tx) => voidSupplierPayment(tx, manual.supplierPaymentId, "Check", ACTOR))
  );
  await prisma.$transaction((tx) => unreconcile(tx, manual.reconciliation.id, ACTOR));
  await prisma.$transaction((tx) => voidSupplierPayment(tx, manual.supplierPaymentId, "Check: unmatched first", ACTOR));
  check("once unmatched it can be, and the bill is owed again", (await status(g.id)) === "APPROVED");

  // ── Retention and anonymisation ──────────────────────────────────────────
  const old = await prisma.contact.create({ data: { name: `Old paper supplier ${RUN}`, type: "SUPPLIER" } });
  const oldBill = await bill(old.id, "OLD-PAID-1", "12.00", "2015-06-01");
  const oldPayment = await prisma.$transaction((tx) =>
    recordSupplierPayment(
      tx,
      {
        contactId: old.id,
        date: toLedgerDate("2015-07-01"),
        amount: toPence("12.00"),
        notes: "Paid to Jane's account",
        allocations: [{ billId: oldBill.id }],
      },
      ACTOR
    )
  );
  const [until] = await prisma.$queryRaw<{ until: string }[]>`SELECT contact_retention_until(${old.id})::text AS until`;
  check("a supplier payment's date counts toward retention", /^202[12]-/.test(until.until), until.until);
  await prisma.$transaction((tx) =>
    anonymiseContact(tx, { contactId: old.id, reason: "Check: past retention", actor: ACTOR, ipAddress: null })
  );
  const scrubbed = await prisma.supplierPayment.findUniqueOrThrow({ where: { id: oldPayment.id } });
  check("anonymising clears a supplier payment's notes", scrubbed.notes === null);

  // ── Report ────────────────────────────────────────────────────────────────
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
