/**
 * Integration check for company credit cards against a real Postgres: a card
 * set up beside the bank accounts (src/lib/accounting/statements.ts), a card
 * statement with one signed amount column imported, and its lines reconciled
 * (src/lib/accounting/reconciliation.ts) — purchases posted to their cost, a
 * supplier's bill paid by card, a refund, and the repayment from the bank
 * matched from both statements but posted once.
 *
 * Never point this at production. See prisma/checks/README.md.
 *
 *   DATABASE_URL=postgresql://… npx tsx prisma/checks/card-statement-service.ts
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { toPence } from "@/lib/money";
import { AccountingError } from "@/lib/accounting/errors";
import { toLedgerDate } from "@/lib/accounting/dates";
import { toMilli } from "@/lib/accounting/sales";
import { approveBill, createDraftBill } from "@/lib/accounting/bills";
import { approveInvoice, createDraftInvoice } from "@/lib/accounting/invoices";
import { recordReceipt } from "@/lib/accounting/payments";
import {
  bankPosition,
  createBankAccount,
  importStatement,
  previewStatement,
  undoStatementImport,
  updateBankAccount,
} from "@/lib/accounting/statements";
import {
  createAndReconcile,
  reconcile,
  reconcileView,
  reconcileWithBills,
  reconcileWithReceipt,
} from "@/lib/accounting/reconciliation";
import { serializeBankAccount } from "@/lib/accounting/serialize";
import type { AuditActor } from "@/lib/audit";
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

const ACTOR: AuditActor = { type: "SYSTEM", label: "card statement check" };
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
    const actual = error instanceof AccountingError ? error.code : `${error}`.slice(0, 160);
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

const bytes = (text: string) => new TextEncoder().encode(text);

/** Debit minus credit on an account, over posted journals: how a bank or card balance reads. */
async function ledgerBalance(accountId: string): Promise<number> {
  const sum = await prisma.journalLine.aggregate({
    where: { accountId, entry: { status: "POSTED" } },
    _sum: { debit: true, credit: true },
  });
  return toPence(sum._sum.debit ?? 0) - toPence(sum._sum.credit ?? 0);
}

async function journalOf(entryId: string) {
  const lines = await prisma.journalLine.findMany({ where: { entryId }, include: { account: { select: { code: true } } } });
  return lines.map((l) => `${toPence(l.debit) > 0 ? "Dr" : "Cr"} ${l.account.code} ${toPence(l.debit) + toPence(l.credit)}`).sort();
}

async function main() {
  console.log("\nCard statement check\n");

  // ── Ledger accounts of its own: a card (20xx) and a bank (12xx) ───────────
  const taken = new Set((await prisma.ledgerAccount.findMany({ select: { code: true } })).map((a) => a.code));
  const free = (from: number, count: number) => Array.from({ length: count }, (_, i) => String(from + i)).find((c) => !taken.has(c))!;
  const cardLedger = await prisma.ledgerAccount.create({
    data: { code: free(2060, 40), name: `Card check ${RUN}`, type: "LIABILITY" },
  });
  const bankLedger = await prisma.ledgerAccount.create({
    data: { code: free(1220, 80), name: `Card check bank ${RUN}`, type: "ASSET" },
  });
  const code = async (c: string) => (await prisma.ledgerAccount.findUniqueOrThrow({ where: { code: c } })).id;
  const software = await code("6400");
  const travel = await code("6300");
  const number = String(RUN).slice(-8);

  // ── Setting a card up ─────────────────────────────────────────────────────
  await expectRefusal("a card does not book to a 12xx bank account", "NOT_A_CARD_ACCOUNT", () =>
    prisma.$transaction((tx) =>
      createBankAccount(tx, { name: "x", kind: "CREDIT_CARD", ledgerAccountId: bankLedger.id, cardLastFour: "4242" }, ACTOR)
    )
  );
  await expectRefusal("a bank account does not book to a 20xx card account", "NOT_A_BANK_ACCOUNT", () =>
    prisma.$transaction((tx) =>
      createBankAccount(tx, { name: "x", ledgerAccountId: cardLedger.id, sortCode: "309950", accountNumber: number }, ACTOR)
    )
  );
  await expectRefusal("a whole card number is refused", "INVALID_CARD_DIGITS", () =>
    prisma.$transaction((tx) =>
      createBankAccount(tx, { name: "x", kind: "CREDIT_CARD", ledgerAccountId: cardLedger.id, cardLastFour: "4111111111111111" }, ACTOR)
    )
  );
  await expectRefusal("a card takes no sort code", "NOT_FOR_A_CARD", () =>
    prisma.$transaction((tx) =>
      createBankAccount(
        tx,
        { name: "x", kind: "CREDIT_CARD", ledgerAccountId: cardLedger.id, cardLastFour: "4242", sortCode: "309950", accountNumber: number },
        ACTOR
      )
    )
  );
  const noticeBefore = (await prisma.companySettings.findFirstOrThrow()).bankDetailsChangedAt;
  const card = await prisma.$transaction((tx) =>
    createBankAccount(tx, { name: `Company card ${RUN}`, kind: "CREDIT_CARD", ledgerAccountId: cardLedger.id, cardLastFour: "4242" }, ACTOR)
  );
  check(
    "the card is stored with its last four digits and nothing else",
    card.kind === "CREDIT_CARD" && card.cardLastFour === "4242" && card.sortCode === null && card.accountNumber === null && card.accountNumberIdx === null
  );
  check("it goes out as a card ending in those digits", serializeBankAccount(card).details === "Credit card ending 4242");
  const created = await prisma.auditLog.findFirstOrThrow({ where: { action: "bank_account.create", entityId: card.id } });
  const after = created.after as Record<string, unknown>;
  check("its creation is audited", after.kind === "CREDIT_CARD" && after.cardLastFour === "4242" && after.accountNumber === null);
  check(
    "adding a card is not a change of the company's bank details",
    (await prisma.companySettings.findFirstOrThrow()).bankDetailsChangedAt?.getTime() === noticeBefore?.getTime()
  );
  await expectRefusal("one card per ledger account", "ALREADY_LINKED", () =>
    prisma.$transaction((tx) =>
      createBankAccount(tx, { name: "again", kind: "CREDIT_CARD", ledgerAccountId: cardLedger.id, cardLastFour: "1111" }, ACTOR)
    )
  );
  await expectRefusal("a card cannot be given a sort code later", "NOT_FOR_A_CARD", () =>
    prisma.$transaction((tx) => updateBankAccount(tx, card.id, { sortCode: "309950" }, ACTOR))
  );
  const replaced = await prisma.$transaction((tx) => updateBankAccount(tx, card.id, { cardLastFour: "9001" }, ACTOR));
  check("a replacement card changes the digits", replaced.cardLastFour === "9001" && replaced.detailsChanged === false);

  const bank = await prisma.$transaction((tx) =>
    createBankAccount(tx, { name: `Card check bank ${RUN}`, ledgerAccountId: bankLedger.id, sortCode: "309950", accountNumber: number }, ACTOR)
  );
  await expectRefusal("a bank account takes no card digits", "NOT_FOR_A_BANK_ACCOUNT", () =>
    prisma.$transaction((tx) => updateBankAccount(tx, bank.id, { cardLastFour: "4242" }, ACTOR))
  );

  // ── A supplier's bill and a customer's invoice, both open ─────────────────
  const supplierName = `Card Stationer ${RUN}`;
  const supplier = await prisma.contact.create({ data: { name: supplierName, type: "SUPPLIER" } });
  const bill = await prisma.$transaction(async (tx) => {
    const draft = await createDraftBill(
      tx,
      {
        contactId: supplier.id,
        supplierReference: `CS-${RUN}`,
        issueDate: toLedgerDate("2026-10-01"),
        lines: [{ description: "Paper", quantity: toMilli("1"), unitPrice: toPence("120.00"), accountId: software }],
      },
      ACTOR
    );
    return approveBill(tx, draft.id, ACTOR);
  });
  const customerName = `Card Check Customer ${RUN}`;
  const customer = await prisma.contact.create({ data: { name: customerName } });
  const invoice = await prisma.$transaction(async (tx) => {
    const draft = await createDraftInvoice(
      tx,
      {
        contactId: customer.id,
        issueDate: toLedgerDate("2026-10-01"),
        lines: [{ name: "Consultation", unit: "day", quantity: toMilli("1"), unitPrice: toPence("15.50") }],
      },
      ACTOR
    );
    return approveInvoice(tx, draft.id, ACTOR);
  });

  // ── The card statement: one amount column, purchases positive, balance owed ─
  const csv = [
    "Date,Description,Amount,Balance",
    "03/10/2026,GITHUB INC,40.00,40.00",
    `05/10/2026,"${supplierName.toUpperCase()}, CS-${RUN}",120.00,160.00`,
    "10/10/2026,TRAINLINE,65.50,225.50",
    // Names a customer and their invoice's exact amount: still not a receipt, on a card.
    `12/10/2026,${customerName.toUpperCase()} ${invoice.number} REFUND,-15.50,210.00`,
    "20/10/2026,PAYMENT RECEIVED - THANK YOU,-160.00,50.00",
  ].join("\r\n");

  const unsure = await previewStatement(prisma, card.id, bytes(csv), { amountSign: null });
  check(
    "with the sign not said the preview asks which way round it is, and reads no lines",
    unsure.columnProblems.length === 1 && /positive amount/.test(unsure.columnProblems[0].message) && unsure.lines.length === 0,
    JSON.stringify(unsure.columnProblems)
  );
  await expectRefusal("and the import is refused until someone says", "BAD_COLUMNS", () =>
    prisma.$transaction((tx) =>
      importStatement(tx, card.id, { fileName: "card.csv", bytes: bytes(csv), profile: { amountSign: null } }, ACTOR)
    )
  );
  const plain = await previewStatement(prisma, card.id, bytes(csv));
  check(
    "a new card reads the company card's layout with no set-up: purchases are money out",
    plain.columnProblems.length === 0 && plain.lines[0]?.amount === -4000 && plain.lines[0]?.balance === null,
    JSON.stringify(plain.columnProblems)
  );

  const profile = { ...unsure.profile, columns: { ...unsure.profile.columns, balance: "Balance" }, amountSign: "OUT_POSITIVE", balanceOwed: true };
  const preview = await previewStatement(prisma, card.id, bytes(csv), profile);
  check(
    "purchases read as money out, the refund and the repayment as money in",
    JSON.stringify(preview.lines.map((l) => l.amount)) === JSON.stringify([-4000, -12000, -6550, 1550, 16000]),
    JSON.stringify(preview.lines.map((l) => l.amount))
  );
  check(
    "what is owed is a negative balance that follows on every line",
    preview.balances.breaks.length === 0 && preview.balances.opening === 0 && preview.balances.closing === -5000,
    JSON.stringify(preview.balances)
  );
  check("the preview wrote nothing", (await prisma.statementLine.count({ where: { bankAccountId: card.id } })) === 0);

  const { batch } = await prisma.$transaction((tx) =>
    importStatement(tx, card.id, { fileName: "card-october.csv", bytes: bytes(csv), profile }, ACTOR)
  );
  check("five lines imported", batch.lineCount === 5);
  const again = await previewStatement(prisma, card.id, bytes(csv));
  check(
    "how the file was read is remembered for the card, and the same file is all duplicates",
    again.columnProblems.length === 0 && again.profile.amountSign === "OUT_POSITIVE" && again.counts.duplicates === 5 && again.counts.toImport === 0
  );
  await expectRefusal("the same file twice is refused", "NOTHING_NEW", () =>
    prisma.$transaction((tx) => importStatement(tx, card.id, { fileName: "card-october.csv", bytes: bytes(csv) }, ACTOR))
  );
  const start = await bankPosition(prisma, card);
  check("the statement says £50.00 is owed; the books nothing yet", start.statementBalance === -5000 && start.booksBalance === 0 && start.unreconciled === 5);

  // ── What the engine offers ────────────────────────────────────────────────
  const view = await reconcileView(prisma, card.id);
  const lineBy = (text: string) => view.lines.find((l) => l.description.includes(text))!;
  const suggestionFor = (lineId: string) => view.suggestions.find((s) => s.statementLineId === lineId)!;
  const github = lineBy("GITHUB");
  const paper = lineBy("CARD STATIONER");
  const train = lineBy("TRAINLINE");
  const refund = lineBy("REFUND");
  const repayment = lineBy("PAYMENT RECEIVED");
  check("no invoices are offered on a card", view.openInvoices.length === 0);
  check(
    "money in naming a customer's invoice is not offered as their payment",
    suggestionFor(refund.id).candidates.every((c) => c.kind !== "INVOICE"),
    JSON.stringify(suggestionFor(refund.id).candidates)
  );
  const billPick = suggestionFor(paper.id).candidates.find((c) => c.kind === "BILL");
  check(
    "the purchase quoting a supplier's bill is offered as its payment",
    billPick?.kind === "BILL" && billPick.billIds.length === 1 && billPick.billIds[0] === bill.id,
    JSON.stringify(suggestionFor(paper.id).candidates)
  );

  // ── Purchases ─────────────────────────────────────────────────────────────
  const spent = await prisma.$transaction((tx) =>
    createAndReconcile(tx, { bankAccountId: card.id, statementLineId: github.id, accountId: software }, ACTOR)
  );
  check(
    "a purchase debits its cost and credits the card",
    JSON.stringify(await journalOf(spent.journalEntryId)) === JSON.stringify([`Cr ${cardLedger.code} 4000`, "Dr 6400 4000"]),
    JSON.stringify(await journalOf(spent.journalEntryId))
  );
  await expectRefusal("a line is not posted to the card's own account", "SAME_ACCOUNT", () =>
    prisma.$transaction((tx) => createAndReconcile(tx, { bankAccountId: card.id, statementLineId: train.id, accountId: cardLedger.id }, ACTOR))
  );
  await prisma.$transaction((tx) => createAndReconcile(tx, { bankAccountId: card.id, statementLineId: train.id, accountId: travel }, ACTOR));

  // ── A bill paid by card ───────────────────────────────────────────────────
  const paid = await prisma.$transaction((tx) =>
    reconcileWithBills(tx, { bankAccountId: card.id, statementLineId: paper.id, billIds: [bill.id] }, ACTOR)
  );
  const payment = await prisma.supplierPayment.findUniqueOrThrow({ where: { id: paid.supplierPaymentId } });
  check("the supplier payment is recorded as paid from the card", payment.bankAccountId === cardLedger.id && toPence(payment.amount) === 12000);
  check(
    "it debits trade creditors and credits the card",
    JSON.stringify(await journalOf(payment.journalEntryId)) === JSON.stringify([`Cr ${cardLedger.code} 12000`, "Dr 2100 12000"]),
    JSON.stringify(await journalOf(payment.journalEntryId))
  );
  check("and the bill is paid", (await prisma.bill.findUniqueOrThrow({ where: { id: bill.id } })).status === "PAID");

  // ── Money in on a card is never a customer's payment ──────────────────────
  await expectRefusal("a customer's payment cannot be recorded from a card line", "NOT_A_BANK_ACCOUNT", () =>
    prisma.$transaction((tx) => reconcileWithReceipt(tx, { statementLineId: refund.id, contactId: customer.id }, ACTOR))
  );
  await expectRefusal("nor straight into the card's ledger account", "NOT_A_BANK_ACCOUNT", () =>
    prisma.$transaction((tx) =>
      recordReceipt(tx, { contactId: customer.id, date: toLedgerDate("2026-10-12"), amount: 1550, bankAccountId: cardLedger.id }, ACTOR)
    )
  );
  await expectDbRefusal(
    "and the database refuses a customer payment into a card account",
    /not a live bank account \(12xx\)/,
    `INSERT INTO customer_payments (id, kind, status, "contactId", date, amount, "bankAccountId", "journalEntryId", "updatedAt")
     VALUES ($1, 'RECEIPT', 'POSTED', $2, DATE '2026-10-12', 15.50, $3, $4, now())`,
    `card-check-${RUN}`,
    customer.id,
    cardLedger.id,
    spent.journalEntryId
  );
  const refunded = await prisma.$transaction((tx) =>
    createAndReconcile(tx, { bankAccountId: card.id, statementLineId: refund.id, accountId: travel }, ACTOR)
  );
  check(
    "a refund debits the card and credits the cost",
    JSON.stringify(await journalOf(refunded.journalEntryId)) === JSON.stringify(["Cr 6300 1550", `Dr ${cardLedger.code} 1550`]),
    JSON.stringify(await journalOf(refunded.journalEntryId))
  );
  check(
    "the invoice the refund happened to name is still owed",
    (await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).status === "APPROVED"
  );

  // ── The repayment: on the bank statement and the card statement, posted once ─
  const bankCsv = [
    "Transaction Date,Transaction Type,Sort Code,Account Number,Transaction Description,Debit Amount,Credit Amount,Balance",
    `20/10/2026,DD,'30-99-50,${number},"CARD REPAYMENT ${RUN}",160.00,,840.00`,
  ].join("\r\n");
  await prisma.$transaction((tx) => importStatement(tx, bank.id, { fileName: "bank.csv", bytes: bytes(bankCsv) }, ACTOR));
  const bankLine = await prisma.statementLine.findFirstOrThrow({ where: { bankAccountId: bank.id } });
  const journalsBefore = await prisma.journalEntry.count();
  const repaid = await prisma.$transaction((tx) =>
    createAndReconcile(tx, { bankAccountId: bank.id, statementLineId: bankLine.id, accountId: cardLedger.id }, ACTOR)
  );
  check(
    "from the bank statement, the repayment debits the card and credits the bank",
    JSON.stringify(await journalOf(repaid.journalEntryId)) === JSON.stringify([`Cr ${bankLedger.code} 16000`, `Dr ${cardLedger.code} 16000`]),
    JSON.stringify(await journalOf(repaid.journalEntryId))
  );
  const cardSide = await reconcileView(prisma, card.id);
  const offer = cardSide.suggestions.find((s) => s.statementLineId === repayment.id)!;
  const bookPick = offer.candidates.find((c) => c.kind === "BOOK");
  check(
    "on the card statement the same journal is offered as the match, first",
    offer.candidates[0]?.kind === "BOOK" && bookPick?.kind === "BOOK" && bookPick.journalLineIds.length === 1,
    JSON.stringify(offer.candidates)
  );
  if (bookPick?.kind === "BOOK") {
    await prisma.$transaction((tx) =>
      reconcile(tx, { bankAccountId: card.id, statementLineIds: [repayment.id], journalLineIds: bookPick.journalLineIds }, ACTOR)
    );
  }
  check("so the repayment is in the books once", (await prisma.journalEntry.count()) === journalsBefore + 1);

  // ── Where that leaves the card ────────────────────────────────────────────
  const end = await bankPosition(prisma, card);
  check("every card line is reconciled", end.unreconciled === 0);
  check(
    "the books agree with the statement: £50.00 owed",
    end.booksBalance === -5000 && end.statementBalance === -5000 && (await ledgerBalance(cardLedger.id)) === -5000,
    JSON.stringify(end)
  );
  check("and the bank account is down by the repayment", (await ledgerBalance(bankLedger.id)) === -16000);
  await expectRefusal("a reconciled card import cannot be undone", "RECONCILED", () =>
    prisma.$transaction((tx) => undoStatementImport(tx, batch.id, ACTOR))
  );
  await expectDbRefusal(
    "the database will not turn the card into a bank account",
    /cannot become/,
    `UPDATE bank_accounts SET kind = 'BANK' WHERE id = $1`,
    card.id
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
