/**
 * Integration check for bank accounts in another currency (MC.2): setting one
 * up, importing a naira statement, transfers from the sterling bank, posting at
 * a rate, matching in naira, and the reports agreeing in the account's own
 * currency. Also that the database holds the rules on its own.
 *
 * Never point this at production. See prisma/checks/README.md.
 *
 *   DATABASE_URL=postgresql://… npx tsx prisma/checks/foreign-bank-service.ts
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { randomUUID } from "node:crypto";
import { toPence } from "@/lib/money";
import { toRate } from "@/lib/currency";
import type { AuditActor } from "@/lib/audit";
import { AccountingError } from "@/lib/accounting/errors";
import { toLedgerDate } from "@/lib/accounting/dates";
import { latestRate } from "@/lib/accounting/exchange-rates";
import { readForeign } from "@/lib/accounting/foreign";
import { bankReconciliationNote } from "@/lib/accounting/bank-reconciliation-report";
import { loadBankReconciliation } from "@/lib/accounting/bank-reconciliation-query";
import { recordReceipt } from "@/lib/accounting/payments";
import { recordSupplierPayment } from "@/lib/accounting/supplier-payments";
import { postNewJournal } from "@/lib/accounting/posting";
import { serializeBankAccount } from "@/lib/accounting/serialize";
import { bankPosition, createBankAccount, importStatement, updateBankAccount, type BankAccountInput } from "@/lib/accounting/statements";
import { autoReconcile, createAndReconcile, reconcile, reconcileTransfer, reconcileView, unreconcile } from "@/lib/accounting/reconciliation";

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
const ACTOR: AuditActor = { type: "SYSTEM", label: "foreign-bank check" };
const RUN = Date.now();

let passed = 0;
const failures: string[] = [];
function check(label: string, ok: boolean, detail = "") {
  if (ok) passed++;
  else failures.push(`${label}${detail ? ` — ${detail}` : ""}`);
  console.log(`  ${ok ? "pass" : "FAIL"}  ${label}${ok || !detail ? "" : ` — ${detail}`}`);
}
type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
const run = <T>(fn: (tx: Tx) => Promise<T>) => prisma.$transaction(fn, { maxWait: 30_000, timeout: 60_000 });
async function refused(label: string, code: string, fn: (tx: Tx) => Promise<unknown>) {
  const got = await run(fn).then(() => "allowed", (e) =>
    e instanceof AccountingError ? (e.code === "INVALID_JOURNAL" ? e.problems[0].code : e.code) : `${e}`
  );
  check(label, got === code, `expected ${code}, got ${got}`);
}
async function dbRefused(label: string, pattern: RegExp, fn: (tx: Tx) => Promise<unknown>) {
  const got = await run(fn).then(() => "allowed", (e) => `${e?.message} ${JSON.stringify(e?.meta ?? {})} ${e?.cause ?? ""}`);
  check(label, pattern.test(got), got.slice(0, 300));
}

async function main() {
  const taken = new Set((await prisma.ledgerAccount.findMany({ select: { code: true } })).map((a) => a.code));
  const free = Array.from({ length: 70 }, (_, i) => String(1229 + i)).filter((c) => !taken.has(c));
  const ledger = (label: string) =>
    prisma.ledgerAccount.create({ data: { code: free.shift()!, name: `${label} ${RUN}`, type: "ASSET" } });
  const [nairaLedger, ukLedger, spareLedger, usedLedger] = [
    await ledger("Naira account"), await ledger("Sterling account"), await ledger("Spare"), await ledger("Used in pounds"),
  ];
  const cost = await prisma.ledgerAccount.findUniqueOrThrow({ where: { code: "6400" } });
  const digits = String(RUN).slice(-8);
  const nuban = `00${digits}`;

  console.log("\nSetting up");
  const add = (over: Partial<BankAccountInput> = {}) => (tx: Tx) =>
    createBankAccount(tx, { name: `Naira ${RUN}`, ledgerAccountId: nairaLedger.id, currency: "NGN", bankName: "Example Bank", accountNumber: nuban, ...over }, ACTOR);
  await refused("a NUBAN is ten digits", "INVALID_ACCOUNT_NUMBER", add({ accountNumber: digits }));
  await refused("the bank must be named", "INVALID_BANK_NAME", add({ bankName: " " }));
  await refused("it has no sort code", "NOT_FOR_FOREIGN", add({ sortCode: "309950" }));
  await refused("a currency the books cannot hold", "UNSUPPORTED_CURRENCY", add({ currency: "JPY" }));
  await run((tx) => postNewJournal(tx, { date: toLedgerDate("2026-07-01"), memo: "Pounds first", lines: [
    { accountId: usedLedger.id, debit: 100, credit: 0 }, { accountId: cost.id, debit: 0, credit: 100 },
  ] }, ACTOR));
  await refused("not onto an account already holding pounds", "HAS_OTHER_CURRENCY", add({ ledgerAccountId: usedLedger.id }));
  const naira = await run(add());
  const uk = await run((tx) => createBankAccount(tx, { name: `Sterling ${RUN}`, ledgerAccountId: ukLedger.id, sortCode: "309950", accountNumber: digits }, ACTOR));
  check("a sterling account is unchanged", uk.currency === "GBP" && uk.bankName === null && uk.sortCode === "309950");
  check("the number is sealed", naira.accountNumber!.startsWith("v1.") && !JSON.stringify(naira).includes(nuban));
  check("and shown masked, with the bank", serializeBankAccount(naira).details === `Example Bank · ••••${nuban.slice(-4)}`, serializeBankAccount(naira).details);
  const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityId: naira.id, action: "bank_account.create" } });
  check("and never in the audit log", !JSON.stringify(audit.after).includes(nuban) && JSON.stringify(audit.after).includes("NGN"));
  await refused("the same number twice", "DUPLICATE_ACCOUNT", add({ ledgerAccountId: spareLedger.id }));
  await dbRefused("the currency cannot change", /currency of a bank account cannot change/, (tx) =>
    tx.bankAccount.update({ where: { id: naira.id }, data: { currency: "USD" } }));
  await dbRefused("a card cannot be foreign", /kind_details_check/, (tx) =>
    tx.$executeRaw`INSERT INTO "bank_accounts" ("id","name","kind","ledgerAccountId","currency","cardLastFour","updatedAt")
      SELECT ${randomUUID()}, 'x', 'CREDIT_CARD', "id", 'NGN', '1234', now() FROM "ledger_accounts" WHERE "code" = '2050'`);
  await dbRefused("a foreign number cannot be plain text", /kind_details_check|account_number_check/, (tx) =>
    tx.bankAccount.create({ data: { name: "x", ledgerAccountId: spareLedger.id, currency: "NGN", bankName: "B", accountNumber: "12345678" } }));

  console.log("\nThe ledger");
  const pounds = (tx: Tx) => postNewJournal(tx, { date: toLedgerDate("2026-07-02"), memo: "No naira", lines: [
    { accountId: nairaLedger.id, debit: 100, credit: 0 }, { accountId: cost.id, debit: 0, credit: 100 },
  ] }, ACTOR);
  await refused("a line on it needs its naira", "ACCOUNT_CURRENCY", pounds);
  await refused("and not dollars", "ACCOUNT_CURRENCY", (tx) => postNewJournal(tx, { date: toLedgerDate("2026-07-02"), memo: "Dollars", lines: [
    { accountId: nairaLedger.id, debit: 100, credit: 0, foreign: { currency: "USD", amount: 127, rate: toRate("1.27") } },
    { accountId: cost.id, debit: 0, credit: 100 },
  ] }, ACTOR));
  const draft = await prisma.journalEntry.create({ data: { date: toLedgerDate("2026-07-02"), memo: "Fixture", lines: { create: [{ lineNumber: 1, accountId: cost.id, debit: "1" }] } } });
  await dbRefused("the database says so too", /needs its amount in NGN/, (tx) =>
    tx.journalLine.create({ data: { entryId: draft.id, lineNumber: 2, accountId: nairaLedger.id, credit: "1" } }));
  await prisma.journalEntry.delete({ where: { id: draft.id } });

  console.log("\nImporting");
  const bytes = (text: string) => new TextEncoder().encode(text);
  const profile = {
    columns: { date: "Date", type: null, sortCode: null, accountNumber: null, description: "Narration", debit: "Out", credit: "In", amount: null, balance: "Balance" },
    dateFormat: "DD/MM/YYYY", numberFormat: "UK", amountSign: null, balanceOwed: false,
  };
  const csv = (rows: string[]) => bytes(["Date,Narration,Out,In,Balance", ...rows].join("\n"));
  await refused("an unseen layout is not guessed", "BAD_COLUMNS", (tx) => importStatement(tx, naira.id, { fileName: "n.csv", bytes: csv(["02/07/2026,X,,1.00,1.00"]) }, ACTOR));
  await refused("pounds in a naira file are refused", "INVALID_LINES", (tx) => importStatement(tx, naira.id, { fileName: "n.csv", bytes: csv(["02/07/2026,X,,£1.00,1.00"]), profile }, ACTOR));
  await run((tx) => importStatement(tx, naira.id, { fileName: "july.csv", profile, bytes: csv([
    '03/07/2026,TRANSFER IN,,"₦2,000,000.00","2,000,000.00"',
    '05/07/2026,HOSTING SUPPLIER,"1,000,000.00",,"NGN 1,000,000.00"',
    '06/07/2026,SMS CHARGE,52.50,,"999,947.50"',
    '20/07/2026,TRANSFER IN,,"500,000.00","1,499,947.50"',
    '25/07/2026,HOSTING SUPPLIER,"400,000.00",,"1,099,947.50"',
  ]) }, ACTOR));
  await run((tx) => importStatement(tx, uk.id, { fileName: "uk.csv", bytes: bytes([
    "Transaction Date,Transaction Type,Sort Code,Account Number,Transaction Description,Debit Amount,Credit Amount,Balance",
    `02/07/2026,FPO,'30-99-50,${digits},NAIRA ACCOUNT,980.39,,1019.61`,
    `19/07/2026,FPO,'30-99-50,${digits},NAIRA ACCOUNT,250.00,,769.61`,
    `21/07/2026,FPI,'30-99-50,${digits},SOMEONE,,40.00,809.61`,
  ].join("\r\n")) }, ACTOR));

  const view = await reconcileView(prisma, naira.id);
  const line = (v: typeof view, text: string, nth = 0) => v.lines.filter((l) => l.description === text)[nth];
  check("the screen is in naira", view.currency === "NGN" && line(view, "TRANSFER IN").amount === 200_000_000);
  check("invoices and bills are not offered", view.openInvoices.length === 0 && view.openBills.length === 0);
  check("the sterling bank's lines are, for a transfer", view.transferAccounts.find((a) => a.bankAccountId === uk.id)?.lines.length === 3);
  const ukView = await reconcileView(prisma, uk.id);
  check("and the naira ones from the sterling side", ukView.currency === "GBP" && ukView.transferAccounts.some((a) => a.bankAccountId === naira.id && a.currency === "NGN"));

  console.log("\nTransfers");
  const transfer = { bankAccountId: naira.id, statementLineId: line(view, "TRANSFER IN").id, otherBankAccountId: uk.id };
  const sent = line(ukView, "NAIRA ACCOUNT").id;
  await refused("both lines in the same direction", "NOT_A_TRANSFER", (tx) => reconcileTransfer(tx, { ...transfer, otherStatementLineId: line(ukView, "SOMEONE").id }, ACTOR));
  await refused("the other side must be given", "NOTHING_TO_MATCH", (tx) => reconcileTransfer(tx, transfer, ACTOR));
  await refused("nothing is not an amount", "INVALID_AMOUNT", (tx) => reconcileTransfer(tx, { ...transfer, otherAmount: 0 }, ACTOR));
  await refused("nor to itself", "SAME_ACCOUNT", (tx) => reconcileTransfer(tx, { ...transfer, otherBankAccountId: naira.id, otherAmount: 1 }, ACTOR));
  await refused("it is not a plain posting", "USE_TRANSFER", (tx) => createAndReconcile(tx, { bankAccountId: uk.id, statementLineId: sent, accountId: nairaLedger.id }, ACTOR));
  await refused("from either end", "USE_TRANSFER", (tx) => createAndReconcile(tx, { bankAccountId: naira.id, statementLineId: transfer.statementLineId, accountId: ukLedger.id, exchangeRate: toRate("2000"), rateSource: "x" }, ACTOR));

  const first = await run((tx) => reconcileTransfer(tx, { ...transfer, otherStatementLineId: sent }, ACTOR));
  const entry = await prisma.journalEntry.findUniqueOrThrow({ where: { id: first.journalEntryId }, include: { lines: { orderBy: { lineNumber: "asc" } } } });
  const [inLine, outLine] = entry.lines;
  check("one journal, at what really left and arrived",
    inLine.accountId === nairaLedger.id && toPence(inLine.debit) === 98_039 && readForeign(inLine)?.amount === 200_000_000 &&
      outLine.accountId === ukLedger.id && toPence(outLine.credit) === 98_039 && readForeign(outLine) === null);
  check("dated the day the money left", entry.date.toISOString().startsWith("2026-07-02"));
  check("both statements matched", (await prisma.statementLine.count({ where: { id: { in: [transfer.statementLineId, sent] }, reconciledAt: { not: null } } })) === 2);
  check("the rate comes from the two amounts", String(readForeign(inLine)?.rate) === "2040004488", String(readForeign(inLine)?.rate));

  // Undone from both ends, the journal still blocks a second one for either line.
  await run((tx) => unreconcile(tx, first.reconciliation.id, ACTOR));
  await run((tx) => unreconcile(tx, first.otherReconciliation!.id, ACTOR));
  await refused("unmatched, it cannot be booked twice", "ALREADY_POSTED", (tx) => reconcileTransfer(tx, { ...transfer, otherStatementLineId: sent }, ACTOR));
  await refused("nor from the other line alone", "ALREADY_POSTED", (tx) => createAndReconcile(tx, { bankAccountId: uk.id, statementLineId: sent, accountId: cost.id }, ACTOR));
  const back = await reconcileView(prisma, naira.id);
  check("the naira side is offered again by its naira", back.suggestions.find((s) => s.statementLineId === transfer.statementLineId)?.auto?.kind === "BOOK");
  await dbRefused("the database compares naira, not pounds", /do not agree/, async (tx) => {
    const rec = await tx.bankReconciliation.create({ data: { bankAccountId: naira.id } });
    await tx.reconciledJournalLine.create({ data: { reconciliationId: rec.id, journalLineId: inLine.id } });
    await tx.statementLine.update({ where: { id: line(view, "TRANSFER IN", 1).id }, data: { reconciliationId: rec.id, reconciledAt: new Date() } });
  });
  await refused("as does matching by hand", "NOT_BALANCED", (tx) => reconcile(tx, { bankAccountId: naira.id, statementLineIds: [line(view, "TRANSFER IN", 1).id], journalLineIds: [inLine.id] }, ACTOR));
  await run((tx) => autoReconcile(tx, naira.id, ACTOR));
  await run((tx) => autoReconcile(tx, uk.id, ACTOR));
  check("auto-reconcile puts both back", (await prisma.statementLine.count({ where: { id: { in: [transfer.statementLineId, sent] }, reconciledAt: { not: null } } })) === 2);

  // The other statement not imported yet: started from the sterling side with a typed amount.
  const second = await run((tx) => reconcileTransfer(tx, { bankAccountId: uk.id, statementLineId: line(ukView, "NAIRA ACCOUNT", 1).id, otherBankAccountId: naira.id, otherAmount: 50_000_000 }, ACTOR));
  check("a typed amount gives the rate", second.rate === toRate("2000") && second.otherReconciliation === null);
  check("and is remembered to offer", (await latestRate(prisma, "NGN", toLedgerDate("2026-07-25")))?.rate === "2000");
  const auto = await run((tx) => autoReconcile(tx, naira.id, ACTOR));
  check("the naira line then matches by itself", auto.matched === 1 && auto.journalsPosted === 0, JSON.stringify(auto));

  console.log("\nPosting a line at a rate");
  const hosting = { bankAccountId: naira.id, statementLineId: line(view, "HOSTING SUPPLIER").id, accountId: cost.id };
  await refused("a rate is needed", "RATE_NEEDED", (tx) => createAndReconcile(tx, hosting, ACTOR));
  await refused("and where it came from", "RATE_NEEDED", (tx) => createAndReconcile(tx, { ...hosting, exchangeRate: toRate("2000") }, ACTOR));
  await refused("less than a penny", "INVALID_AMOUNT", (tx) => createAndReconcile(tx, { ...hosting, exchangeRate: toRate("999999999"), rateSource: "x" }, ACTOR));
  await refused("a sterling line takes no rate", "NOT_FOREIGN", (tx) => createAndReconcile(tx, { bankAccountId: uk.id, statementLineId: line(ukView, "SOMEONE").id, accountId: cost.id, exchangeRate: toRate("2000"), rateSource: "x" }, ACTOR));
  const paid = await run((tx) => createAndReconcile(tx, { ...hosting, exchangeRate: toRate("2040"), rateSource: "Transfer rate" }, ACTOR));
  const lines = await prisma.journalLine.findMany({ where: { entryId: paid.journalEntryId }, orderBy: { lineNumber: "asc" } });
  check("the cost is in pounds with its naira", lines[0].accountId === cost.id && toPence(lines[0].debit) === 49_020 && readForeign(lines[0])?.amount === 100_000_000 && readForeign(lines[1])?.amount === -100_000_000);
  await run((tx) => createAndReconcile(tx, { ...hosting, statementLineId: line(view, "SMS CHARGE").id, exchangeRate: toRate("2040"), rateSource: "Transfer rate" }, ACTOR));

  // Two of a kind makes a habit, which on a foreign account still waits for a rate.
  const habit = await reconcileView(prisma, naira.id);
  const last = habit.suggestions[0];
  check("the account is suggested but never posted alone", habit.lines.length === 1 && last.candidates[0]?.kind === "CREATE" && last.auto === null, JSON.stringify(last));
  await run((tx) => createAndReconcile(tx, { ...hosting, statementLineId: line(view, "HOSTING SUPPLIER", 1).id, exchangeRate: toRate("2000"), rateSource: "Transfer rate" }, ACTOR));

  console.log("\nPayments stay in sterling");
  const customer = await prisma.contact.create({ data: { name: `FX customer ${RUN}`, type: "CUSTOMER" } });
  const supplier = await prisma.contact.create({ data: { name: `FX supplier ${RUN}`, type: "SUPPLIER" } });
  const through = { date: toLedgerDate("2026-07-08"), amount: 1000, bankAccountId: nairaLedger.id };
  await refused("no receipt into it", "FOREIGN_BANK", (tx) => recordReceipt(tx, { ...through, contactId: customer.id }, ACTOR));
  await refused("no supplier payment from it", "FOREIGN_BANK", (tx) => recordSupplierPayment(tx, { ...through, contactId: supplier.id }, ACTOR));

  console.log("\nWhat it all comes to");
  const at = await bankPosition(prisma, naira);
  check("statement and books agree in naira", at.statementBalance === 109_994_750 && at.booksBalance === 109_994_750 && at.unreconciled === 0, JSON.stringify(at));
  check("with the pounds beside it", at.booksSterling === 98_039 + 25_000 - 49_020 - 3 - 20_000, String(at.booksSterling));
  const report = await loadBankReconciliation(prisma, naira.id, toLedgerDate("2026-07-31"));
  check("the reconciliation agrees in naira", report.status === "AGREES" && report.currency === "NGN" && report.booksBalance === 109_994_750, JSON.stringify({ ...report, books: undefined }).slice(0, 300));
  const mid = await loadBankReconciliation(prisma, naira.id, toLedgerDate("2026-07-19"));
  check("money sent but not arrived is outstanding", mid.totalNotOnStatement === 50_000_000 && mid.difference === 0, bankReconciliationNote(mid));
  const ukReport = await loadBankReconciliation(prisma, uk.id, toLedgerDate("2026-07-31"));
  check("the sterling report is in pounds", ukReport.currency === "GBP" && ukReport.booksSterling === ukReport.booksBalance);

  // A revaluation (MC.3) moves pounds only, and the bank never sees it.
  const reval = await prisma.journalEntry.create({ data: { date: toLedgerDate("2026-07-31"), memo: "Revaluation fixture", lines: { create: [
    { lineNumber: 1, accountId: nairaLedger.id, debit: "10", currency: "NGN", currencyAmount: "0", exchangeRate: "1950" },
    { lineNumber: 2, accountId: cost.id, credit: "10" },
  ] } } });
  // Numbered as the posting service would, so later checks find the counter in step.
  const { nextJournalNumber } = await prisma.companySettings.update({ where: { id: "default" }, data: { nextJournalNumber: { increment: 1 } } });
  await prisma.journalEntry.update({ where: { id: reval.id }, data: { status: "POSTED", number: nextJournalNumber - 1, postedAt: new Date() } });
  const after = await bankPosition(prisma, naira);
  const revalued = await loadBankReconciliation(prisma, naira.id, toLedgerDate("2026-07-31"));
  check("a revaluation leaves the naira alone", after.booksBalance === at.booksBalance && after.booksSterling === at.booksSterling + 1000);
  check("and is not something to match", revalued.status === "AGREES" && revalued.notOnStatement.length === 0 && (await reconcileView(prisma, naira.id)).bookOnly.length === 0);

  await refused("details are fixed once a statement is in", "HAS_STATEMENTS", (tx) => updateBankAccount(tx, naira.id, { accountNumber: "0123456789" }, ACTOR));

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.log(`  - ${f}`);
    process.exitCode = 1;
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
