/**
 * Integration check for bank reconciliation
 * (src/lib/accounting/reconciliation.ts) against a real Postgres: a month of
 * Lloyds statement imported, auto-reconcile applying only what is obvious,
 * the rest matched by hand or created, and the rules that keep matches
 * honest — balanced to the penny, one match per book entry, no voiding what
 * the bank has confirmed.
 *
 * Never point this at production. See prisma/checks/README.md.
 *
 *   DATABASE_URL=postgresql://… npx tsx prisma/checks/reconciliation-service.ts
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { toPence } from "@/lib/money";
import { AccountingError } from "@/lib/accounting/errors";
import { toLedgerDate } from "@/lib/accounting/dates";
import { toMilli } from "@/lib/accounting/sales";
import { approveInvoice, createDraftInvoice } from "@/lib/accounting/invoices";
import { loadBankReconciliation } from "@/lib/accounting/bank-reconciliation-query";
import { COMPANY_SETTINGS_ID, postNewJournal } from "@/lib/accounting/posting";
import { recordReceipt, voidPayment } from "@/lib/accounting/payments";
import { createBankAccount, importStatement } from "@/lib/accounting/statements";
import {
  autoReconcile,
  createAndReconcile,
  reconcile,
  reconcileView,
  reconcileWithInvoices,
  unreconcile,
} from "@/lib/accounting/reconciliation";
import type { AuditActor } from "@/lib/audit";
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

const ACTOR: AuditActor = { type: "SYSTEM", label: "reconciliation check" };
const RUN = Date.now();
const slow = { maxWait: 30_000, timeout: 60_000 };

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

async function main() {
  console.log("\nReconciliation check\n");

  // ── A bank account of its own, a customer and four invoices ──────────────
  const taken = new Set((await prisma.ledgerAccount.findMany({ select: { code: true } })).map((a) => a.code));
  const code = Array.from({ length: 80 }, (_, i) => String(1220 + i)).find((c) => !taken.has(c))!;
  const ledger = await prisma.ledgerAccount.create({ data: { code, name: `Reconcile check ${RUN}`, type: "ASSET" } });
  const number = String(RUN).slice(-8);
  const bank = await prisma.$transaction((tx) =>
    createBankAccount(tx, { name: `Reconcile ${RUN}`, ledgerAccountId: ledger.id, sortCode: "309950", accountNumber: number }, ACTOR)
  );
  const expense = await prisma.ledgerAccount.findFirstOrThrow({ where: { type: "EXPENSE", isArchived: false }, orderBy: { code: "asc" } });

  const name = `Acme Frank ${RUN}`;
  const customer = await prisma.contact.create({ data: { name } });
  const other = await prisma.contact.create({ data: { name: `Acme Widgets ${RUN}` } });
  const invoice = (contactId: string, days: string) =>
    prisma.$transaction(async (tx) => {
      const draft = await createDraftInvoice(
        tx,
        {
          contactId,
          issueDate: toLedgerDate("2026-06-01"),
          lines: [{ name: "BI Consultation", unit: "day", quantity: toMilli(days), unitPrice: toPence("500.00") }],
        },
        ACTOR
      );
      return approveInvoice(tx, draft.id, ACTOR);
    });
  const a = await invoice(customer.id, "2.5"); // £1,250
  const b = await invoice(customer.id, "1"); // £500, will only be named
  const c = await invoice(customer.id, "0.6"); // £300
  const d = await invoice(customer.id, "0.4"); // £200

  // A payment already recorded in the books, two days before the bank shows it.
  const prior = await prisma.$transaction((tx) =>
    recordReceipt(tx, { contactId: other.id, date: toLedgerDate("2026-06-09"), amount: toPence("400.00"), bankAccountId: ledger.id }, ACTOR)
  );

  // ── The month's statement, as Lloyds exports it (newest first) ───────────
  const rows: [string, string, string, string, string][] = [
    ["16/06/2026", "DEB", "CARD PAYMENT", "20.00", ""],
    ["15/06/2026", "DEB", "CARD PAYMENT", "20.00", ""],
    ["14/06/2026", "FPI", `${name.toUpperCase()}`, "", "500.00"],
    ["13/06/2026", "FPI", `${name.toUpperCase()} ${c.number} ${d.number}`, "", "500.00"],
    ["12/06/2026", "CHG", "SERVICE CHARGES", "7.50", ""],
    ["11/06/2026", "FPI", `ACME WIDGETS ${RUN}`, "", "400.00"],
    ["10/06/2026", "FPI", `${name.toUpperCase()}, ${a.number}`, "", "1250.00"],
  ];
  // Running balance, oldest first, from £1,000.00.
  let balance = 100000;
  const withBalance = [...rows].reverse().map((r) => {
    balance += toPence(r[4] || "0") - toPence(r[3] || "0");
    return [...r, (balance / 100).toFixed(2)];
  }).reverse();
  const csv = [
    "Transaction Date,Transaction Type,Sort Code,Account Number,Transaction Description,Debit Amount,Credit Amount,Balance",
    ...withBalance.map(([dt, t, desc, out, inn, bal]) => `${dt},${t},'30-99-50,${number},"${desc}",${out},${inn},${bal}`),
  ].join("\r\n");
  await prisma.$transaction((tx) => importStatement(tx, bank.id, { fileName: "june.csv", bytes: new TextEncoder().encode(csv) }, ACTOR));

  // ── What the engine suggests ─────────────────────────────────────────────
  const view = await reconcileView(prisma, bank.id);
  const byText = (text: string) => {
    const line = view.lines.find((l) => l.description === text)!;
    return view.suggestions.find((s) => s.statementLineId === line.id)!;
  };
  check("seven lines to reconcile", view.lines.length === 7);
  check("the payment quoting its invoice is safe to apply", byText(`${name.toUpperCase()}, ${a.number}`).auto?.kind === "INVOICE");
  check("the payment already in the books is safe to apply", byText(`ACME WIDGETS ${RUN}`).auto?.kind === "BOOK");
  const combo = byText(`${name.toUpperCase()} ${c.number} ${d.number}`).auto;
  check("one transfer for two quoted invoices is safe to apply", combo?.kind === "INVOICE" && combo.invoiceIds.length === 2);
  const namedOnly = byText(name.toUpperCase());
  check(
    "a payment that only names the customer is suggested, not applied",
    namedOnly.auto === null && namedOnly.candidates[0]?.confidence === "MEDIUM"
  );
  check("bank charges have nothing to match", byText("SERVICE CHARGES").candidates.length === 0);

  // ── Auto-reconcile ───────────────────────────────────────────────────────
  const auto = await prisma.$transaction((tx) => autoReconcile(tx, bank.id, ACTOR), slow);
  check("auto-reconcile applies exactly the three obvious matches", auto.matched === 3 && auto.paymentsRecorded === 2, JSON.stringify(auto));
  const status = async (id: string) => (await prisma.invoice.findUniqueOrThrow({ where: { id } })).status;
  check("the invoice it quoted is now paid", (await status(a.id)) === "PAID");
  check("both invoices of the combined transfer are paid", (await status(c.id)) === "PAID" && (await status(d.id)) === "PAID");
  check("the merely-named invoice is untouched", (await status(b.id)) === "APPROVED");
  const recorded = await prisma.customerPayment.findFirst({
    where: { contactId: customer.id, amount: "1250.00" },
    include: { journalEntry: true },
  });
  check(
    "the payment it recorded is dated on the statement day, into this bank account",
    recorded?.bankAccountId === ledger.id && recorded.date.toISOString().startsWith("2026-06-10")
  );
  check(
    "matches made automatically say so",
    (await prisma.bankReconciliation.count({ where: { bankAccountId: bank.id, method: "AUTO" } })) === 3
  );

  // ── Learning the payer ───────────────────────────────────────────────────
  // Two lines described like this one have now been this customer's, so the
  // one that only names them — and pays exactly their one open invoice — is
  // no longer a guess.
  const namedLine = view.lines.find((l) => l.description === name.toUpperCase())!;
  const recognised = (await reconcileView(prisma, bank.id)).suggestions.find((s) => s.statementLineId === namedLine.id);
  check(
    "a payer matched twice before is recognised",
    recognised?.auto?.kind === "INVOICE" && recognised.auto.invoiceIds[0] === b.id,
    JSON.stringify(recognised?.candidates[0])
  );
  const again = await prisma.$transaction((tx) => autoReconcile(tx, bank.id, ACTOR), slow);
  check("running it again applies only that", again.matched === 1 && again.paymentsRecorded === 1, JSON.stringify(again));
  check("and pays the invoice", (await status(b.id)) === "PAID");
  const third = await prisma.$transaction((tx) => autoReconcile(tx, bank.id, ACTOR), slow);
  check("a third run finds nothing more to do", third.matched === 0);

  // ── By hand ──────────────────────────────────────────────────────────────
  // A second customer who only names themselves, never seen before.
  const stranger = await prisma.contact.create({ data: { name: `Zebra Quince ${RUN}` } });
  const e = await invoice(stranger.id, "0.2"); // £100
  await prisma.$transaction((tx) =>
    importStatement(
      tx,
      bank.id,
      {
        fileName: "june-late.csv",
        bytes: new TextEncoder().encode(
          [
            "Transaction Date,Transaction Type,Sort Code,Account Number,Transaction Description,Debit Amount,Credit Amount,Balance",
            `17/06/2026,FPI,'30-99-50,${number},"ZEBRA QUINCE ${RUN}",,100.00,`,
          ].join("\r\n")
        ),
      },
      ACTOR
    )
  );
  const strangerView = await reconcileView(prisma, bank.id);
  const strangerLine = strangerView.lines.find((l) => l.description === `ZEBRA QUINCE ${RUN}`)!;
  check(
    "a payer never matched before is suggested, not applied",
    strangerView.suggestions.find((s) => s.statementLineId === strangerLine.id)?.auto === null
  );
  await prisma.$transaction((tx) =>
    reconcileWithInvoices(tx, { bankAccountId: bank.id, statementLineId: strangerLine.id, invoiceIds: [e.id] }, ACTOR)
  );
  check("accepting the suggestion pays the invoice", (await status(e.id)) === "PAID");

  const charges = view.lines.find((l) => l.description === "SERVICE CHARGES")!;
  await expectRefusal("a line cannot be posted to trade debtors", "USE_INVOICES", () =>
    prisma.$transaction(async (tx) => {
      const debtors = await tx.ledgerAccount.findUniqueOrThrow({ where: { code: "1100" } });
      return createAndReconcile(tx, { bankAccountId: bank.id, statementLineId: charges.id, accountId: debtors.id }, ACTOR);
    })
  );
  const created = await prisma.$transaction((tx) =>
    createAndReconcile(tx, { bankAccountId: bank.id, statementLineId: charges.id, accountId: expense.id, memo: "Lloyds service charges" }, ACTOR)
  );
  const chargeJournal = await prisma.journalEntry.findUniqueOrThrow({
    where: { id: created.journalEntryId },
    include: { lines: true },
  });
  check(
    "bank charges are posted Dr expense / Cr bank on the statement day",
    chargeJournal.lines.find((l) => l.accountId === expense.id)?.debit.toFixed(2) === "7.50" &&
      chargeJournal.lines.find((l) => l.accountId === ledger.id)?.credit.toFixed(2) === "7.50" &&
      chargeJournal.date.toISOString().startsWith("2026-06-12")
  );

  // Unmatching keeps the journal; creating again would book it twice.
  await prisma.$transaction((tx) => unreconcile(tx, created.reconciliation.id, ACTOR));
  check("unmatching frees the line", (await prisma.statementLine.findUniqueOrThrow({ where: { id: charges.id } })).reconciledAt === null);
  await expectRefusal("creating again for the same line is refused", "ALREADY_POSTED", () =>
    prisma.$transaction((tx) =>
      createAndReconcile(tx, { bankAccountId: bank.id, statementLineId: charges.id, accountId: expense.id }, ACTOR)
    )
  );
  const rematch = (await reconcileView(prisma, bank.id)).suggestions.find((s) => s.statementLineId === charges.id);
  check("the kept journal is offered as the match", rematch?.auto?.kind === "BOOK");

  // ── The rules ────────────────────────────────────────────────────────────
  const cardLines = view.lines.filter((l) => l.description === "CARD PAYMENT");
  const chargeBankLine = chargeJournal.lines.find((l) => l.accountId === ledger.id)!;
  await expectRefusal("a match must balance to the penny", "NOT_BALANCED", () =>
    prisma.$transaction((tx) =>
      reconcile(tx, { bankAccountId: bank.id, statementLineIds: [cardLines[0].id], journalLineIds: [chargeBankLine.id] }, ACTOR)
    )
  );
  const priorBankLine = await prisma.journalLine.findFirstOrThrow({
    where: { entryId: prior.journalEntryId, accountId: ledger.id },
  });
  await expectRefusal("a book entry is matched once", "ALREADY_RECONCILED", () =>
    prisma.$transaction((tx) =>
      reconcile(tx, { bankAccountId: bank.id, statementLineIds: [charges.id], journalLineIds: [priorBankLine.id] }, ACTOR)
    )
  );
  await expectRefusal("a payment the bank has confirmed cannot be voided", "RECONCILED", () =>
    prisma.$transaction((tx) => voidPayment(tx, prior.id, "check", ACTOR))
  );
  const priorMatch = await prisma.reconciledJournalLine.findUniqueOrThrow({ where: { journalLineId: priorBankLine.id } });
  await prisma.$transaction((tx) => unreconcile(tx, priorMatch.reconciliationId, ACTOR));
  await prisma.$transaction((tx) => voidPayment(tx, prior.id, "Recorded twice", ACTOR));
  check("once unmatched, it can be voided", (await prisma.customerPayment.findUniqueOrThrow({ where: { id: prior.id } })).status === "VOID");
  const afterVoid = await reconcileView(prisma, bank.id);
  check(
    "a voided payment and its reversal are not offered as matches",
    !afterVoid.bookOnly.some((b) => b.entryId === prior.journalEntryId)
  );

  await expectDbRefusal("the database refuses an unbalanced match at commit", () =>
    prisma.$transaction(async (tx) => {
      const r = await tx.bankReconciliation.create({ data: { bankAccountId: bank.id } });
      await tx.reconciledJournalLine.create({ data: { journalLineId: chargeBankLine.id, reconciliationId: r.id } });
      await tx.statementLine.update({ where: { id: cardLines[0].id }, data: { reconciliationId: r.id, reconciledAt: new Date() } });
    })
  );
  await expectDbRefusal("the database refuses matching a line off the bank account", () =>
    prisma.$transaction(async (tx) => {
      const r = await tx.bankReconciliation.create({ data: { bankAccountId: bank.id } });
      const expenseLine = chargeJournal.lines.find((l) => l.accountId === expense.id)!;
      await tx.reconciledJournalLine.create({ data: { journalLineId: expenseLine.id, reconciliationId: r.id } });
    })
  );

  // The two identical card payments: neither is guessed.
  const cards = afterVoid.suggestions.filter((s) => cardLines.some((l) => l.id === s.statementLineId));
  check("identical lines with nothing to tell them apart are left alone", cards.every((s) => s.auto === null));

  // ── Learning where a line is posted ──────────────────────────────────────
  // A description of this run's own, so earlier runs on the same database
  // have taught nothing about it.
  const WORD = String(RUN).replace(/\d/g, (digit) => "ABCDEFGHIJ"[Number(digit)]);
  const statementOf = (fileName: string, lines: [string, string, string][]) =>
    prisma.$transaction((tx) =>
      importStatement(
        tx,
        bank.id,
        {
          fileName,
          bytes: new TextEncoder().encode(
            [
              "Transaction Date,Transaction Type,Sort Code,Account Number,Transaction Description,Debit Amount,Credit Amount,Balance",
              ...lines.map(([date, description, out]) => `${date},DD,'30-99-50,${number},"${description}",${out},,`),
            ].join("\r\n")
          ),
        },
        ACTOR
      )
    );
  const suggestionFor = async (description: string) => {
    const now = await reconcileView(prisma, bank.id);
    const line = now.lines.find((l) => l.description === description)!;
    return { line, suggestion: now.suggestions.find((s) => s.statementLineId === line.id)! };
  };
  await statementOf("july.csv", [
    ["01/07/2026", `${WORD} HOSTING 0701`, "12.00"],
    ["01/08/2026", `${WORD} HOSTING 0801`, "12.00"],
    ["01/09/2026", `${WORD} HOSTING 0901`, "14.00"],
  ]);
  const first = await suggestionFor(`${WORD} HOSTING 0701`);
  check("a line never seen before has nothing suggested", first.suggestion.candidates.length === 0);
  await prisma.$transaction((tx) =>
    createAndReconcile(tx, { bankAccountId: bank.id, statementLineId: first.line.id, accountId: expense.id }, ACTOR)
  );
  const second = await suggestionFor(`${WORD} HOSTING 0801`);
  const once = second.suggestion.candidates[0];
  check(
    "posted once, the same account is suggested for the next one — not applied",
    second.suggestion.auto === null && once?.kind === "CREATE" && once.accountId === expense.id && once.confidence === "MEDIUM",
    JSON.stringify(once)
  );
  const secondMatch = await prisma.$transaction((tx) =>
    createAndReconcile(tx, { bankAccountId: bank.id, statementLineId: second.line.id, accountId: expense.id }, ACTOR)
  );
  const third3 = await suggestionFor(`${WORD} HOSTING 0901`);
  check(
    "posted the same way twice, the next one is sure",
    third3.suggestion.auto?.kind === "CREATE" && third3.suggestion.auto.accountId === expense.id,
    JSON.stringify(third3.suggestion.candidates[0])
  );

  // Unmatching a line takes its lesson away; its journal stays, as before.
  await prisma.$transaction((tx) => unreconcile(tx, secondMatch.reconciliation.id, ACTOR));
  check("an unmatched line no longer counts as a lesson", (await suggestionFor(`${WORD} HOSTING 0901`)).suggestion.auto === null);
  const kept = await suggestionFor(`${WORD} HOSTING 0801`);
  check(
    "a line whose journal is already in the books is matched to it, never posted again",
    kept.suggestion.auto?.kind === "BOOK" && kept.suggestion.candidates.every((c) => c.kind !== "CREATE" || c.confidence !== "HIGH")
  );

  const learned = await prisma.$transaction((tx) => autoReconcile(tx, bank.id, ACTOR), slow);
  // (The service-charges journal kept earlier is re-matched in the same run.)
  check(
    "auto-reconcile re-matches kept journals and posts nothing new for them",
    learned.journalsPosted === 0 &&
      (await prisma.statementLine.findUniqueOrThrow({ where: { id: kept.line.id } })).reconciledAt !== null,
    JSON.stringify(learned)
  );
  const posting = await prisma.$transaction((tx) => autoReconcile(tx, bank.id, ACTOR), slow);
  check("then posts the line it has learned", posting.matched === 1 && posting.journalsPosted === 1, JSON.stringify(posting));
  const autoPosted = await prisma.statementLine.findUniqueOrThrow({
    where: { id: third3.line.id },
    include: {
      reconciliation: { include: { journalLines: { include: { journalLine: { include: { entry: { include: { lines: true } } } } } } } },
    },
  });
  const autoEntry = autoPosted.reconciliation?.journalLines[0]?.journalLine.entry;
  check(
    "the learned posting is Dr the learned account / Cr bank on the statement day, marked automatic",
    autoPosted.reconciliation?.method === "AUTO" &&
      autoEntry?.lines.find((l) => l.accountId === expense.id)?.debit.toFixed(2) === "14.00" &&
      autoEntry.lines.find((l) => l.accountId === ledger.id)?.credit.toFixed(2) === "14.00" &&
      autoEntry.date.toISOString().startsWith("2026-09-01")
  );

  // A habit that changes is put to a person again.
  const elsewhere = await prisma.ledgerAccount.findFirstOrThrow({
    where: { type: "EXPENSE", isArchived: false, id: { not: expense.id } },
    orderBy: { code: "asc" },
  });
  await statementOf("october.csv", [
    ["01/10/2026", `${WORD} HOSTING 1001`, "14.00"],
    ["01/11/2026", `${WORD} HOSTING 1101`, "14.00"],
  ]);
  const october = await suggestionFor(`${WORD} HOSTING 1001`);
  await prisma.$transaction((tx) =>
    createAndReconcile(tx, { bankAccountId: bank.id, statementLineId: october.line.id, accountId: elsewhere.id }, ACTOR)
  );
  const november = await suggestionFor(`${WORD} HOSTING 1101`);
  check(
    "posted somewhere else once, the next one waits for a person with the newest choice first",
    november.suggestion.auto === null &&
      november.suggestion.candidates[0]?.kind === "CREATE" &&
      november.suggestion.candidates[0].accountId === elsewhere.id,
    JSON.stringify(november.suggestion.candidates)
  );

  // ── The reconciliation report ────────────────────────────────────────────
  const june = toLedgerDate("2026-06-30");
  const rep = await loadBankReconciliation(prisma, bank.id, june);
  const sumOf = (rows: { amount: number }[]) => rows.reduce((t, r) => t + r.amount, 0);
  const lines30 = await prisma.statementLine.findMany({ where: { bankAccountId: bank.id, date: { lte: june } } });
  check(
    "report: the statement balance includes lines after the last printed one",
    rep.statementBalance === 100000 + sumOf(lines30.map((l) => ({ amount: toPence(l.amount) }))),
    String(rep.statementBalance)
  );
  check(
    "report: with no opening balance in the books, exactly that is unexplained",
    rep.status === "DIFFERENCE" && rep.difference === -100000,
    JSON.stringify([rep.status, rep.difference])
  );
  // The void is dated the day it was made, after June: the payment was still live then.
  const reversal = await prisma.journalEntry.findFirstOrThrow({ where: { reversesId: prior.journalEntryId } });
  const listsPrior = (r: { notOnStatement: { entryId: string }[] }) =>
    r.notOnStatement.some((l) => l.entryId === prior.journalEntryId || l.entryId === reversal.id);
  check("report: a payment voided later was still outstanding before it", reversal.date > june && listsPrior(rep));
  check(
    "report: once voided, neither it nor its reversal is outstanding",
    !listsPrior(await loadBankReconciliation(prisma, bank.id, reversal.date))
  );
  check("report: the unmatched card payments are", rep.notInBooks.filter((l) => l.label === "CARD PAYMENT").length === 2);

  const equity = await prisma.ledgerAccount.findUniqueOrThrow({ where: { code: "3100" } });
  const post = (date: string, pence: number) =>
    prisma.$transaction((tx) =>
      postNewJournal(
        tx,
        {
          date: toLedgerDate(date),
          memo: "Report check",
          lines: [
            { accountId: ledger.id, debit: Math.max(pence, 0), credit: Math.max(-pence, 0) },
            { accountId: equity.id, debit: Math.max(-pence, 0), credit: Math.max(pence, 0) },
          ],
        },
        ACTOR
      )
    );
  await post("2026-05-31", 100000);
  const opened = await loadBankReconciliation(prisma, bank.id, june);
  check(
    "report: an opening balance typed as a journal explains it",
    opened.difference === 0 && opened.openingBalance === 100000 && opened.status === "ITEMS_TO_POST",
    JSON.stringify([opened.status, opened.difference])
  );

  // Booked in June, on the statement in July, matched since.
  const straddle = await post("2026-06-29", -3300);
  await statementOf("straddle.csv", [["02/07/2026", `${WORD} STRADDLE`, "33.00"]]);
  const straddleLine = await prisma.statementLine.findFirstOrThrow({ where: { bankAccountId: bank.id, description: `${WORD} STRADDLE` } });
  const straddleBook = await prisma.journalLine.findFirstOrThrow({ where: { entryId: straddle.id, accountId: ledger.id } });
  const straddleMatch = await prisma.$transaction((tx) =>
    reconcile(tx, { bankAccountId: bank.id, statementLineIds: [straddleLine.id], journalLineIds: [straddleBook.id] }, ACTOR)
  );
  const inJune = await loadBankReconciliation(prisma, bank.id, june);
  check(
    "report: a payment the bank showed later is outstanding at the earlier date",
    inJune.difference === 0 && inJune.notOnStatement.some((l) => l.id === straddleBook.id && l.clearsOn === "2026-07-02")
  );
  const inJuly = await loadBankReconciliation(prisma, bank.id, toLedgerDate("2026-07-31"));
  check(
    "report: and cleared at the later one",
    inJuly.difference === 0 && !inJuly.notOnStatement.some((l) => l.id === straddleBook.id)
  );
  const days = ["2026-06-12", "2026-06-14", "2026-06-29", "2026-07-01", "2026-09-30", "2026-11-30"];
  const diffs = await Promise.all(days.map(async (day) => (await loadBankReconciliation(prisma, bank.id, toLedgerDate(day))).difference));
  check("report: nothing is unexplained at any date", diffs.every((x) => x === 0), JSON.stringify(diffs));

  // ── Closed periods ───────────────────────────────────────────────────────
  const juneMatch = await prisma.statementLine.findUniqueOrThrow({ where: { id: charges.id } });
  const setLock = (lockDate: Date | null) => prisma.companySettings.update({ where: { id: COMPANY_SETTINGS_ID }, data: { lockDate } });
  const lockBefore = (await prisma.companySettings.findUniqueOrThrow({ where: { id: COMPANY_SETTINGS_ID } })).lockDate;
  await setLock(june);
  try {
    await expectRefusal("a match inside the closed period cannot be undone", "LOCKED_PERIOD", () =>
      prisma.$transaction((tx) => unreconcile(tx, juneMatch.reconciliationId!, ACTOR))
    );
    await expectDbRefusal("nor by clearing the statement line directly", () =>
      prisma.statementLine.update({ where: { id: charges.id }, data: { reconciliationId: null, reconciledAt: null } })
    );
    await expectDbRefusal("nor by deleting the book line or the match directly", () =>
      prisma.bankReconciliation.delete({ where: { id: juneMatch.reconciliationId! } })
    );
    await expectDbRefusal("nor the book line first", () =>
      prisma.$transaction(async (tx) => {
        await tx.reconciledJournalLine.deleteMany({ where: { reconciliationId: juneMatch.reconciliationId! } });
        await tx.statementLine.update({ where: { id: charges.id }, data: { reconciliationId: null, reconciledAt: null } });
        await tx.bankReconciliation.delete({ where: { id: juneMatch.reconciliationId! } });
      })
    );
    await prisma.$transaction((tx) => unreconcile(tx, straddleMatch.id, ACTOR));
    check(
      "a match the bank completed after the lock date can be",
      (await prisma.statementLine.findUniqueOrThrow({ where: { id: straddleLine.id } })).reconciliationId === null
    );
  } finally {
    await setLock(lockBefore);
  }
  await prisma.$transaction((tx) => unreconcile(tx, juneMatch.reconciliationId!, ACTOR));
  check("with the books open again, so can the first", true);

  const audit = await prisma.auditLog.count({ where: { action: "bank.reconcile", entityType: "BankReconciliation" } });
  check("every match is audited", audit >= 5);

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
