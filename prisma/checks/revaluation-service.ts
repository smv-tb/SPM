/**
 * Integration check for period-end revaluation (MC.3): foreign balances
 * restated at a closing rate, reversed the next day, corrected by posting only
 * the difference, and what the year-end checklist makes of it.
 *
 * Other checks leave foreign accounts behind, so this gives a rate for every
 * currency held and looks only at its own account.
 *
 * Never point this at production. See prisma/checks/README.md.
 *
 *   DATABASE_URL=postgresql://… npx tsx prisma/checks/revaluation-service.ts
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { toRate } from "@/lib/currency";
import type { AuditActor } from "@/lib/audit";
import { AccountingError } from "@/lib/accounting/errors";
import { toLedgerDate } from "@/lib/accounting/dates";
import { postNewJournal, reverseJournal } from "@/lib/accounting/posting";
import { createBankAccount } from "@/lib/accounting/statements";
import { loadForeignBalances, loadRuns } from "@/lib/accounting/revaluation-query";
import { exchangeAccount, postRevaluation } from "@/lib/accounting/revaluations";
import { loadBalanceSheet } from "@/lib/accounting/balance-sheet-query";
import { loadAccountLedger, loadFullAccountLedger } from "@/lib/accounting/account-ledger-query";
import { loadBankReconciliation } from "@/lib/accounting/bank-reconciliation-query";
import { loadYearEndFacts } from "@/lib/accounting/year-end-query";
import { yearEndChecks } from "@/lib/accounting/year-end";

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
const ACTOR: AuditActor = { type: "SYSTEM", label: "revaluation check" };
const RUN = Date.now();
const END = "2027-10-31";
const NEXT = "2027-11-01";
const TODAY = "2027-11-15";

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

async function main() {
  const taken = new Set((await prisma.ledgerAccount.findMany({ select: { code: true } })).map((a) => a.code));
  const code = Array.from({ length: 70 }, (_, i) => String(1229 + i)).find((c) => !taken.has(c))!;
  const ledger = await prisma.ledgerAccount.create({ data: { code, name: `Euro account ${RUN}`, type: "ASSET" } });
  const cost = await prisma.ledgerAccount.findUniqueOrThrow({ where: { code: "6400" } });
  const euro = await run((tx) => createBankAccount(tx, { name: `Euro ${RUN}`, ledgerAccountId: ledger.id, currency: "EUR", bankName: "Example Bank", accountNumber: String(RUN).slice(-10) }, ACTOR));
  const move = (date: string, euros: number, pounds: number, rate = "1.25") => (tx: Tx) =>
    postNewJournal(tx, { date: toLedgerDate(date), memo: "Euro movement", lines: [
      { accountId: ledger.id, debit: Math.max(pounds, 0), credit: Math.max(-pounds, 0), foreign: { currency: "EUR", amount: euros, rate: toRate(rate) } },
      { accountId: cost.id, debit: Math.max(-pounds, 0), credit: Math.max(pounds, 0) },
    ] }, ACTOR);
  await run(move("2027-05-01", 1_000_00, 800_00));

  const ours = async (date: string) => (await loadForeignBalances(prisma, toLedgerDate(date))).find((b) => b.accountId === ledger.id);
  // The same made-up rate for whatever else is held, so only the euro one varies.
  const others = [...new Set((await loadForeignBalances(prisma, toLedgerDate(END))).map((b) => b.currency))].filter((c) => c !== "EUR");
  const input = (date: string, rate: string, source = "Published rate") => ({
    date: toLedgerDate(date),
    rates: [{ currency: "EUR", rate: toRate(rate), source }, ...others.map((currency) => ({ currency, rate: toRate("1000"), source }))],
  });
  const restate = (date: string, rate: string, source?: string) => (tx: Tx) => postRevaluation(tx, input(date, rate, source), ACTOR, TODAY);
  const yearEnd = async () => yearEndChecks(await loadYearEndFacts(prisma, { start: "2026-11-01", end: END }, TODAY)).find((c) => c.key === "foreign_balances_revalued")!;

  console.log("\nRefused");
  const exchange = await exchangeAccount(prisma);
  check("the account for it is there", exchange.code === "8100" && exchange.name === "Exchange gains and losses");
  await refused("a day that has not come", "INVALID_DATE", restate("2027-11-16", "1.2"));
  await refused("a currency left without a rate", "RATE_NEEDED", (tx) => postRevaluation(tx, { ...input(END, "1.2"), rates: input(END, "1.2").rates.slice(1) }, ACTOR, TODAY));
  await refused("a currency not held", "NOT_HELD", (tx) => postRevaluation(tx, { ...input(END, "1.2"), rates: [...input(END, "1.2").rates, { currency: "USD", rate: toRate("1.3"), source: "x" }] }, ACTOR, TODAY));
  await refused("nothing held on the day", "NOTHING_TO_REVALUE", restate("2020-01-31", "1.2"));
  await refused("a zero foreign amount on any other journal", "INVALID_AMOUNT", (tx) => postNewJournal(tx, { date: toLedgerDate(END), memo: "Zero", lines: [
    { accountId: ledger.id, debit: 100, credit: 0, foreign: { currency: "EUR", amount: 0, rate: toRate("1.2") } }, { accountId: cost.id, debit: 0, credit: 100 },
  ] }, ACTOR));
  check("the year end asks for it", (await yearEnd()).status === "FAIL");

  console.log("\nRestating");
  const first = await run(restate(END, "1.6"));
  check("the pounds move to the closing rate", (await ours(END))?.sterling === 625_00, JSON.stringify(await ours(END)));
  check("the euros do not", (await ours(END))?.foreign === 1_000_00);
  check("and the next day it is as recorded", (await ours(NEXT))?.sterling === 800_00 && (await ours(NEXT))?.foreign === 1_000_00);
  const entry = await prisma.journalEntry.findUniqueOrThrow({ where: { id: first.journal!.id }, include: { lines: true, reversedBy: true } });
  check("one journal, its reversal dated the next day", entry.sourceType === "REVALUATION" && entry.reversedBy?.id === first.reversal!.id && entry.reversedBy.date.toISOString().startsWith(NEXT));
  check("a loss is a debit to 8100", entry.lines.some((l) => l.accountId === exchange.id && Number(l.debit) === 175));
  const sheet = await loadBalanceSheet(prisma, toLedgerDate(END));
  check("the balance sheet has it at the closing rate", JSON.stringify(sheet).includes("62500"));
  const rec = await loadBankReconciliation(prisma, euro.id, toLedgerDate(END));
  check("the bank reconciliation has nothing new to explain", rec.booksBalance === 1_000_00 && rec.booksSterling === 625_00 && rec.notOnStatement.length === 1, JSON.stringify(rec).slice(0, 300));
  check("the year end passes", (await yearEnd()).status === "PASS", (await yearEnd()).detail);

  console.log("\nAgain");
  const journals = await prisma.journalEntry.count();
  const runs = (await loadRuns(prisma, toLedgerDate(END))).length;
  const second = await run(restate(END, "1.6"));
  check("the same rate posts nothing and records nothing", second.journal === null && (await prisma.journalEntry.count()) === journals && (await loadRuns(prisma, toLedgerDate(END))).length === runs);
  await run(restate(END, "1.25"));
  check("a corrected rate posts the difference", (await ours(END))?.sterling === 800_00 && (await ours(NEXT))?.sterling === 800_00);
  await run(move("2027-10-30", 500_00, 400_00));
  await run(restate(END, "1.6"));
  await run(move("2027-10-29", 100_00, 80_00));
  const stale = await yearEnd();
  check("a late entry sends the year end back", stale.status === "FAIL" && stale.items!.some((i) => i.label.includes("has changed")), JSON.stringify(stale));
  const [a, b] = await Promise.allSettled([run(restate(END, "1.6")), run(restate(END, "1.6"))]);
  check("two runs at once post it once", a.status === "fulfilled" && b.status === "fulfilled" && [a.value, b.value].filter((r) => r.journal).length === 1 && (await ours(END))?.sterling === 1_000_00, JSON.stringify([a, b, await ours(END)]).slice(0, 400));
  await refused("it cannot be reversed a second time", "ALREADY_REVERSED", (tx) => reverseJournal(tx, first.journal!.id, { date: toLedgerDate(NEXT) }, ACTOR));

  console.log("\nAn account at its own rate, and one emptied");
  await run(move("2027-11-02", -1_600_00, -1_250_00, "1.28"));
  const emptied = await ours("2027-11-02");
  check("emptied, it still has pounds on it", emptied?.foreign === 0 && emptied.sterling === 30_00, JSON.stringify(emptied));
  await run(restate("2027-11-02", "1.6"));
  check("restating clears them", (await ours("2027-11-02")) === undefined);
  const latest = await prisma.exchangeRate.findUnique({ where: { currency_date: { currency: "EUR", date: toLedgerDate(END) } } });
  check("the rate is remembered for the next form", latest?.source === "Published rate" && Number(latest.rate) === 1.6);
  check("each recorded rate is audited", (await prisma.auditLog.count({ where: { action: "books.revalue" } })) >= 4);

  console.log("\nThe account's ledger, in both currencies");
  const span = { accountId: ledger.id, from: toLedgerDate("2027-10-01"), to: null };
  const whole = await loadFullAccountLedger(prisma, span);
  check("it opens and closes on the euros held", whole.foreign?.currency === "EUR" && whole.foreign.openingBalance === 1_000_00 && whole.foreign.closingBalance === 0, JSON.stringify(whole.foreign));
  let euros = whole.foreign!.openingBalance;
  check("each row carries the euros forward", whole.rows.every((r) => (euros += r.currencyAmount!) === r.currencyBalance) && euros === 0);
  check("a restatement moves pounds only", whole.rows.some((r) => r.currencyAmount === 0 && r.debit + r.credit > 0));
  const paged = [];
  for (let offset = 0; offset < whole.total; offset += 2) {
    const page = await loadAccountLedger(prisma, { ...span, offset, limit: 2 });
    check(`the page from ${offset} starts where the last one ended`, page.foreign!.pageOpeningBalance === (paged.at(-1) ?? whole.foreign!.openingBalance) && page.foreign!.closingBalance === 0);
    paged.push(...page.rows.map((r) => r.currencyBalance));
  }
  check("and pages agree with the whole", JSON.stringify(paged) === JSON.stringify(whole.rows.map((r) => r.currencyBalance)));
  const costs = await loadFullAccountLedger(prisma, { accountId: cost.id, from: null, to: null });
  check("an account that is not a foreign bank has no foreign balance", costs.foreign === null && costs.rows.every((r) => r.currencyBalance === null));

  console.log("\nLocked books");
  const { lockDate } = await prisma.companySettings.findUniqueOrThrow({ where: { id: "default" } });
  await prisma.companySettings.update({ where: { id: "default" }, data: { lockDate: toLedgerDate(END) } });
  try {
    await refused("a locked day is refused even with nothing to post", "LOCKED_PERIOD", restate(END, "1.6"));
  } finally {
    await prisma.companySettings.update({ where: { id: "default" }, data: { lockDate } });
  }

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
