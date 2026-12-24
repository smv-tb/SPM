/**
 * Integration check for the posting service (src/lib/accounting/posting.ts).
 *
 * The unit tests cover the pure rules; this drives the real service against a
 * real Postgres, which is the only way to prove the things that only exist in
 * the database: gapless numbering under a row lock, the immutability triggers,
 * and that a rejected posting consumes no journal number.
 *
 * Never point this at production — it writes journals. See prisma/checks/README.md.
 *
 *   DATABASE_URL=postgresql://… npx tsx prisma/checks/posting-service.ts
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { toPence } from "@/lib/money";
import { AccountingError } from "@/lib/accounting/errors";
import { toLedgerDate } from "@/lib/accounting/dates";
import { buildTrialBalance } from "@/lib/accounting/trial-balance";
import {
  COMPANY_SETTINGS_ID,
  createDraftJournal,
  deleteDraftJournal,
  postJournal,
  postNewJournal,
  reverseJournal,
  updateDraftJournal,
} from "@/lib/accounting/posting";
import type { AuditActor } from "@/lib/audit";
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

const ACTOR: AuditActor = { type: "SYSTEM", label: "posting-service check" };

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

/** Runs `fn` and expects it to throw an AccountingError with `code`. */
async function expectRefusal(label: string, code: string, fn: () => Promise<unknown>) {
  try {
    await fn();
    check(label, false, "it was allowed");
  } catch (error) {
    const actual = error instanceof AccountingError ? error.code : `${error}`;
    check(label, actual === code, `expected ${code}, got ${actual}`);
  }
}

async function accountId(code: string): Promise<string> {
  const account = await prisma.ledgerAccount.findUniqueOrThrow({ where: { code } });
  return account.id;
}

async function nextNumber(): Promise<number> {
  const settings = await prisma.companySettings.findUniqueOrThrow({ where: { id: COMPANY_SETTINGS_ID } });
  return settings.nextJournalNumber;
}

/**
 * What the next posting should be numbered: the counter, unless the ledger
 * already holds that number (entries written outside the service), in which
 * case the service clamps past it. Mirrors `allocateJournalNumber`.
 */
async function expectedNumber(): Promise<number> {
  const highest = await prisma.journalEntry.aggregate({ _max: { number: true } });
  return Math.max(await nextNumber(), (highest._max.number ?? 0) + 1);
}

/** Net movement on an account across posted journals, in pence (debit positive). */
async function accountNet(id: string): Promise<number> {
  const sum = await prisma.journalLine.aggregate({
    where: { accountId: id, entry: { status: "POSTED" } },
    _sum: { debit: true, credit: true },
  });
  return toPence(sum._sum.debit ?? 0) - toPence(sum._sum.credit ?? 0);
}

async function main() {
  const bank = await accountId("1200");
  const grant = await accountId("4900");
  const rent = await accountId("6100");
  const stamp = Date.now();
  // Measured as a delta, so the check holds on a database that already has
  // postings (the SQL rule checks use these accounts too).
  const grantNetBefore = await accountNet(grant);

  const lines = (amount: string, debitAccount = bank, creditAccount = grant) => [
    { accountId: debitAccount, debit: toPence(amount), credit: 0 },
    { accountId: creditAccount, debit: 0, credit: toPence(amount) },
  ];

  // Start from a known lock state; other checks set and clear it.
  await prisma.companySettings.update({
    where: { id: COMPANY_SETTINGS_ID },
    data: { lockDate: null },
  });

  console.log("\nDrafts");
  const draft = await prisma.$transaction((tx) =>
    createDraftJournal(
      tx,
      { date: toLedgerDate("2026-05-10"), memo: `Draft ${stamp}`, lines: lines("500.00") },
      ACTOR
    )
  );
  check("draft has no number", draft.number === null);
  check("draft has two lines", draft.lines.length === 2);
  const draftAudit = await prisma.auditLog.count({
    where: { entityId: draft.id, action: "journal.create" },
  });
  check("draft creation is audited", draftAudit === 1);

  const edited = await prisma.$transaction((tx) =>
    updateDraftJournal(
      tx,
      draft.id,
      { date: toLedgerDate("2026-05-11"), memo: `Draft ${stamp} edited`, lines: lines("750.00") },
      ACTOR
    )
  );
  check("draft can be edited", toPence(edited.lines[0].debit) === 75000);

  await expectRefusal("draft rejects an unknown account", "INVALID_JOURNAL", () =>
    prisma.$transaction((tx) =>
      createDraftJournal(
        tx,
        {
          date: toLedgerDate("2026-05-10"),
          memo: "Bad account",
          lines: [
            { accountId: "does-not-exist", debit: 100, credit: 0 },
            { accountId: bank, debit: 0, credit: 100 },
          ],
        },
        ACTOR
      )
    )
  );

  console.log("\nPosting");
  const expected = await expectedNumber();
  const posted = await prisma.$transaction((tx) => postJournal(tx, draft.id, ACTOR));
  check("posting allocates the next number", posted.number === expected, `got ${posted.number}, expected ${expected}`);
  check("posting sets status and timestamp", posted.status === "POSTED" && posted.postedAt !== null);

  await expectRefusal("posted journal cannot be posted again", "NOT_DRAFT", () =>
    prisma.$transaction((tx) => postJournal(tx, posted.id, ACTOR))
  );
  await expectRefusal("posted journal cannot be edited", "NOT_DRAFT", () =>
    prisma.$transaction((tx) =>
      updateDraftJournal(
        tx,
        posted.id,
        { date: toLedgerDate("2026-05-11"), memo: "nope", lines: lines("1.00") },
        ACTOR
      )
    )
  );
  await expectRefusal("posted journal cannot be deleted", "NOT_DRAFT", () =>
    prisma.$transaction((tx) => deleteDraftJournal(tx, posted.id, ACTOR))
  );

  console.log("\nNumbering stays gapless when a posting is refused");
  const beforeRefused = await nextNumber();
  const unbalanced = await prisma.$transaction((tx) =>
    createDraftJournal(
      tx,
      {
        date: toLedgerDate("2026-05-12"),
        memo: `Unbalanced ${stamp}`,
        lines: [
          { accountId: bank, debit: 10000, credit: 0 },
          { accountId: grant, debit: 0, credit: 9999 },
        ],
      },
      ACTOR
    )
  );
  await expectRefusal("unbalanced journal is refused", "INVALID_JOURNAL", () =>
    prisma.$transaction((tx) => postJournal(tx, unbalanced.id, ACTOR))
  );
  check(
    "a refused posting consumes no number",
    (await nextNumber()) === beforeRefused,
    `counter moved to ${await nextNumber()}`
  );
  await prisma.$transaction((tx) => deleteDraftJournal(tx, unbalanced.id, ACTOR));

  console.log("\nReversal");
  const reversal = await prisma.$transaction((tx) =>
    reverseJournal(tx, posted.id, { date: toLedgerDate("2026-05-20") }, ACTOR)
  );
  check("reversal is posted with its own number", reversal.status === "POSTED" && reversal.number === posted.number! + 1);
  check("reversal mirrors the original", toPence(reversal.lines[0].credit) === 75000 && toPence(reversal.lines[0].debit) === 0);
  check("reversal links to the original", reversal.reversesId === posted.id);

  await expectRefusal("a journal cannot be reversed twice", "ALREADY_REVERSED", () =>
    prisma.$transaction((tx) => reverseJournal(tx, posted.id, { date: toLedgerDate("2026-05-21") }, ACTOR))
  );
  await expectRefusal("a reversal cannot itself be reversed", "REVERSAL_OF_REVERSAL", () =>
    prisma.$transaction((tx) => reverseJournal(tx, reversal.id, { date: toLedgerDate("2026-05-21") }, ACTOR))
  );

  const openDraft = await prisma.$transaction((tx) =>
    createDraftJournal(tx, { date: toLedgerDate("2026-05-22"), memo: `Draft ${stamp} 2`, lines: lines("10.00") }, ACTOR)
  );
  await expectRefusal("an unposted journal cannot be reversed", "NOT_POSTED", () =>
    prisma.$transaction((tx) => reverseJournal(tx, openDraft.id, { date: toLedgerDate("2026-05-23") }, ACTOR))
  );
  await prisma.$transaction((tx) => deleteDraftJournal(tx, openDraft.id, ACTOR));

  console.log("\nLock date");
  await prisma.companySettings.update({
    where: { id: COMPANY_SETTINGS_ID },
    data: { lockDate: toLedgerDate("2026-06-30") },
  });
  await expectRefusal("posting inside a locked period is refused", "INVALID_JOURNAL", () =>
    prisma.$transaction((tx) =>
      postNewJournal(
        tx,
        { date: toLedgerDate("2026-06-30"), memo: `Locked ${stamp}`, lines: lines("42.00") },
        ACTOR
      )
    )
  );
  const afterLock = await prisma.$transaction((tx) =>
    postNewJournal(
      tx,
      { date: toLedgerDate("2026-07-01"), memo: `After lock ${stamp}`, lines: lines("42.00", rent, bank) },
      ACTOR
    )
  );
  check("posting after the lock date succeeds", afterLock.status === "POSTED");
  await prisma.companySettings.update({ where: { id: COMPANY_SETTINGS_ID }, data: { lockDate: null } });

  console.log("\nTrial balance over posted data");
  const accounts = await prisma.ledgerAccount.findMany({
    select: { id: true, code: true, name: true, type: true },
  });
  const grouped = await prisma.journalLine.groupBy({
    by: ["accountId"],
    where: { entry: { status: "POSTED" } },
    _sum: { debit: true, credit: true },
  });
  const tb = buildTrialBalance(
    accounts,
    grouped.map((g) => ({
      accountId: g.accountId,
      debit: toPence(g._sum.debit ?? 0),
      credit: toPence(g._sum.credit ?? 0),
    }))
  );
  check("posted ledger balances", tb.balanced, `debits ${tb.totalDebit} vs credits ${tb.totalCredit}`);
  // This run touched the grant account only through the journal and its
  // reversal, so its balance must be exactly where it started.
  const grantNetAfter = await accountNet(grant);
  check(
    "a journal and its reversal cancel out",
    grantNetAfter === grantNetBefore,
    `moved by ${grantNetAfter - grantNetBefore}p`
  );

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
  .finally(async () => {
    await prisma.$disconnect();
  });
