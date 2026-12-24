/**
 * Integration check for the invoice service (src/lib/accounting/invoices.ts).
 *
 * The unit tests cover the pure rules; this drives the real service against a
 * real Postgres, which is the only way to prove what the database decides:
 * the number sequence, the journal an approval posts, the immutability of an
 * approved document, and that a void reverses rather than erases.
 *
 * Never point this at production — it raises invoices and posts journals.
 * See prisma/checks/README.md.
 *
 *   DATABASE_URL=postgresql://… npx tsx prisma/checks/invoice-service.ts
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { toPence } from "@/lib/money";
import { AccountingError } from "@/lib/accounting/errors";
import { ledgerDateKey, toLedgerDate } from "@/lib/accounting/dates";
import { SYSTEM_ACCOUNT_CODES } from "@/lib/accounting/chart";
import { toMilli } from "@/lib/accounting/sales";
import {
  approveInvoice,
  createDraftInvoice,
  deleteDraftInvoice,
  markInvoiceSent,
  updateDraftInvoice,
  voidInvoice,
} from "@/lib/accounting/invoices";
import type { AuditActor } from "@/lib/audit";
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

const ACTOR: AuditActor = { type: "SYSTEM", label: "invoice-service check" };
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

/** INV023's line: half a day of consultancy at £500. */
const consultancy = {
  name: "BI Consultation",
  unit: "day",
  quantity: toMilli("0.5"),
  unitPrice: toPence("500.00"),
};

async function main() {
  console.log("\nInvoice service check\n");

  const customer = await prisma.contact.create({
    data: {
      name: `Invoice service check ${RUN}`,
      billingAddress: "Saint Nicholas' Street\nNewcastle upon Tyne NE1 1RF",
      taxId: "GB164369978",
      paymentTermsDays: 30,
    },
  });
  const supplier = await prisma.contact.create({
    data: { name: `Supplier only ${RUN}`, type: "SUPPLIER" },
  });

  // ── Drafts ────────────────────────────────────────────────────────────────
  const draft = await prisma.$transaction((tx) =>
    createDraftInvoice(
      tx,
      {
        contactId: customer.id,
        issueDate: toLedgerDate("2026-08-23"),
        lines: [consultancy],
      },
      ACTOR
    )
  );

  check("draft has no number", draft.number === null && draft.status === "DRAFT");
  check("line priced to £250.00", draft.lines[0].amount.toFixed(2) === "250.00");
  check("invoice totals £250.00", draft.total.toFixed(2) === "250.00");
  check(
    "terms default to the customer's 30 days",
    draft.paymentTermsDays === 30 && ledgerDateKey(draft.dueDate) === "2026-09-22"
  );
  check(
    "customer is snapshotted onto the invoice",
    draft.billToName === customer.name && draft.taxId === "GB164369978"
  );
  check(
    "shipping falls back to the billing address",
    draft.shipToAddress === draft.billToAddress
  );

  await expectRefusal("a supplier cannot be invoiced", "NOT_A_CUSTOMER", () =>
    prisma.$transaction((tx) =>
      createDraftInvoice(
        tx,
        { contactId: supplier.id, issueDate: toLedgerDate("2026-08-23"), lines: [consultancy] },
        ACTOR
      )
    )
  );

  await expectRefusal("a zero quantity is refused", "INVALID_INVOICE", () =>
    prisma.$transaction((tx) =>
      createDraftInvoice(
        tx,
        {
          contactId: customer.id,
          issueDate: toLedgerDate("2026-08-23"),
          lines: [{ ...consultancy, quantity: 0 }],
        },
        ACTOR
      )
    )
  );

  // Editing a draft replaces its lines wholesale.
  const edited = await prisma.$transaction((tx) =>
    updateDraftInvoice(
      tx,
      draft.id,
      {
        contactId: customer.id,
        issueDate: toLedgerDate("2026-08-23"),
        paymentTermsDays: 0,
        reference: "PO-4471",
        lines: [consultancy, { ...consultancy, name: "Workshop", quantity: toMilli("2") }],
      },
      ACTOR
    )
  );
  check("a draft can be re-priced", edited.total.toFixed(2) === "1250.00");
  check(
    "terms of 0 days make it due on the issue date",
    ledgerDateKey(edited.dueDate) === "2026-08-23"
  );
  check("its lines are renumbered from 1", edited.lines.map((l) => l.lineNumber).join() === "1,2");

  // ── Approval ──────────────────────────────────────────────────────────────
  const settingsBefore = await prisma.companySettings.findUniqueOrThrow({ where: { id: "default" } });
  const approved = await prisma.$transaction((tx) => approveInvoice(tx, edited.id, ACTOR));

  const expectedNumber = `${settingsBefore.invoicePrefix}${String(
    settingsBefore.nextInvoiceNumber
  ).padStart(settingsBefore.invoiceNumberPad, "0")}`;
  check(`approval allocates ${expectedNumber}`, approved.number === expectedNumber);
  check("status is approved", approved.status === "APPROVED");

  const settingsAfter = await prisma.companySettings.findUniqueOrThrow({ where: { id: "default" } });
  check(
    "the sequence moves on by one",
    settingsAfter.nextInvoiceNumber === settingsBefore.nextInvoiceNumber + 1
  );

  const journal = await prisma.journalEntry.findUniqueOrThrow({
    where: { id: approved.journalEntryId! },
    include: { lines: { include: { account: true }, orderBy: { lineNumber: "asc" } } },
  });
  const debit = journal.lines.reduce((s, l) => s + toPence(l.debit), 0);
  const credit = journal.lines.reduce((s, l) => s + toPence(l.credit), 0);
  check("the journal is posted", journal.status === "POSTED" && journal.number !== null);
  check("it balances", debit === credit && debit === 125_000, `${debit} vs ${credit}`);
  check(
    "it debits trade debtors",
    journal.lines.some(
      (l) => l.account.code === SYSTEM_ACCOUNT_CODES.TRADE_DEBTORS && toPence(l.debit) === 125_000
    )
  );
  check(
    "it credits sales",
    journal.lines.some(
      (l) => l.account.code === SYSTEM_ACCOUNT_CODES.SALES && toPence(l.credit) === 125_000
    )
  );
  check(
    "it is dated on the issue date, not today",
    ledgerDateKey(journal.date) === "2026-08-23"
  );
  check(
    "it is traceable back to the invoice",
    journal.sourceType === "SYSTEM" && journal.sourceId === `invoice:${approved.id}`
  );

  await expectRefusal("an approved invoice cannot be edited", "NOT_EDITABLE", () =>
    prisma.$transaction((tx) =>
      updateDraftInvoice(
        tx,
        approved.id,
        { contactId: customer.id, issueDate: toLedgerDate("2026-08-23"), lines: [consultancy] },
        ACTOR
      )
    )
  );
  await expectRefusal("nor deleted", "NOT_EDITABLE", () =>
    prisma.$transaction((tx) => deleteDraftInvoice(tx, approved.id, ACTOR))
  );
  await expectRefusal("nor approved twice", "INVALID_STATUS", () =>
    prisma.$transaction((tx) => approveInvoice(tx, approved.id, ACTOR))
  );

  // ── Sending ───────────────────────────────────────────────────────────────
  const sent = await prisma.$transaction((tx) =>
    markInvoiceSent(tx, approved.id, toLedgerDate("2026-09-22"), ACTOR)
  );
  check(
    "sent on is recorded separately from the issue date",
    sent.status === "SENT" && ledgerDateKey(sent.sentAt!) === "2026-09-22"
  );

  // ── Voiding reverses, never erases ────────────────────────────────────────
  const voided = await prisma.$transaction((tx) =>
    voidInvoice(tx, sent.id, "Check run", ACTOR)
  );
  check("the invoice is void", voided.status === "VOID");
  check("it keeps its number", voided.number === expectedNumber);

  const reversal = await prisma.journalEntry.findFirst({
    where: { reversesId: journal.id },
    include: { lines: true },
  });
  check("its journal was reversed", reversal !== null && reversal.status === "POSTED");
  if (reversal) {
    const reversedDebit = reversal.lines.reduce((s, l) => s + toPence(l.debit), 0);
    check("the reversal cancels the sale", reversedDebit === 125_000);
  }

  const netDebtors = await prisma.journalLine.aggregate({
    where: {
      entry: { id: { in: [journal.id, reversal?.id ?? ""] } },
      account: { code: SYSTEM_ACCOUNT_CODES.TRADE_DEBTORS },
    },
    _sum: { debit: true, credit: true },
  });
  check(
    "debtors are back to where they started",
    toPence(netDebtors._sum.debit ?? 0) === toPence(netDebtors._sum.credit ?? 0)
  );

  // ── A second invoice takes the next number ────────────────────────────────
  const second = await prisma.$transaction(async (tx) => {
    const d = await createDraftInvoice(
      tx,
      { contactId: customer.id, issueDate: toLedgerDate("2026-09-01"), lines: [consultancy] },
      ACTOR
    );
    return approveInvoice(tx, d.id, ACTOR);
  });
  check(
    "the next invoice takes the next number",
    second.number === `${settingsAfter.invoicePrefix}${String(settingsAfter.nextInvoiceNumber).padStart(settingsAfter.invoiceNumberPad, "0")}`,
    `${second.number}`
  );

  // ── Every step is audited ─────────────────────────────────────────────────
  const audit = await prisma.auditLog.findMany({
    where: { entityType: "Invoice", entityId: { in: [approved.id] } },
    orderBy: { occurredAt: "asc" },
  });
  check(
    "create, update, approve, send and void are all audited",
    audit.map((a) => a.action).join(" ") ===
      "invoice.create invoice.update invoice.approve invoice.send invoice.void",
    audit.map((a) => a.action).join(" ")
  );
  check(
    "the void records why",
    audit.find((a) => a.action === "invoice.void")?.reason === "Check run"
  );

  // ── VAT (roadmap 7.2) ─────────────────────────────────────────────────────
  // Not registered: a VAT code is refused outright.
  await expectRefusal("before VAT registration a VAT code is refused", "INVALID_INVOICE", () =>
    prisma.$transaction((tx) =>
      createDraftInvoice(tx, { contactId: customer.id, issueDate: toLedgerDate("2026-12-01"), lines: [{ ...consultancy, vatCode: "S20" }] }, ACTOR)
    )
  );

  await prisma.companySettings.update({ where: { id: "default" }, data: { vatRegistered: true, vatNumber: "GB000000000" } });
  try {
    await expectRefusal("once registered, approval needs a VAT code on every line", "INVALID_INVOICE", () =>
      prisma.$transaction(async (tx) => {
        const d = await createDraftInvoice(tx, { contactId: customer.id, issueDate: toLedgerDate("2026-12-01"), lines: [consultancy] }, ACTOR);
        return approveInvoice(tx, d.id, ACTOR);
      })
    );

    const vatDraft = await prisma.$transaction((tx) =>
      createDraftInvoice(
        tx,
        {
          contactId: customer.id,
          issueDate: toLedgerDate("2026-12-01"),
          lines: [
            { ...consultancy, vatCode: "S20" },
            { ...consultancy, unitPrice: toPence("0.13"), quantity: toMilli("1"), vatCode: "S20" },
            { ...consultancy, vatCode: "DRC20S" },
          ],
        },
        ACTOR
      )
    );
    check("VAT is stored per line", vatDraft.lines.map((l) => l.vatAmount.toFixed(2)).join(" ") === "50.00 0.03 0.00",
      vatDraft.lines.map((l) => l.vatAmount.toFixed(2)).join(" "));
    check("the total is net plus VAT", vatDraft.subtotal.toFixed(2) === "500.13" && vatDraft.vatTotal.toFixed(2) === "50.03" && vatDraft.total.toFixed(2) === "550.16",
      `${vatDraft.subtotal} + ${vatDraft.vatTotal} = ${vatDraft.total}`);

    const vatApproved = await prisma.$transaction((tx) => approveInvoice(tx, vatDraft.id, ACTOR));
    const vatJournal = await prisma.journalEntry.findUniqueOrThrow({
      where: { id: vatApproved.journalEntryId! },
      include: { lines: { include: { account: true }, orderBy: { lineNumber: "asc" } } },
    });
    const byCode = (code: string) => vatJournal.lines.filter((l) => l.account.code === code);
    check("debtors are owed the gross", byCode(SYSTEM_ACCOUNT_CODES.TRADE_DEBTORS)[0]?.debit.toFixed(2) === "550.16");
    check("VAT is credited to 2200, tagged S20",
      byCode(SYSTEM_ACCOUNT_CODES.VAT).length === 1 && byCode(SYSTEM_ACCOUNT_CODES.VAT)[0].credit.toFixed(2) === "50.03" && byCode(SYSTEM_ACCOUNT_CODES.VAT)[0].vatCode === "S20");
    check("income lines carry their VAT codes",
      byCode(SYSTEM_ACCOUNT_CODES.SALES).map((l) => `${l.vatCode}:${l.credit.toFixed(2)}`).sort().join(" ") === "DRC20S:250.00 S20:250.13",
      byCode(SYSTEM_ACCOUNT_CODES.SALES).map((l) => `${l.vatCode}:${l.credit.toFixed(2)}`).join(" "));

    const vatVoided = await prisma.$transaction((tx) => voidInvoice(tx, vatApproved.id, "VAT check", ACTOR));
    const reversal = await prisma.journalEntry.findFirstOrThrow({
      where: { reversesId: vatApproved.journalEntryId! },
      include: { lines: { include: { account: true } } },
    });
    check("the void's reversal keeps the VAT codes", vatVoided.status === "VOID" &&
      reversal.lines.some((l) => l.account.code === SYSTEM_ACCOUNT_CODES.VAT && l.debit.toFixed(2) === "50.03" && l.vatCode === "S20"));

    // A draft saved before VAT amounts existed: stored figures that no longer match.
    const stale = await prisma.$transaction((tx) =>
      createDraftInvoice(tx, { contactId: customer.id, issueDate: toLedgerDate("2026-12-01"), lines: [{ ...consultancy, vatCode: "Z0" }] }, ACTOR)
    );
    await prisma.$executeRawUnsafe(`ALTER TABLE invoice_lines DROP CONSTRAINT invoice_lines_vat_amount_check`);
    try {
      await prisma.$executeRawUnsafe(
        `UPDATE invoice_lines SET "vatCode" = 'S20' WHERE "invoiceId" = $1`,
        stale.id
      );
      await expectRefusal("a draft whose stored totals are out of date is not approved", "STALE_FIGURES", () =>
        prisma.$transaction((tx) => approveInvoice(tx, stale.id, ACTOR))
      );
      await prisma.$executeRawUnsafe(`DELETE FROM invoices WHERE id = $1`, stale.id);
    } finally {
      await prisma.$executeRawUnsafe(
        `ALTER TABLE invoice_lines ADD CONSTRAINT invoice_lines_vat_amount_check CHECK ("vatAmount" = round("amount" * "vat_charged_rate"("vatCode"), 2)) NOT VALID`
      );
    }
  } finally {
    await prisma.companySettings.update({ where: { id: "default" }, data: { vatRegistered: false, vatNumber: null } });
  }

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
