/**
 * Concurrency check for the posting service: fires postings and reversals in
 * parallel against a real Postgres to prove what the design only claims —
 * journal numbers stay unique and gapless under contention, a refused posting
 * consumes no number even mid-race, and a journal is reversed at most once.
 *
 * Never point this at production — it writes journals.
 *
 *   DATABASE_URL=postgresql://postgres@127.0.0.1:55432/books_fresh \
 *     npx tsx prisma/checks/concurrency.ts
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { toLedgerDate } from "@/lib/accounting/dates";
import { AccountingError } from "@/lib/accounting/errors";
import { createDraftJournal, postJournal, postNewJournal, reverseJournal } from "@/lib/accounting/posting";
import type { AuditActor } from "@/lib/audit";
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL, max: 10 }) });
const ACTOR: AuditActor = { type: "SYSTEM", label: "concurrency check" };

let passed = 0;
const failures: string[] = [];

function check(label: string, ok: boolean, detail = "") {
  if (ok) {
    passed++;
    console.log(`  pass  ${label}`);
  } else {
    failures.push(`${label}${detail ? ` — ${detail}` : ""}`);
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

function isContiguous(numbers: number[]): boolean {
  const sorted = [...numbers].sort((a, b) => a - b);
  return sorted.every((n, i) => i === 0 || n === sorted[i - 1] + 1);
}

async function main() {
  const bank = (await prisma.ledgerAccount.findUniqueOrThrow({ where: { code: "1200" } })).id;
  const income = (await prisma.ledgerAccount.findUniqueOrThrow({ where: { code: "4100" } })).id;
  const date = toLedgerDate("2026-08-15");
  const stamp = Date.now();

  const balanced = (pence: number) => [
    { accountId: bank, debit: pence, credit: 0 },
    { accountId: income, debit: 0, credit: pence },
  ];

  // Postings wait on one row lock, so give each transaction room to queue.
  const txOptions = { maxWait: 20_000, timeout: 20_000 };

  console.log("\n20 postings at once");
  const drafts = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      prisma.$transaction((tx) =>
        createDraftJournal(tx, { date, memo: `Race ${stamp} #${i}`, lines: balanced(100 + i) }, ACTOR)
      )
    )
  );
  const highestBefore = (await prisma.journalEntry.aggregate({ _max: { number: true } }))._max.number ?? 0;

  const results = await Promise.allSettled(
    drafts.map((d) => prisma.$transaction((tx) => postJournal(tx, d.id, ACTOR), txOptions))
  );
  const posted = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  const errors = results.flatMap((r) => (r.status === "rejected" ? [String(r.reason?.message ?? r.reason)] : []));
  const numbers = posted.map((p) => p.number!);

  check("all 20 parallel postings succeed", posted.length === 20, errors.slice(0, 2).join(" | "));
  check("no two journals share a number", new Set(numbers).size === numbers.length);
  check("the numbers form an unbroken run", isContiguous(numbers), JSON.stringify([...numbers].sort((a, b) => a - b)));
  check(
    "the run starts right after the previous highest number",
    Math.min(...numbers) === highestBefore + 1,
    `started at ${Math.min(...numbers)}, previous highest ${highestBefore}`
  );

  console.log("\nRefused postings mixed into a race");
  const mixedDrafts = await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      prisma.$transaction((tx) =>
        createDraftJournal(
          tx,
          {
            date,
            memo: `Mixed ${stamp} #${i}`,
            // Every third journal is out by a penny, so posting it must be refused.
            lines:
              i % 3 === 0
                ? [
                    { accountId: bank, debit: 500, credit: 0 },
                    { accountId: income, debit: 0, credit: 499 },
                  ]
                : balanced(500),
          },
          ACTOR
        )
      )
    )
  );
  const mixedBefore = (await prisma.journalEntry.aggregate({ _max: { number: true } }))._max.number ?? 0;
  const mixed = await Promise.allSettled(
    mixedDrafts.map((d) => prisma.$transaction((tx) => postJournal(tx, d.id, ACTOR), txOptions))
  );
  const mixedPosted = mixed.flatMap((r) => (r.status === "fulfilled" ? [r.value.number!] : []));
  const mixedRefused = mixed.filter(
    (r) => r.status === "rejected" && r.reason instanceof AccountingError && r.reason.code === "INVALID_JOURNAL"
  );
  check("the 8 balanced journals post", mixedPosted.length === 8, `posted ${mixedPosted.length}`);
  check("the 4 unbalanced journals are refused", mixedRefused.length === 4, `refused ${mixedRefused.length}`);
  check(
    "refusals mid-race leave no gap in the numbers",
    isContiguous(mixedPosted) && Math.min(...mixedPosted) === mixedBefore + 1,
    JSON.stringify([...mixedPosted].sort((a, b) => a - b))
  );
  const settings = await prisma.companySettings.findUniqueOrThrow({ where: { id: "default" } });
  check(
    "the counter ends exactly one past the last number used",
    settings.nextJournalNumber === Math.max(...mixedPosted) + 1,
    `counter ${settings.nextJournalNumber}, last used ${Math.max(...mixedPosted)}`
  );

  console.log("\nFive simultaneous reversals of one journal");
  const target = await prisma.$transaction((tx) =>
    postNewJournal(tx, { date, memo: `Reverse race ${stamp}`, lines: balanced(777) }, ACTOR)
  );
  const reversals = await Promise.allSettled(
    Array.from({ length: 5 }, () =>
      prisma.$transaction(
        (tx) => reverseJournal(tx, target.id, { date: toLedgerDate("2026-08-16") }, ACTOR),
        txOptions
      )
    )
  );
  const won = reversals.filter((r) => r.status === "fulfilled");
  const lost = reversals.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
  check("exactly one reversal succeeds", won.length === 1, `${won.length} succeeded`);
  check(
    "the others are refused as already reversed, not with a raw error",
    lost.length === 4 && lost.every((e) => e instanceof AccountingError && e.code === "ALREADY_REVERSED"),
    lost.map((e) => (e instanceof AccountingError ? e.code : String(e?.message ?? e).slice(0, 80))).join(" | ")
  );
  check(
    "only one reversal exists in the ledger",
    (await prisma.journalEntry.count({ where: { reversesId: target.id } })) === 1
  );

  console.log("\nWhole ledger after the races");
  const all = await prisma.journalEntry.findMany({ where: { status: "POSTED" }, select: { number: true } });
  const allNumbers = all.map((e) => e.number!);
  check(
    "every posted journal number is unique and the sequence 1..n has no gaps",
    new Set(allNumbers).size === allNumbers.length &&
      isContiguous(allNumbers) &&
      Math.min(...allNumbers) === 1,
    `${allNumbers.length} journals, max ${Math.max(...allNumbers)}`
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
