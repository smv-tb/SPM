/**
 * Integration check for connected companies (GC.1): a loan, a part repayment
 * and shares recorded from the bank, balances agreeing with the ledger, its
 * statement and paperwork (GC.2), the year-end facts and schedule (GC.3), loans agreed in another currency (GC.4), and what is refused, by the services and by the database alone.
 *
 * Never point this at production. See prisma/checks/README.md.
 *
 *   DATABASE_URL=postgresql://… npx tsx prisma/checks/connected-companies.ts
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { createHash } from "node:crypto";
import { toPence } from "@/lib/money";
import { toRate } from "@/lib/currency";
import type { AuditActor } from "@/lib/audit";
import { AccountingError } from "@/lib/accounting/errors";
import { toLedgerDate } from "@/lib/accounting/dates";
import type { MoneyKind } from "@/lib/accounting/connected-company";
import {
  addCompanyDocument, createConnectedCompany, deleteConnectedCompany, removeCompanyDocument, listConnectedCompanies, updateConnectedCompany, type ConnectedCompanyInput,
} from "@/lib/accounting/connected-companies";
import { exchangeAccount, postRevaluation } from "@/lib/accounting/revaluations";
import { loadForeignBalances } from "@/lib/accounting/revaluation-query";
import { loadConnectedStatement } from "@/lib/accounting/connected-statement-query";
import { loadConnectedFacts, loadConnectedSchedule } from "@/lib/accounting/connected-schedule-query";
import { missingReceiptWhere } from "@/lib/accounting/receipts-query";
import { createDraftJournal, postNewJournal, reverseJournal } from "@/lib/accounting/posting";
import { approveInvoice, createDraftInvoice } from "@/lib/accounting/invoices";
import { runAsPrincipal } from "@/lib/hermes-principal";
import { registerReconciliationTools } from "@/hermes/tools/reconciliation";
import { createBankAccount } from "@/lib/accounting/statements";
import { autoReconcile, createAndReconcile, reconcileView, reconcileWithConnectedCompany, unreconcile } from "@/lib/accounting/reconciliation";

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
const ACTOR: AuditActor = { type: "SYSTEM", label: "connected-companies check" };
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
  const byRole = async (role: "INVESTMENT" | "OWED_BY" | "OWED_TO") =>
    prisma.ledgerAccount.findUniqueOrThrow({ where: { connectedRole: role } });
  const [investment, owedBy, owedTo] = [await byRole("INVESTMENT"), await byRole("OWED_BY"), await byRole("OWED_TO")];
  const cost = await prisma.ledgerAccount.findUniqueOrThrow({ where: { code: "6400" } });
  const taken = new Set((await prisma.ledgerAccount.findMany({ select: { code: true } })).map((a) => a.code));
  const free = Array.from({ length: 70 }, (_, i) => String(1229 + i)).filter((c) => !taken.has(c));
  const ledger = (name: string) => prisma.ledgerAccount.create({ data: { code: free.shift()!, name: `${name} ${RUN}`, type: "ASSET" } });
  const digits = String(RUN).slice(-8);
  const bank = await run(async (tx) => createBankAccount(tx, { name: `Main ${RUN}`, ledgerAccountId: (await ledger("Main")).id, sortCode: "309950", accountNumber: digits }, ACTOR));
  const naira = await run(async (tx) => createBankAccount(tx, { name: `Naira ${RUN}`, ledgerAccountId: (await ledger("Naira")).id, currency: "NGN", bankName: "Example Bank", accountNumber: `00${digits}` }, ACTOR));

  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  let sequence = 0;
  const imports = new Map<string, string>();
  async function line(amount: string, description: string, account = bank) {
    if (!imports.has(account.id)) {
      const made = await prisma.statementImport.create({ data: {
        bankAccountId: account.id, fileName: "fixture.csv", fileHash: hash(account.id), encoding: "utf-8", lineCount: 1, duplicateCount: 0,
      } });
      imports.set(account.id, made.id);
    }
    return prisma.statementLine.create({ data: {
      bankAccountId: account.id, importId: imports.get(account.id)!, date: toLedgerDate("2026-10-05"), amount, description,
      sequence: ++sequence, fingerprint: hash(`${account.id}-${sequence}`),
    } });
  }

  console.log("\nThe list");
  check("the accounts are there, and kept by the system", [investment, owedBy, owedTo].every((a) => a.isSystem), `${investment.code} ${owedBy.code} ${owedTo.code}`);
  const input: ConnectedCompanyInput = { name: `Acme Overseas ${RUN} Ltd`, country: "Nigeria", relationship: "SUBSIDIARY", percentHeld: "51.5" };
  await refused("one we own needs a percentage", "INVALID_PERCENT", (tx) => createConnectedCompany(tx, { ...input, percentHeld: null }, ACTOR));
  await refused("of no more than 100", "INVALID_PERCENT", (tx) => createConnectedCompany(tx, { ...input, percentHeld: "100.01" }, ACTOR));
  await refused("dates in order", "INVALID_DATE", (tx) => createConnectedCompany(tx, { ...input, connectedFrom: "2026-02-01", connectedTo: "2026-01-01" }, ACTOR));
  const acme = await run((tx) => createConnectedCompany(tx, input, ACTOR));
  const sister = await run((tx) => createConnectedCompany(tx, { name: `Bolt Sister ${RUN}`, country: "United Kingdom", relationship: "COMMON_OWNER" }, ACTOR));
  await refused("the same name twice, whatever its case", "COMPANY_EXISTS", (tx) => createConnectedCompany(tx, { ...input, name: input.name.toUpperCase() }, ACTOR));
  check("adding one is audited", (await prisma.auditLog.count({ where: { entityId: acme.id, action: "connected_company.create" } })) === 1);

  const record = (lineId: string, kind: MoneyKind, over: object = {}) => (tx: Tx) =>
    reconcileWithConnectedCompany(tx, { bankAccountId: bank.id, statementLineId: lineId, companyId: acme.id, kind, ...over }, ACTOR);
  const balances = async (id = acme.id) => {
    const c = (await listConnectedCompanies(prisma, { includeArchived: true })).find((x) => x.id === id)!;
    return `${c.invested}/${c.owedToUs}/${c.owedByUs}`;
  };

  console.log("\nFrom the bank");
  const loan = await line("-1000.00", `ACME OVERSEAS ${RUN}`);
  const view = await reconcileView(prisma, bank.id);
  check("the line is spotted as money with it", view.lines.find((l) => l.id === loan.id)?.connectedCompany?.id === acme.id);
  await refused("so it does not go to a cost unasked", "LOOKS_CONNECTED", (tx) =>
    createAndReconcile(tx, { bankAccountId: bank.id, statementLineId: loan.id, accountId: cost.id }, ACTOR));
  await refused("nor to the loan account without its company", "USE_CONNECTED", (tx) =>
    createAndReconcile(tx, { bankAccountId: bank.id, statementLineId: loan.id, accountId: owedBy.id, notConnected: true }, ACTOR));
  await refused("money out is not a loan received", "WRONG_DIRECTION", record(loan.id, "LOAN_RECEIVED"));
  await refused("no shares in a company we do not own", "NOT_OWNED", record(loan.id, "SHARES_BOUGHT", { companyId: sister.id }));
  const given = await run(record(loan.id, "LOAN_GIVEN"));
  check("a loan out is owed to us", (await balances()) === "0/100000/0", await balances());
  await refused("a line is recorded once", "ALREADY_RECONCILED", record(loan.id, "LOAN_GIVEN"));
  const entry = await prisma.journalEntry.findUniqueOrThrow({ where: { id: given.journalEntryId }, include: { lines: true } });
  check("only the company's side names it", entry.lines.filter((l) => l.connectedCompanyId === acme.id).length === 1 && entry.lines.find((l) => l.connectedCompanyId)?.accountId === owedBy.id);
  check("and no receipt is asked for", (await prisma.journalEntry.count({ where: { id: entry.id, ...missingReceiptWhere() } })) === 0);

  await refused("they cannot repay more than they owe", "MORE_THAN_OWED", record((await line("1000.01", "TOO MUCH")).id, "LOAN_REPAID_TO_US"));
  check("and nothing was left behind", (await balances()) === "0/100000/0", await balances());
  await run(record((await line("400.00", "PART")).id, "LOAN_REPAID_TO_US"));
  await run(record((await line("-250.00", "SHARES")).id, "SHARES_BOUGHT"));
  check("after a part repayment and shares", (await balances()) === "25000/60000/0", await balances());
  await run(record((await line("300.00", "FROM SISTER")).id, "LOAN_RECEIVED", { companyId: sister.id }));
  await run(record((await line("-100.00", "TO SISTER")).id, "LOAN_REPAID_BY_US", { companyId: sister.id }));
  check("a loan from one is owed by us", (await balances(sister.id)) === "0/0/20000", await balances(sister.id));
  const dividend = await run(record((await line("50.00", "DIVIDEND")).id, "DIVIDEND"));
  const income = await prisma.journalLine.findFirstOrThrow({ where: { entryId: dividend.journalEntryId, connectedCompanyId: acme.id }, include: { account: true } });
  check("a dividend is income, with the company on it", income.account.code === "4100" && toPence(income.credit) === 5000 && (await balances()) === "25000/60000/0");

  const nairaLine = await line("-1000000.00", "NAIRA LOAN", naira);
  const abroad = { bankAccountId: naira.id };
  await refused("on a foreign account it needs a rate", "RATE_NEEDED", record(nairaLine.id, "LOAN_GIVEN", abroad));
  await run(record(nairaLine.id, "LOAN_GIVEN", { ...abroad, exchangeRate: toRate("2000"), rateSource: "Example" }));
  check("and is owed in pounds", (await balances()) === "25000/110000/0", await balances());

  console.log("\nThe ledger agrees");
  const total = async (accountId: string) => {
    const s = await prisma.journalLine.aggregate({ where: { accountId, entry: { status: "POSTED" } }, _sum: { debit: true, credit: true } });
    return toPence(s._sum.debit ?? 0) - toPence(s._sum.credit ?? 0);
  };
  const all = await listConnectedCompanies(prisma, { includeArchived: true });
  const sum = (k: "invested" | "owedToUs" | "owedByUs") => all.reduce((n, c) => n + c[k], 0);
  check("each account is the sum of its companies",
    (await total(investment.id)) === sum("invested") && (await total(owedBy.id)) === sum("owedToUs") && -(await total(owedTo.id)) === sum("owedByUs"));

  console.log("\nIts statement");
  const statementOf = async (id: string, from: string, to: string) =>
    (await loadConnectedStatement(prisma, id, new URLSearchParams({ from, to }))).statement;
  const brief = (s: Awaited<ReturnType<typeof statementOf>>) =>
    s.sections.map((x) => `${x.key}:${x.opening}+${x.movements.length}=${x.closing}`).join(" ");
  const october = await statementOf(acme.id, "2026-10-01", "2026-10-31");
  check("covers the loan, the shares and the dividend", brief(october) === "OWED_BY:0+3=110000 INVESTMENT:0+1=25000 OTHER:null+1=null", brief(october));
  const [on, listed] = [october.sections[0].closing, all.find((c) => c.id === acme.id)!.owedToUs];
  check("and closes on the balance in the list", on === listed, `${on} ${listed}`);
  const november = await statementOf(acme.id, "2026-11-01", "2026-11-30");
  check("the next period opens where it closed", brief(november) === "OWED_BY:110000+0=110000 INVESTMENT:25000+0=25000", brief(november));
  const sisters = await statementOf(sister.id, "2026-10-01", "2026-10-31");
  check("another company's holds only its own", brief(sisters) === "OWED_TO:0+2=20000", brief(sisters));
  check("before anything happened it is empty", (await statementOf(acme.id, "2026-09-01", "2026-09-30")).sections.length === 0);
  await refused("a period must run forwards", "INVALID_PERIOD", () => statementOf(acme.id, "2026-10-02", "2026-10-01"));
  await refused("and the company must exist", "NOT_FOUND", () => statementOf("nobody", "2026-10-01", "2026-10-31"));

  console.log("\nIts paperwork");
  const user = await prisma.user.create({ data: { name: "Paper Check", email: `paper-${RUN}@example.test`, password: "not-a-hash", role: "PM" } });
  const person: AuditActor = { type: "USER", id: user.id, label: "Paper Check" };
  const pdf = (text: string) => new TextEncoder().encode(`%PDF-1.4 ${text}`);
  const attach = (bytes: Uint8Array, companyId = acme.id) => (tx: Tx) =>
    addCompanyDocument(tx, companyId, { kind: "LOAN_AGREEMENT", fileName: "agreement.pdf", bytes }, person);
  const agreement = await run(attach(pdf("one")));
  await refused("the same file twice", "ALREADY_ATTACHED", attach(pdf("one")));
  await refused("a file that is not a PDF or picture", "BAD_FILE", attach(new TextEncoder().encode("<html>")));
  await refused("a company that does not exist", "NOT_FOUND", attach(pdf("two"), "nobody"));
  const filed = await prisma.auditLog.findFirstOrThrow({ where: { entityId: acme.id, action: "connected_company.attach" } });
  check("filing it is audited, without its contents", JSON.stringify(filed.after).includes(agreement.sha256) && !JSON.stringify(filed.after).includes('"data"'));
  await refused("someone else cannot take it off", "KEPT_AS_EVIDENCE", (tx) => removeCompanyDocument(tx, acme.id, agreement.id, ACTOR));
  await refused("nor through another company", "NOT_FOUND", (tx) => removeCompanyDocument(tx, sister.id, agreement.id, person));
  await dbRefused("the database will not change it", /cannot be changed/, (tx) =>
    tx.connectedDocument.update({ where: { id: agreement.id }, data: { kind: "OTHER" } }));
  await dbRefused("nor clear who filed it while changing it", /cannot be changed/, (tx) =>
    tx.connectedDocument.update({ where: { id: agreement.id }, data: { uploadedById: null, fileName: "x.pdf" } }));
  await run((tx) => removeCompanyDocument(tx, acme.id, agreement.id, person));
  check("whoever filed it can, the same day", (await prisma.connectedDocument.count({ where: { companyId: acme.id } })) === 0);
  const old = await prisma.connectedDocument.create({ data: {
    companyId: acme.id, kind: "LOAN_AGREEMENT", fileName: "old.pdf", contentType: "application/pdf", size: pdf("old").length,
    sha256: createHash("sha256").update(pdf("old")).digest("hex"), data: Buffer.from(pdf("old")), uploadedById: user.id,
    createdAt: new Date(Date.now() - 25 * 3600 * 1000),
  } });
  await refused("but not a day later", "KEPT_AS_EVIDENCE", (tx) => removeCompanyDocument(tx, acme.id, old.id, person));
  await dbRefused("nor by the database", /kept as evidence/, (tx) => tx.connectedDocument.delete({ where: { id: old.id } }));
  await dbRefused("a wrong hash is refused", /hash_check/, (tx) => tx.connectedDocument.create({ data: {
    companyId: acme.id, kind: "OTHER", fileName: "x.pdf", contentType: "application/pdf", size: 5, sha256: "0", data: Buffer.from("%PDF-"),
  } }));
  await prisma.user.delete({ where: { id: user.id } });
  check("it outlives the person who filed it", (await prisma.connectedDocument.findUniqueOrThrow({ where: { id: old.id } })).uploadedById === null);

  console.log("\nAt the year end");
  const year = { start: "2025-11-01", end: "2026-10-31" };
  const factsFor = async (y = year) => new Map((await loadConnectedFacts(prisma, y)).map((f) => [f.id, f]));
  const facts = await factsFor();
  const acmeFact = facts.get(acme.id)!;
  check("what each company owes, and how many entries", acmeFact.owedToUs === 110000 && acmeFact.invested === 25000 && acmeFact.entries === 5 && facts.get(sister.id)?.owedByUs === 20000, JSON.stringify(acmeFact));
  check("and which have an agreement on file", acmeFact.agreementOnFile && facts.get(sister.id)?.agreementOnFile === false);
  const before = (await factsFor({ start: "2024-11-01", end: "2025-10-31" })).get(acme.id);
  check("the year before, nothing", before?.owedToUs === 0 && before.entries === 0);
  const after = (await factsFor({ start: "2026-11-01", end: "2027-10-31" })).get(acme.id);
  check("the year after, the balance with no entries", after?.owedToUs === 110000 && after.entries === 0);
  await prisma.connectedCompany.update({ where: { id: sister.id }, data: { connectedTo: toLedgerDate("2026-10-20") } });
  check("one that has left is listed while it owes or is owed", (await factsFor({ start: "2026-11-01", end: "2027-10-31" })).has(sister.id));
  const contact = await prisma.contact.create({ data: { name: `Bolt Sister ${RUN}` } });
  await prisma.connectedCompany.update({ where: { id: sister.id }, data: { contactId: contact.id } });
  const invoice = (status: "APPROVED" | "DRAFT", total: string, day: string) => run(async (tx) => {
    const made = await createDraftInvoice(tx, { contactId: contact.id, issueDate: toLedgerDate(day), lines: [{ name: "Work", unit: "Each", quantity: 1000, unitPrice: toPence(total) }] }, ACTOR);
    if (status === "APPROVED") await approveInvoice(tx, made.id, ACTOR);
    return made;
  });
  await invoice("APPROVED", "120.00", "2026-10-09");
  await invoice("DRAFT", "999.00", "2026-10-09");
  const { schedule } = await loadConnectedSchedule(prisma, year);
  const sisterRow = schedule.companies.find((c) => c.name === sister.name)!;
  check("its approved invoices are in the schedule, drafts are not", sisterRow.trade?.invoiced === 12000 && sisterRow.trade.unpaidByThem === 12000, JSON.stringify(sisterRow.trade));
  check("one with no contact says so", schedule.companies.find((c) => c.name === acme.name)?.trade === null);
  const closing = async (accountId: string) => {
    const s = await prisma.journalLine.aggregate({ where: { accountId, entry: { status: "POSTED", date: { lte: toLedgerDate(year.end) } } }, _sum: { debit: true, credit: true } });
    return toPence(s._sum.debit ?? 0) - toPence(s._sum.credit ?? 0);
  };
  const totals = schedule.totals.map((t) => t.amount).join("/");
  check("and it adds up to the trial balance", totals === [await closing(investment.id), await closing(owedBy.id), -(await closing(owedTo.id))].join("/"), totals);

  console.log("\nHabits");
  for (let i = 0; i < 3; i++) {
    const l = await line("-10.00", `ACME OVERSEAS ${RUN} FEE`);
    await run((tx) => createAndReconcile(tx, { bankAccountId: bank.id, statementLineId: l.id, accountId: cost.id, notConnected: true }, ACTOR));
  }
  const next = await line("-10.00", `ACME OVERSEAS ${RUN} FEE`);
  await run((tx) => autoReconcile(tx, bank.id, ACTOR));
  check("a line naming one is never posted on its own", (await prisma.statementLine.findUniqueOrThrow({ where: { id: next.id } })).reconciledAt === null);
  const again = await line("-20.00", "PART");
  const learned = (await reconcileView(prisma, bank.id)).suggestions.find((s) => s.statementLineId === again.id);
  check("and a loan is not learned as a habit", !learned?.candidates.some((c) => c.kind === "CREATE" && [owedBy.id, investment.id, owedTo.id].includes(c.accountId)));

  console.log("\nThrough Hermes");
  const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
  registerReconciliationTools(handlers);
  const tool = (kind: string, statementLineId: string) =>
    runAsPrincipal({ tokenId: null, name: "check", scopes: new Set(["read", "books:draft", "books:post"]) }, () =>
      handlers.get("reconciliation_with_connected_company")!({ bankAccountId: bank.id, statementLineId, companyId: sister.id, kind })
    ) as Promise<{ error?: string; journalEntryId?: string }>;
  const viaTool = await line("-15.00", "VIA HERMES");
  check("a refusal says why", /coming in/.test(await tool("LOAN_RECEIVED", viaTool.id).then((r) => r.error ?? "", (e) => String(e))));
  const posted = await tool("LOAN_GIVEN", viaTool.id);
  check("and a loan is recorded", Boolean(posted.journalEntryId) && (await balances(sister.id)) === "0/1500/20000", JSON.stringify(posted));

  console.log("\nUndoing");
  const mistake = await run(record((await line("-70.00", "MISTAKE")).id, "LOAN_GIVEN"));
  await run((tx) => unreconcile(tx, mistake.reconciliation.id, ACTOR));
  await run((tx) => reverseJournal(tx, mistake.journalEntryId, { date: toLedgerDate("2026-10-06") }, ACTOR));
  check("a reversal takes it off the same company", (await balances()) === "25000/110000/0", await balances());

  console.log("\nA loan agreed in another currency");
  const across = await run((tx) => createConnectedCompany(tx, { name: `Crest ${RUN}`, country: "Nigeria", relationship: "COMMON_OWNER" }, ACTOR));
  const withCrest = (lineId: string, kind: MoneyKind, over: object = {}) => record(lineId, kind, { companyId: across.id, ...over });
  const held = async () => {
    const c = (await listConnectedCompanies(prisma, { includeArchived: true })).find((x) => x.id === across.id)!;
    return `${c.owedToUs}/${c.owedByUs} ${c.foreign ? `${c.foreign.currency} ${c.foreign.owedToUs}/${c.foreign.owedByUs}` : "GBP"}`;
  };
  const inNaira = (tx: Tx) => updateConnectedCompany(tx, across.id, { loanCurrency: "NGN" }, ACTOR);
  await refused("not one the books cannot record", "UNSUPPORTED_CURRENCY", (tx) => updateConnectedCompany(tx, across.id, { loanCurrency: "XXX" }, ACTOR));
  const slip = await run(withCrest((await line("-500.00", "SLIP")).id, "LOAN_GIVEN"));
  await refused("a loan recorded in pounds holds it to pounds", "HAS_OTHER_CURRENCY", inNaira);
  await dbRefused("by the database too", /already recorded in another currency/, (tx) => tx.connectedCompany.update({ where: { id: across.id }, data: { loanCurrency: "NGN" } }));
  await run((tx) => unreconcile(tx, slip.reconciliation.id, ACTOR));
  await run((tx) => reverseJournal(tx, slip.journalEntryId, { date: toLedgerDate("2026-10-05") }, ACTOR));
  await run(inNaira);
  check("once that is reversed it can change", (await held()) === "0/0 NGN 0/0", await held());

  const fromPounds = await line("-500.00", "LEND");
  await refused("from the sterling account, how much of it is needed", "LOAN_AMOUNT_NEEDED", withCrest(fromPounds.id, "LOAN_GIVEN"));
  await run(withCrest(fromPounds.id, "LOAN_GIVEN", { loanAmount: 100_000_000 }));
  const fromNaira = await line("-1000000.00", "LEND", naira);
  const abroadRate = { ...abroad, exchangeRate: toRate("2500"), rateSource: "Example" };
  await refused("from an account in that currency, it is not asked", "LOAN_AMOUNT_NOT_NEEDED", withCrest(fromNaira.id, "LOAN_GIVEN", { ...abroadRate, loanAmount: 1 }));
  await run(withCrest(fromNaira.id, "LOAN_GIVEN", abroadRate));
  check("both are owed in naira, held at what each cost", (await held()) === "90000/0 NGN 200000000/0", await held());
  await refused("a repayment is measured in naira, not pounds", "MORE_THAN_OWED", withCrest((await line("10.00", "OVER")).id, "LOAN_REPAID_TO_US", { loanAmount: 200_000_001 }));

  const exchange = await exchangeAccount(prisma);
  const part = await run(withCrest((await line("500.00", "PART")).id, "LOAN_REPAID_TO_US", { loanAmount: 100_000_000 }));
  const gainOf = async (entryId: string) => {
    const l = await prisma.journalLine.findFirst({ where: { entryId, accountId: exchange.id } });
    return l ? toPence(l.credit) - toPence(l.debit) : 0;
  };
  check("half repaid takes off half the pounds, and the rest is a gain", (await held()) === "45000/0 NGN 100000000/0" && (await gainOf(part.journalEntryId)) === 5000, `${await held()} ${await gainOf(part.journalEntryId)}`);

  const crestLoan = async (date: string) => (await loadForeignBalances(prisma, toLedgerDate(date))).find((b) => b.connectedCompanyId === across.id);
  const currencies = [...new Set((await loadForeignBalances(prisma, toLedgerDate("2026-10-31"))).map((b) => b.currency))];
  const restated = await run((tx) => postRevaluation(tx, { date: toLedgerDate("2026-10-31"), rates: currencies.map((currency) => ({ currency, rate: toRate("1000"), source: "Published" })) }, ACTOR, "2026-11-15"));
  check("the year end restates it", (await crestLoan("2026-10-31"))?.sterling === 100000 && (await crestLoan("2026-11-01"))?.sterling === 45000, JSON.stringify(await crestLoan("2026-10-31")));
  check("naming the company on its line", (await prisma.journalLine.count({ where: { entryId: restated.journal!.id, connectedCompanyId: across.id, accountId: owedBy.id } })) === 1);
  check("but not a sterling loan paid from a foreign account", !(await loadForeignBalances(prisma, toLedgerDate("2026-10-31"))).some((b) => b.connectedCompanyId === acme.id));
  const inOctober = (await statementOf(across.id, "2026-10-01", "2026-10-31")).sections;
  check("its statement is in naira, without the restatement", inOctober.length === 1 && inOctober[0].currency === "NGN" && inOctober[0].movements.length === 3 && inOctober[0].closing === 100_000_000 && inOctober[0].closingSterling === 100000, JSON.stringify(inOctober));
  const crestFact = (await loadConnectedFacts(prisma, year)).find((f) => f.id === across.id);
  check("the year end gives both", crestFact?.owedToUs === 100000 && crestFact.foreign?.owedToUs === 100_000_000, JSON.stringify(crestFact));
  const book = (await loadConnectedSchedule(prisma, year)).schedule.totals.map((t) => t.amount).join("/");
  check("and the schedule still adds up to the ledger", book === [await closing(investment.id), await closing(owedBy.id), -(await closing(owedTo.id))].join("/"), book);

  const last = await line("1000000.00", "REST", naira);
  const rest = await run(withCrest(last.id, "LOAN_REPAID_TO_US", { ...abroad, exchangeRate: toRate("4000"), rateSource: "Example" }));
  check("the last of it leaves nothing, and a loss", (await held()) === "0/0 NGN 0/0" && (await gainOf(rest.journalEntryId)) === -20000, `${await held()} ${await gainOf(rest.journalEntryId)}`);
  await run(withCrest((await line("100.00", "BORROW")).id, "LOAN_RECEIVED", { loanAmount: 20_000_000 }));
  const paidBack = await run(withCrest((await line("-125.00", "PAY BACK")).id, "LOAN_REPAID_BY_US", { loanAmount: 20_000_000 }));
  check("one we owe costs more to repay: a loss", (await held()) === "0/0 NGN 0/0" && (await gainOf(paidBack.journalEntryId)) === -2500, `${await held()} ${await gainOf(paidBack.journalEntryId)}`);
  const interest = (foreign?: object) => ({ date: toLedgerDate("2026-10-08"), memo: "Interest", lines: [
    { accountId: owedBy.id, debit: 1000, credit: 0, connectedCompanyId: across.id, ...foreign }, { accountId: cost.id, debit: 0, credit: 1000 },
  ] } as Parameters<typeof postNewJournal>[1]);
  await refused("a journal on it needs its currency", "COMPANY_CURRENCY", (tx) => postNewJournal(tx, interest(), ACTOR));
  await run((tx) => postNewJournal(tx, interest({ foreign: { currency: "NGN", amount: 2_000_000, rate: toRate("2000") } }), ACTOR));
  check("and adds to it", (await held()) === "1000/0 NGN 2000000/0", await held());
  const unposted = await prisma.journalEntry.create({ data: { date: toLedgerDate("2026-10-08"), memo: "Fixture" } });
  await dbRefused("the database wants the currency too", /needs its amount in NGN/, (tx) =>
    tx.journalLine.create({ data: { entryId: unposted.id, lineNumber: 1, accountId: owedBy.id, debit: "1", connectedCompanyId: across.id } }));
  await prisma.journalEntry.delete({ where: { id: unposted.id } });
  await refused("and it cannot go back to pounds", "HAS_OTHER_CURRENCY", (tx) => updateConnectedCompany(tx, across.id, { loanCurrency: "GBP" }, ACTOR));

  console.log("\nKeeping the list");
  await refused("one with entries is not deleted", "COMPANY_IN_USE", (tx) => deleteConnectedCompany(tx, acme.id, ACTOR));
  await refused("nor archived while it has a balance", "BALANCE_LEFT", (tx) => updateConnectedCompany(tx, acme.id, { isArchived: true }, ACTOR));
  await refused("nor called anything but owned while we hold shares", "STILL_INVESTED", (tx) => updateConnectedCompany(tx, acme.id, { relationship: "COMMON_OWNER" }, ACTOR));
  const renamed = await run((tx) => updateConnectedCompany(tx, acme.id, { notes: "Checked", loanTerms: " 3% a year " }, ACTOR));
  check("a change leaves the rest alone", renamed.notes === "Checked" && renamed.loanTerms === "3% a year" && renamed.percentHeld?.toString() === "51.5" && renamed.country === "Nigeria");
  const spare = await run((tx) => createConnectedCompany(tx, { name: `Spare ${RUN}`, country: "Ghana", relationship: "PARENT" }, ACTOR));
  const paper = await run((tx) => addCompanyDocument(tx, spare.id, { kind: "OTHER", fileName: "note.pdf", bytes: pdf("spare") }, ACTOR));
  await refused("one with only paperwork is not deleted either", "COMPANY_IN_USE", (tx) => deleteConnectedCompany(tx, spare.id, ACTOR));
  await prisma.connectedDocument.delete({ where: { id: paper.id } });
  await run((tx) => updateConnectedCompany(tx, spare.id, { isArchived: true }, ACTOR));
  await refused("nothing is recorded with an archived one", "ARCHIVED", record((await line("-5.00", "X")).id, "LOAN_GIVEN", { companyId: spare.id }));
  await run((tx) => deleteConnectedCompany(tx, spare.id, ACTOR));

  console.log("\nBy journal, and the database alone");
  const journal = (connectedCompanyId?: string) => ({ date: toLedgerDate("2026-10-07"), memo: "By hand", lines: [
    { accountId: owedBy.id, debit: 100, credit: 0, connectedCompanyId }, { accountId: cost.id, debit: 0, credit: 100 },
  ] });
  await refused("a journal there needs the company", "COMPANY_NEEDED", (tx) => postNewJournal(tx, journal(), ACTOR));
  await refused("a draft too", "COMPANY_NEEDED", (tx) => createDraftJournal(tx, journal(), ACTOR));
  await refused("and one that exists", "UNKNOWN_COMPANY", (tx) => createDraftJournal(tx, journal("nobody"), ACTOR));
  await run((tx) => postNewJournal(tx, journal(acme.id), ACTOR));
  check("with it, the balance moves", (await balances()) === "25000/110100/0", await balances());
  const draft = await prisma.journalEntry.create({ data: { date: toLedgerDate("2026-10-07"), memo: "Fixture", lines: { create: [{ lineNumber: 1, accountId: cost.id, debit: "1" }] } } });
  await dbRefused("the database wants the company too", /needs the connected company/, (tx) =>
    tx.journalLine.create({ data: { entryId: draft.id, lineNumber: 2, accountId: owedBy.id, credit: "1" } }));
  await prisma.journalEntry.delete({ where: { id: draft.id } });
  await dbRefused("what an account is for cannot change", /is for cannot change/, (tx) =>
    tx.ledgerAccount.update({ where: { id: owedBy.id }, data: { connectedRole: null } }));
  await dbRefused("a company in use cannot be deleted", /journal_lines_connectedCompanyId_fkey|[Ff]oreign key|violates RESTRICT/, (tx) =>
    tx.connectedCompany.delete({ where: { id: acme.id } }));

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) { console.log(failures.map((f) => `  - ${f}`).join("\n")); process.exitCode = 1; }
}
main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
