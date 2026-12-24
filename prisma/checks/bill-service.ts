/**
 * Integration check for supplier bills (src/lib/accounting/bills.ts and the
 * `_add_bills` migration).
 *
 * Drives the real service against a real Postgres: the journal an approval
 * posts, duplicate supplier references, the accounts a line may use, the
 * immutability of an approved bill and its attachments — and then tries to
 * get round each rule with raw SQL, which is what the triggers are for.
 * Ends with anonymisation of a supplier past retention.
 *
 * Never point this at production. See prisma/checks/README.md.
 *
 *   DATABASE_URL=postgresql://… npx tsx prisma/checks/bill-service.ts
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { toPence } from "@/lib/money";
import { AccountingError } from "@/lib/accounting/errors";
import { toLedgerDate } from "@/lib/accounting/dates";
import { toMilli } from "@/lib/accounting/sales";
import {
  addBillAttachment,
  approveBill,
  asBillError,
  createDraftBill,
  deleteDraftBill,
  removeBillAttachment,
  updateDraftBill,
  voidBill,
} from "@/lib/accounting/bills";
import { anonymiseContact } from "@/lib/accounting/contact-privacy";
import type { AuditActor } from "@/lib/audit";
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

const ACTOR: AuditActor = { type: "SYSTEM", label: "bill-service check" };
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
    const mapped = asBillError(error);
    const actual = mapped instanceof AccountingError ? mapped.code : `${error}`;
    check(label, actual === code, `expected ${code}, got ${actual}`);
  }
}

/**
 * The database must refuse this statement, and for the expected reason: a
 * typo in the SQL would otherwise pass as a refusal.
 */
async function expectDbRefusal(label: string, because: RegExp, sql: string, ...values: unknown[]) {
  try {
    await prisma.$executeRawUnsafe(sql, ...values);
    check(label, false, "the database allowed it");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    check(label, because.test(message), message.split("\n").find((l) => l.trim()) ?? message);
  }
}

const PDF = new TextEncoder().encode("%PDF-1.4\n% bill-service check\n%%EOF\n");
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

async function account(code: string) {
  const found = await prisma.ledgerAccount.findUniqueOrThrow({ where: { code } });
  return found.id;
}

async function main() {
  console.log("\nBill service check\n");

  const supplier = await prisma.contact.create({
    data: { name: `Bill check supplier ${RUN}`, type: "SUPPLIER", paymentTermsDays: 14 },
  });
  const customer = await prisma.contact.create({ data: { name: `Bill check customer ${RUN}`, type: "CUSTOMER" } });
  const software = await account("6400");
  const travel = await account("6300");
  const equipment = await account("1000");
  const debtors = await account("1100");
  const bank = await account("1200");
  const sales = await account("4000");
  const creditors = await account("2100");

  const hosting = { description: "Hosting, October", quantity: toMilli("1"), unitPrice: toPence("120.00"), accountId: software };
  const train = { description: "Train to client", quantity: toMilli("2"), unitPrice: toPence("45.50"), accountId: travel };

  // ── Drafts ────────────────────────────────────────────────────────────────
  const draft = await prisma.$transaction((tx) =>
    createDraftBill(
      tx,
      {
        contactId: supplier.id,
        supplierReference: ` INV-${RUN} `,
        issueDate: toLedgerDate("2026-10-01"),
        lines: [hosting, { ...train, accountId: null }],
      },
      ACTOR
    )
  );
  check("a draft takes the supplier's terms for its due date", draft.dueDate.toISOString().slice(0, 10) === "2026-10-15");
  check("the reference is stored trimmed", draft.supplierReference === `INV-${RUN}`);
  check("the supplier is snapshotted", draft.supplierName === supplier.name);
  check("the total is the priced lines", draft.total.toFixed(2) === "211.00", draft.total.toFixed(2));
  check("a draft may leave a line's account empty", draft.lines[1].accountId === null);

  await expectRefusal("a customer cannot send us a bill", "NOT_A_SUPPLIER", () =>
    prisma.$transaction((tx) =>
      createDraftBill(tx, { contactId: customer.id, issueDate: toLedgerDate("2026-10-01"), lines: [hosting] }, ACTOR)
    )
  );
  await expectRefusal("the same supplier reference cannot be entered twice (any case, any spacing)", "DUPLICATE_BILL", () =>
    prisma.$transaction((tx) =>
      createDraftBill(
        tx,
        { contactId: supplier.id, supplierReference: `inv-${RUN}`, issueDate: toLedgerDate("2026-10-02"), lines: [hosting] },
        ACTOR
      )
    )
  );
  for (const [code, accountId] of [["1100", debtors], ["1200", bank], ["4000", sales], ["2100", creditors]] as const) {
    await expectRefusal(`a line cannot be booked to ${code}`, "INVALID_BILL", () =>
      prisma.$transaction((tx) =>
        createDraftBill(
          tx,
          { contactId: supplier.id, issueDate: toLedgerDate("2026-10-01"), lines: [{ ...hosting, accountId }] },
          ACTOR
        )
      )
    );
  }
  await expectDbRefusal(
    "the database refuses a bank account on a line, whoever writes it",
    /cannot take a bill line/,
    `UPDATE bill_lines SET "accountId" = $1 WHERE "billId" = $2 AND "lineNumber" = 1`,
    bank,
    draft.id
  );
  await expectDbRefusal(
    "the database refuses a line amount that is not quantity × price",
    /bill_lines_amount_check/,
    `UPDATE bill_lines SET amount = 999 WHERE "billId" = $1 AND "lineNumber" = 1`,
    draft.id
  );
  await expectRefusal("approval needs an account on every line", "INVALID_BILL", () =>
    prisma.$transaction((tx) => approveBill(tx, draft.id, ACTOR))
  );
  await expectDbRefusal(
    "the database refuses approving a bill with a line that has no account",
    /needs an account/,
    `UPDATE bills SET status = 'APPROVED', "journalEntryId" = (SELECT id FROM journal_entries WHERE status = 'POSTED' LIMIT 1) WHERE id = $1`,
    draft.id
  );

  const edited = await prisma.$transaction((tx) =>
    updateDraftBill(
      tx,
      draft.id,
      {
        contactId: supplier.id,
        supplierReference: `INV-${RUN}`,
        issueDate: toLedgerDate("2026-10-01"),
        dueDate: toLedgerDate("2026-10-31"),
        lines: [hosting, train, { description: "Laptop", quantity: toMilli("1"), unitPrice: toPence("899.00"), accountId: equipment }],
      },
      ACTOR
    )
  );
  check("editing a draft keeps its own reference free", edited.supplierReference === `INV-${RUN}`);
  check("an explicit due date wins over terms", edited.dueDate.toISOString().slice(0, 10) === "2026-10-31");

  // ── Attachments on a draft ────────────────────────────────────────────────
  const pdf = await prisma.$transaction((tx) => addBillAttachment(tx, draft.id, { fileName: "../acme bill.PDF", bytes: PDF }, ACTOR));
  check("an attachment's type comes from its bytes", pdf.contentType === "application/pdf");
  check("an attachment's name is cleaned", pdf.fileName === "acme bill.pdf", pdf.fileName);
  await expectRefusal("the same file cannot be attached twice", "ALREADY_ATTACHED", () =>
    prisma.$transaction((tx) => addBillAttachment(tx, draft.id, { fileName: "again.pdf", bytes: PDF }, ACTOR))
  );
  await expectRefusal("a file that is not a PDF or image is refused, whatever its name", "BAD_FILE", () =>
    prisma.$transaction((tx) =>
      addBillAttachment(tx, draft.id, { fileName: "bill.pdf", bytes: new TextEncoder().encode("<html><script>") }, ACTOR)
    )
  );
  await expectDbRefusal(
    "the database refuses an attachment whose hash does not match its bytes",
    /bill_attachments_hash_check/,
    `INSERT INTO bill_attachments (id, "billId", "fileName", "contentType", size, sha256, data)
     VALUES (gen_random_uuid()::text, $1, 'x.pdf', 'application/pdf', 3, repeat('0', 64), '\\x010203'::bytea)`,
    draft.id
  );
  await expectDbRefusal(
    "the database refuses a type outside PDF, PNG and JPEG",
    /bill_attachments_type_check/,
    `INSERT INTO bill_attachments (id, "billId", "fileName", "contentType", size, sha256, data)
     VALUES (gen_random_uuid()::text, $1, 'x.html', 'text/html', 3, encode(sha256('\\x010203'::bytea), 'hex'), '\\x010203'::bytea)`,
    draft.id
  );
  const png = await prisma.$transaction((tx) => addBillAttachment(tx, draft.id, { fileName: "photo", bytes: PNG }, ACTOR));
  await prisma.$transaction((tx) => removeBillAttachment(tx, draft.id, png.id, ACTOR));
  check("a draft's attachment can be removed", (await prisma.billAttachment.count({ where: { id: png.id } })) === 0);

  // ── Approval ──────────────────────────────────────────────────────────────
  const approved = await prisma.$transaction((tx) => approveBill(tx, draft.id, ACTOR));
  check("approval moves the bill to APPROVED", approved.status === "APPROVED");
  const journal = await prisma.journalEntry.findUniqueOrThrow({
    where: { id: approved.journalEntryId! },
    include: { lines: { include: { account: true } } },
  });
  check("the journal is posted on the bill date", journal.status === "POSTED" && journal.date.toISOString().startsWith("2026-10-01"));
  check("the journal carries the supplier's reference", journal.reference === `INV-${RUN}`);
  const byCode = Object.fromEntries(journal.lines.map((l) => [l.account.code, `${l.debit.toFixed(2)}/${l.credit.toFixed(2)}`]));
  check(
    "it debits each account and owes creditors the total",
    byCode["6400"] === "120.00/0.00" && byCode["6300"] === "91.00/0.00" && byCode["1000"] === "899.00/0.00" && byCode["2100"] === "0.00/1110.00",
    JSON.stringify(byCode)
  );

  await expectRefusal("an approved bill cannot be edited", "NOT_EDITABLE", () =>
    prisma.$transaction((tx) =>
      updateDraftBill(tx, draft.id, { contactId: supplier.id, issueDate: toLedgerDate("2026-10-01"), lines: [hosting] }, ACTOR)
    )
  );
  await expectRefusal("an approved bill cannot be deleted", "NOT_EDITABLE", () =>
    prisma.$transaction((tx) => deleteDraftBill(tx, draft.id, ACTOR))
  );
  await expectDbRefusal("the database refuses changing an approved bill's total", /cannot be edited/, `UPDATE bills SET total = 1, subtotal = 1 WHERE id = $1`, draft.id);
  await expectDbRefusal("the database refuses changing an approved bill's supplier name", /cannot be edited/, `UPDATE bills SET "supplierName" = 'Someone else' WHERE id = $1`, draft.id);
  await expectDbRefusal("the database refuses deleting an approved bill", /cannot be deleted/, `DELETE FROM bills WHERE id = $1`, draft.id);
  await expectDbRefusal("the database refuses changing an approved bill's lines", /lines cannot be changed/, `UPDATE bill_lines SET description = 'x' WHERE "billId" = $1`, draft.id);
  await expectDbRefusal("the database refuses putting an approved bill back to draft", /cannot go back to draft/, `UPDATE bills SET status = 'DRAFT' WHERE id = $1`, draft.id);
  await expectDbRefusal("the database refuses deleting an approved bill's attachment", /kept as evidence/, `DELETE FROM bill_attachments WHERE id = $1`, pdf.id);
  await expectDbRefusal("the database refuses editing an attachment", /cannot be changed/, `UPDATE bill_attachments SET "fileName" = 'x.pdf' WHERE id = $1`, pdf.id);
  await expectRefusal("the service refuses removing an approved bill's attachment", "NOT_EDITABLE", () =>
    prisma.$transaction((tx) => removeBillAttachment(tx, draft.id, pdf.id, ACTOR))
  );
  const late = await prisma.$transaction((tx) => addBillAttachment(tx, draft.id, { fileName: "remittance.png", bytes: PNG }, ACTOR));
  check("a document can still be attached after approval", Boolean(late.id));
  await prisma.$executeRawUnsafe(`UPDATE bills SET notes = 'Paid by card' WHERE id = $1`, draft.id);
  check("notes may still change on an approved bill", (await prisma.bill.findUniqueOrThrow({ where: { id: draft.id } })).notes === "Paid by card");

  // ── Void ─────────────────────────────────────────────────────────────────
  const voided = await prisma.$transaction((tx) => voidBill(tx, draft.id, "Entered against the wrong supplier", ACTOR));
  check("void moves it to VOID", voided.status === "VOID");
  const reversal = await prisma.journalEntry.findFirst({ where: { reversesId: approved.journalEntryId! } });
  check("void reverses the journal rather than deleting it", Boolean(reversal) && reversal!.status === "POSTED");
  await expectDbRefusal("the database refuses un-voiding", /void is final/, `UPDATE bills SET status = 'APPROVED' WHERE id = $1`, draft.id);
  await expectRefusal("nothing more can be attached to a void bill", "BILL_VOID", () =>
    prisma.$transaction((tx) => addBillAttachment(tx, draft.id, { fileName: "late.pdf", bytes: new TextEncoder().encode("%PDF-late") }, ACTOR))
  );

  const again = await prisma.$transaction((tx) =>
    createDraftBill(
      tx,
      { contactId: supplier.id, supplierReference: `INV-${RUN}`, issueDate: toLedgerDate("2026-10-01"), lines: [hosting] },
      ACTOR
    )
  );
  check("a void bill frees its reference to be entered again", Boolean(again.id));
  await prisma.$transaction((tx) => deleteDraftBill(tx, again.id, ACTOR));
  check("a draft can be deleted", (await prisma.bill.count({ where: { id: again.id } })) === 0);
  await expectRefusal("a draft is deleted, not voided", "INVALID_STATUS", async () => {
    const d = await prisma.$transaction((tx) =>
      createDraftBill(tx, { contactId: supplier.id, issueDate: toLedgerDate("2026-10-01"), lines: [hosting] }, ACTOR)
    );
    try {
      await prisma.$transaction((tx) => voidBill(tx, d.id, "no", ACTOR));
    } finally {
      await prisma.$transaction((tx) => deleteDraftBill(tx, d.id, ACTOR));
    }
  });

  // ── Audit ────────────────────────────────────────────────────────────────
  const audit = await prisma.auditLog.findMany({ where: { entityType: "Bill", entityId: draft.id }, orderBy: { occurredAt: "asc" } });
  check(
    "every step is audited",
    audit.map((a) => a.action).join(" ") === "bill.create bill.update bill.attach bill.attach bill.detach bill.approve bill.attach bill.void",
    audit.map((a) => a.action).join(" ")
  );
  check(
    "no audit row holds an attachment's bytes",
    !audit.some((a) => JSON.stringify([a.before, a.after]).includes('"data"')),
  );
  check("the void records why", audit.find((a) => a.action === "bill.void")?.reason === "Entered against the wrong supplier");

  // ── Retention and anonymisation ──────────────────────────────────────────
  const old = await prisma.contact.create({ data: { name: `Old supplier ${RUN}`, type: "SUPPLIER" } });
  const oldBill = await prisma.$transaction(async (tx) => {
    const d = await createDraftBill(
      tx,
      { contactId: old.id, supplierReference: "OLD-1", issueDate: toLedgerDate("2015-06-01"), lines: [hosting], notes: "Ask for Jane" },
      ACTOR
    );
    await addBillAttachment(tx, d.id, { fileName: "old.pdf", bytes: new TextEncoder().encode(`%PDF-old-${RUN}`) }, ACTOR);
    return approveBill(tx, d.id, ACTOR);
  });
  const [open] = await prisma.$queryRaw<{ open: boolean }[]>`SELECT contact_has_open_documents(${old.id}) AS open`;
  check("an unpaid bill keeps its supplier from being anonymised", open.open === true);
  await prisma.$transaction((tx) => voidBill(tx, oldBill.id, "Check: close it", ACTOR));
  const [until] = await prisma.$queryRaw<{ until: string }[]>`SELECT contact_retention_until(${old.id})::text AS until`;
  // Six years after the end of the financial year holding 1 June 2015, whatever the year start.
  check("a bill's date counts toward retention", /^202[12]-/.test(until.until), until.until);
  await prisma.$transaction((tx) =>
    anonymiseContact(tx, { contactId: old.id, reason: "Check: past retention", actor: ACTOR, ipAddress: null })
  );
  const scrubbed = await prisma.bill.findUniqueOrThrow({ where: { id: oldBill.id }, include: { attachments: { select: { id: true } } } });
  check("anonymising scrubs the supplier snapshot on bills", scrubbed.supplierName === "Anonymised contact" && scrubbed.notes === null);
  check("anonymising removes the supplier's attached documents", scrubbed.attachments.length === 0);

  // ── VAT (roadmap 7.2) ─────────────────────────────────────────────────────
  await prisma.companySettings.update({ where: { id: "default" }, data: { vatRegistered: true } });
  try {
    // £10.13 at 20% is £2.026: ours is £2.03, the supplier printed £2.02.
    const odd = { description: "Domain renewal", quantity: toMilli("1"), unitPrice: toPence("10.13"), accountId: software };
    await expectRefusal("a supplier's VAT more than a penny off is refused", "INVALID_BILL", () =>
      prisma.$transaction((tx) =>
        createDraftBill(tx, { contactId: supplier.id, supplierReference: `VAT-X-${RUN}`, issueDate: toLedgerDate("2026-12-01"), lines: [{ ...odd, vatCode: "S20", vatAmount: toPence("2.10") }] }, ACTOR)
      )
    );
    const vatBill = await prisma.$transaction(async (tx) => {
      const d = await createDraftBill(
        tx,
        {
          contactId: supplier.id,
          supplierReference: `VAT-${RUN}`,
          issueDate: toLedgerDate("2026-12-01"),
          lines: [
            { ...odd, vatCode: "S20", vatAmount: toPence("2.02") },
            { ...hosting, vatCode: "S20" },
            { ...hosting, description: "Cloud services from abroad", vatCode: "RC20" },
          ],
        },
        ACTOR
      );
      return approveBill(tx, d.id, ACTOR);
    });
    check("the bill keeps the supplier's VAT and totals net plus VAT",
      vatBill.lines[0].vatAmount.toFixed(2) === "2.02" && vatBill.vatTotal.toFixed(2) === "26.02" && vatBill.total.toFixed(2) === "276.15",
      `${vatBill.vatTotal} / ${vatBill.total}`);
    const lines = await prisma.journalLine.findMany({ where: { entryId: vatBill.journalEntryId! }, include: { account: true } });
    const vatLine = lines.filter((l) => l.account.code === "2200");
    check("reclaimable VAT is debited to 2200; the reverse charge posts none",
      vatLine.length === 1 && vatLine[0].debit.toFixed(2) === "26.02" && vatLine[0].vatCode === "S20");
    check("creditors are owed the gross", lines.find((l) => l.account.code === "2100")?.credit.toFixed(2) === "276.15");
    check("the reverse-charge line keeps its code for the return", lines.some((l) => l.vatCode === "RC20" && l.debit.toFixed(2) === "120.00"));
    // On a draft: an approved bill's lines are refused by their guard before any CHECK.
    const vatDraft = await prisma.$transaction((tx) =>
      createDraftBill(tx, { contactId: supplier.id, issueDate: toLedgerDate("2026-12-01"), lines: [{ ...odd, vatCode: "S20" }] }, ACTOR)
    );
    await expectDbRefusal("the database refuses a bill line's VAT two pence off", /bill_lines_vat_amount_check/,
      `UPDATE bill_lines SET "vatAmount" = 2.05 WHERE "billId" = $1`, vatDraft.id);
    await expectDbRefusal("the database refuses VAT on a reverse-charge bill line", /bill_lines_vat_amount_check/,
      `UPDATE bill_lines SET "vatCode" = 'RC20' WHERE "billId" = $1`, vatDraft.id);
    await prisma.$transaction((tx) => deleteDraftBill(tx, vatDraft.id, ACTOR));
  } finally {
    await prisma.companySettings.update({ where: { id: "default" }, data: { vatRegistered: false } });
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
