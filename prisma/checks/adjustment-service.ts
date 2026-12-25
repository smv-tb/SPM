/**
 * Integration check for accruals and prepayments (Phase 9.2): an ADJUSTMENT
 * journal and its reversal post together however it is posted, land in the
 * right years, and nothing is left behind when one is refused.
 *
 * Works in far-off years so no other check's figures or lock date matter.
 * Never point this at production. See prisma/checks/README.md.
 *
 *   DATABASE_URL=postgresql://… npx tsx prisma/checks/adjustment-service.ts
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import type { AuditActor } from "@/lib/audit";
import { AccountingError } from "@/lib/accounting/errors";
import { financialYearContaining, ledgerDateKey, toLedgerDate } from "@/lib/accounting/dates";
import {
  COMPANY_SETTINGS_ID,
  createDraftJournal,
  postJournal,
  postNewJournal,
  reverseJournal,
  updateDraftJournal,
  type JournalInput,
} from "@/lib/accounting/posting";

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
const ACTOR: AuditActor = { type: "SYSTEM", label: "adjustment check" };
type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
const run = <T>(fn: (tx: Tx) => Promise<T>) => prisma.$transaction(fn, { maxWait: 30_000, timeout: 60_000 });

let passed = 0;
const failures: string[] = [];
function check(label: string, ok: boolean, detail: unknown = "") {
  if (ok) passed++;
  else failures.push(label);
  console.log(`  ${ok ? "pass" : "FAIL"}  ${label}${ok ? "" : ` — ${JSON.stringify(detail)}`}`);
}
async function refused(label: string, code: string, fn: (tx: Tx) => Promise<unknown>) {
  const counts = async () => [await prisma.journalEntry.count(), (await prisma.companySettings.findUniqueOrThrow({ where: { id: COMPANY_SETTINGS_ID } })).nextJournalNumber];
  const before = await counts();
  const got = await run(fn).then(() => "allowed", (e) =>
    e instanceof AccountingError ? (e.code === "INVALID_JOURNAL" ? e.problems[0]!.code : e.code) : `${e}`
  );
  const after = await counts();
  check(label, got === code && `${before}` === `${after}`, { expected: code, got, before, after });
}

async function main() {
  const settings = await prisma.companySettings.findUniqueOrThrow({ where: { id: COMPANY_SETTINGS_ID } });
  const { end } = financialYearContaining(toLedgerDate("2060-06-15"), settings.yearStartMonth, settings.yearStartDay);
  const next = new Date(end.getTime() + 86_400_000);
  const account = (code: string) => prisma.ledgerAccount.findUniqueOrThrow({ where: { code } });
  const [cost, accruals, bank, tax] = await Promise.all(["6510", "2150", "1200", "2220"].map(account));
  const input = (credit = accruals!.id, date = end): JournalInput => ({
    date,
    memo: "Audit fee not billed yet",
    sourceType: "ADJUSTMENT",
    lines: [
      { accountId: cost!.id, debit: 1_200_00, credit: 0 },
      { accountId: credit, debit: 0, credit: 1_200_00 },
    ],
  });
  const owed = async (to: Date) => {
    const s = await prisma.journalLine.aggregate({ where: { accountId: accruals!.id, entry: { status: "POSTED", date: { gte: end, lte: to } } }, _sum: { debit: true, credit: true } });
    return Number(s._sum.credit ?? 0) - Number(s._sum.debit ?? 0);
  };
  const full = (id: string) => prisma.journalEntry.findUniqueOrThrow({ where: { id }, include: { lines: { orderBy: { lineNumber: "asc" } }, reversedBy: true } });

  console.log("\nPosted at once");
  const entry = await full((await run((tx) => postNewJournal(tx, input(), ACTOR))).id);
  check("the reversal is posted with it, dated the next day", entry.reversedBy?.status === "POSTED" && ledgerDateKey(entry.reversedBy.date) === ledgerDateKey(next), entry);
  check("with the next number", entry.reversedBy?.number === entry.number! + 1, [entry.number, entry.reversedBy?.number]);
  check("the accrual is owed at the year end and gone the next day", (await owed(end)) === 1200 && (await owed(next)) === 0, [await owed(end), await owed(next)]);
  const audit = await prisma.auditLog.count({ where: { entityId: { in: [entry.id, entry.reversedBy!.id] }, action: { in: ["journal.post", "journal.reverse"] } } });
  check("both postings and the reversal are audited", audit === 3, audit);
  await refused("it cannot be reversed a second time", "ALREADY_REVERSED", (tx) => reverseJournal(tx, entry.id, { date: next }, ACTOR));

  console.log("\nPosted from a draft");
  const draft = await run((tx) => createDraftJournal(tx, input(), ACTOR));
  check("a draft posts no reversal", (await full(draft.id)).reversedBy === null);
  await run((tx) => updateDraftJournal(tx, draft.id, { ...input(), sourceType: undefined, memo: "Edited" }, ACTOR));
  check("an edit that does not say keeps it auto-reversing", (await full(draft.id)).sourceType === "ADJUSTMENT");
  await run((tx) => postJournal(tx, draft.id, ACTOR));
  check("posting it later posts the reversal too", ledgerDateKey((await full(draft.id)).reversedBy!.date) === ledgerDateKey(next));

  const plain = await run((tx) => createDraftJournal(tx, input(), ACTOR));
  await run((tx) => updateDraftJournal(tx, plain.id, { ...input(), sourceType: "MANUAL" }, ACTOR));
  await run((tx) => postJournal(tx, plain.id, ACTOR));
  check("one switched to an ordinary journal is not reversed", (await full(plain.id)).reversedBy === null);
  await run((tx) => reverseJournal(tx, plain.id, { date: next }, ACTOR));

  console.log("\nRefused, with nothing written and no number used");
  await refused("a day that is not a year end", "NOT_YEAR_END", (tx) => postNewJournal(tx, input(undefined, next), ACTOR));
  await refused("a bank account", "NOT_ADJUSTABLE", (tx) => postNewJournal(tx, input(bank!.id), ACTOR));
  await refused("corporation tax", "NOT_ADJUSTABLE", (tx) => postNewJournal(tx, input(tax!.id), ACTOR));

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exitCode = 1;
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
