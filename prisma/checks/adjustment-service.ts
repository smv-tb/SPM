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

/**
 * Posts an accrual with raw SQL, as another writer or a psql session might:
 * no service, no number counter. `reversalDate` is null for none at all.
 */
async function postRawAdjustment(
  tx: Tx,
  id: string,
  date: Date,
  reversalDate: Date | null,
  accounts: { debit: string; credit: string }
) {
  const nextNumber = async () =>
    Number((await tx.$queryRawUnsafe<{ n: number }[]>(`SELECT COALESCE(MAX("number"), 0) + 1 AS n FROM "journal_entries"`))[0]!.n);
  const lines = (entryId: string, debit: string, credit: string) =>
    tx.$executeRawUnsafe(
      `INSERT INTO journal_lines (id, "entryId", "lineNumber", "accountId", debit, credit)
       VALUES ($1, $2, 1, $3, 1200.00, 0), ($4, $2, 2, $5, 0, 1200.00)`,
      `${entryId}-d`, entryId, debit, `${entryId}-c`, credit
    );

  await tx.$executeRawUnsafe(
    `INSERT INTO journal_entries (id, date, memo, status, "sourceType", "updatedAt")
     VALUES ($1, $2::date, 'Raw adjustment', 'DRAFT', 'ADJUSTMENT', now())`,
    id, ledgerDateKey(date)
  );
  await lines(id, accounts.debit, accounts.credit);

  if (reversalDate) {
    await tx.$executeRawUnsafe(
      `INSERT INTO journal_entries (id, date, memo, status, "sourceType", "reversesId", "updatedAt")
       VALUES ($1, $2::date, 'Raw reversal', 'DRAFT', 'REVERSAL', $3, now())`,
      `${id}-r`, ledgerDateKey(reversalDate), id
    );
    await lines(`${id}-r`, accounts.credit, accounts.debit);
  }

  await tx.$executeRawUnsafe(
    `UPDATE journal_entries SET status = 'POSTED', "number" = $2, "postedAt" = now() WHERE id = $1`,
    id, await nextNumber()
  );
  if (reversalDate) {
    await tx.$executeRawUnsafe(
      `UPDATE journal_entries SET status = 'POSTED', "number" = $2, "postedAt" = now() WHERE id = $1`,
      `${id}-r`, await nextNumber()
    );
  }
}

async function main() {
  const settings = await prisma.companySettings.findUniqueOrThrow({ where: { id: COMPANY_SETTINGS_ID } });
  const { end } = financialYearContaining(toLedgerDate("2060-06-15"), settings.yearStartMonth, settings.yearStartDay);
  const next = new Date(end.getTime() + 86_400_000);
  const account = (code: string) => prisma.ledgerAccount.findUniqueOrThrow({ where: { code } });
  const [cost, accruals, bank, tax, vat, equity, prepayments] = await Promise.all(
    ["6510", "2150", "1200", "2220", "2200", "3100", "1150"].map(account)
  );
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
  await refused("the VAT account", "NOT_ADJUSTABLE", (tx) => postNewJournal(tx, input(vat!.id), ACTOR));
  await refused("an equity account", "NOT_ADJUSTABLE", (tx) => postNewJournal(tx, input(equity!.id), ACTOR));
  await refused("a VAT-coded line", "NOT_ADJUSTABLE", (tx) =>
    postNewJournal(tx, { ...input(), lines: input().lines.map((l) => ({ ...l, vatCode: "S20" })) }, ACTOR)
  );

  console.log("\nA lock date on the year end");
  await prisma.companySettings.update({ where: { id: COMPANY_SETTINGS_ID }, data: { lockDate: end } });
  try {
    await refused("a journal dated the year end is refused and takes no number", "LOCKED_PERIOD", (tx) =>
      postNewJournal(tx, input(), ACTOR)
    );
  } finally {
    await prisma.companySettings.update({ where: { id: COMPANY_SETTINGS_ID }, data: { lockDate: settings.lockDate } });
  }

  console.log("\nA prepayment");
  const paidAhead = (): JournalInput => ({
    date: end,
    memo: "Insurance paid in advance",
    sourceType: "ADJUSTMENT",
    lines: [
      { accountId: prepayments!.id, debit: 600_00, credit: 0 },
      { accountId: cost!.id, debit: 0, credit: 600_00 },
    ],
  });
  const prepaid = await full((await run((tx) => postNewJournal(tx, paidAhead(), ACTOR))).id);
  check(
    "the prepayment is reversed on the first day of the next year too",
    Boolean(prepaid.reversedBy) && ledgerDateKey(prepaid.reversedBy!.date) === ledgerDateKey(next),
    prepaid.reversedBy
  );
  const held = async (to: Date) => {
    const s = await prisma.journalLine.aggregate({
      where: { accountId: prepayments!.id, entry: { status: "POSTED", date: { gte: end, lte: to } } },
      _sum: { debit: true, credit: true },
    });
    return Number(s._sum.debit ?? 0) - Number(s._sum.credit ?? 0);
  };
  check("it is a prepayment at the year end and used up on the next day", (await held(end)) === 600 && (await held(next)) === 0, [await held(next)]);

  console.log("\nThe database keeps the rule too (raw SQL)");
  const raw = `raw-${Date.now()}`;
  const rawAccounts = { debit: cost!.id, credit: accruals!.id };
  const failure = (e: unknown) => String(e);
  const noReversal = await run((tx) => postRawAdjustment(tx, `${raw}-a`, end, null, rawAccounts)).then(() => "allowed", failure);
  check("a raw posted adjustment with no reversal fails at commit", /posted reversal/.test(noReversal), noReversal);
  check("and leaves nothing behind", (await prisma.journalEntry.count({ where: { id: { startsWith: `${raw}-a` } } })) === 0);
  const wrongDay = await run((tx) => postRawAdjustment(tx, `${raw}-b`, end, end, rawAccounts)).then(() => "allowed", failure);
  check("a reversal on the wrong day fails at commit too", /posted reversal/.test(wrongDay), wrongDay);
  await run((tx) => postRawAdjustment(tx, `${raw}-c`, end, next, rawAccounts));
  const rawPosted = await full(`${raw}-c`);
  check(
    "one with its matching reversal posts",
    rawPosted.status === "POSTED" && rawPosted.reversedBy?.status === "POSTED" && ledgerDateKey(rawPosted.reversedBy.date) === ledgerDateKey(next),
    rawPosted
  );

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exitCode = 1;
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
