/**
 * Integration check for foreign amounts on journal lines (MC.1): the line
 * constraints, the paid-personally posting, remembered rates and reversals.
 *
 * Never point this at production — it writes journals. See prisma/checks/README.md.
 *
 *   DATABASE_URL=postgresql://… npx tsx prisma/checks/currency-service.ts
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
import { postPersonalCost } from "@/lib/accounting/personal-costs";
import { createDraftJournal, deleteDraftJournal, reverseJournal } from "@/lib/accounting/posting";

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
const ACTOR: AuditActor = { type: "SYSTEM", label: "currency-service check" };

let passed = 0;
const failures: string[] = [];
function check(label: string, ok: boolean, detail = "") {
  if (ok) passed++;
  else failures.push(`${label}${detail ? ` — ${detail}` : ""}`);
  console.log(`  ${ok ? "pass" : "FAIL"}  ${label}${ok || !detail ? "" : ` — ${detail}`}`);
}
async function refused(label: string, code: string, fn: () => Promise<unknown>) {
  const got = await fn().then(() => "allowed", (e) => (e instanceof AccountingError ? e.code : `${e}`));
  check(label, got === code, `expected ${code}, got ${got}`);
}
const account = async (code: string) => (await prisma.ledgerAccount.findUniqueOrThrow({ where: { code } })).id;
const net = async (id: string) => {
  const { _sum } = await prisma.journalLine.aggregate({
    where: { accountId: id, entry: { status: "POSTED" } },
    _sum: { debit: true, credit: true },
  });
  return toPence(_sum.debit ?? 0) - toPence(_sum.credit ?? 0);
};

async function main() {
  const [software, loan, bank] = await Promise.all([account("6400"), account("2400"), account("1200")]);
  const date = toLedgerDate("2026-12-10");
  const naira = {
    date, accountId: software, amount: 100_000_000, description: "Hosting, paid in naira",
    foreign: { currency: "NGN", rate: toRate("2000"), source: "Bank receipt" },
  };

  console.log("\nPaid personally");
  const before = { software: await net(software), loan: await net(loan) };
  const posted = await prisma.$transaction((tx) => postPersonalCost(tx, naira, ACTOR));
  const [cost, owed] = posted.lines;
  check("posts at once, in sterling", posted.status === "POSTED" && toPence(cost.debit) === 50_000 && toPence(owed.credit) === 50_000);
  check("the cost line keeps the naira and the rate", JSON.stringify(readForeign(cost)) === JSON.stringify({ currency: "NGN", amount: 100_000_000, rate: 2_000_000_000 }));
  check("the director's loan is in sterling", owed.accountId === loan && readForeign(owed) === null);

  const sterling = await prisma.$transaction((tx) => postPersonalCost(tx, { ...naira, amount: 1250, foreign: null }, ACTOR));
  check("a sterling cost has no foreign amount", toPence(sterling.lines[0].debit) === 1250 && readForeign(sterling.lines[0]) === null);

  await refused("a bank account is not a cost", "NOT_A_COST", () => prisma.$transaction((tx) => postPersonalCost(tx, { ...naira, accountId: bank }, ACTOR)));
  await refused("nothing is not an amount", "INVALID_AMOUNT", () => prisma.$transaction((tx) => postPersonalCost(tx, { ...naira, amount: 0 }, ACTOR)));
  await refused("less than a penny is refused", "INVALID_AMOUNT", () => prisma.$transaction((tx) => postPersonalCost(tx, { ...naira, amount: 100 }, ACTOR)));

  console.log("\nRemembered rates");
  check("the rate is offered from its day on", (await latestRate(prisma, "NGN", toLedgerDate("2026-12-20")))?.rate === "2000");
  check("but not before it", (await latestRate(prisma, "NGN", toLedgerDate("2026-12-09"))) === null);
  check("nor for another currency", (await latestRate(prisma, "USD", date)) === null);
  const again = await prisma.$transaction((tx) => postPersonalCost(tx, { ...naira, foreign: { ...naira.foreign, rate: toRate("2050.5") } }, ACTOR));
  check("a later rate for the day replaces it", (await latestRate(prisma, "NGN", date))?.rate === "2050.5" && (await prisma.exchangeRate.count()) === 1);
  check("what was posted keeps its own rate", readForeign((await prisma.journalLine.findUniqueOrThrow({ where: { id: cost.id } })))?.rate === 2_000_000_000);
  const audits = await prisma.auditLog.findMany({ where: { entityType: "ExchangeRate" }, orderBy: { chainSeq: "asc" } });
  check("both rates are in the audit log", audits.map((a) => a.action).join() === "exchange_rate.create,exchange_rate.update");

  console.log("\nReversal");
  for (const j of [posted, sterling, again]) {
    const reversal = await prisma.$transaction((tx) => reverseJournal(tx, j.id, { date }, ACTOR));
    if (j === posted) {
      const back = readForeign(reversal.lines[0]);
      check("a reversal undoes the naira at the original rate", back?.amount === -100_000_000 && back.rate === 2_000_000_000);
    }
  }
  check("and everything returns to where it was", (await net(software)) === before.software && (await net(loan)) === before.loan);

  console.log("\nDatabase rules");
  const draft = await prisma.$transaction((tx) =>
    createDraftJournal(tx, { date, memo: "Constraint fixtures", lines: [{ accountId: software, debit: 100, credit: 0 }] }, ACTOR)
  );
  let n = 1;
  const insert = async (debit: string, credit: string, currency: string | null, amount: string | null, rate: string | null) => {
    n++;
    return prisma
      .$executeRaw`INSERT INTO "journal_lines" ("id","entryId","lineNumber","accountId","debit","credit","currency","currencyAmount","exchangeRate")
        VALUES (${randomUUID()}, ${draft.id}, ${n}, ${software}, ${debit}::numeric, ${credit}::numeric, ${currency}, ${amount}::numeric, ${rate}::numeric)`
      .then(() => "allowed", (e) => (/journal_lines_currency_check/.test(`${e?.message} ${JSON.stringify(e?.meta ?? {})}`) ? "refused" : `${e}`));
  };
  const rule = async (label: string, want: string, ...args: Parameters<typeof insert>) => {
    const got = await insert(...args);
    check(label, got === want, got);
  };
  await rule("a foreign debit", "allowed", "5", "0", "NGN", "10000", "2000");
  await rule("a foreign credit is negative", "allowed", "0", "5", "NGN", "-10000", "2000");
  await rule("sterling alone may move (revaluation)", "allowed", "5", "0", "NGN", "0", "2000");
  await rule("the wrong sign", "refused", "5", "0", "NGN", "-10000", "2000");
  await rule("a currency with no rate", "refused", "5", "0", "NGN", "10000", null);
  await rule("an amount with no currency", "refused", "5", "0", null, "10000", "2000");
  await rule("sterling as a foreign currency", "refused", "5", "0", "GBP", "5", "1");
  await rule("a zero rate", "refused", "5", "0", "NGN", "10000", "0");
  await prisma.$transaction((tx) => deleteDraftJournal(tx, draft.id, ACTOR));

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
