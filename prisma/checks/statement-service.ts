/**
 * Integration check for statement import (src/lib/accounting/statements.ts)
 * against a real Postgres, using files shaped like the Lloyds export: bank
 * account set-up, preview, import, duplicate protection across overlapping
 * exports, the running-balance and continuity checks, a file for the wrong
 * account, undo, and two imports of the same file at once.
 *
 * Never point this at production. See prisma/checks/README.md.
 *
 *   DATABASE_URL=postgresql://… npx tsx prisma/checks/statement-service.ts
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { AccountingError } from "@/lib/accounting/errors";
import {
  bankPosition,
  createBankAccount,
  importStatement,
  previewStatement,
  undoStatementImport,
  updateBankAccount,
} from "@/lib/accounting/statements";
import { postNewJournal } from "@/lib/accounting/posting";
import { bankAccountNumberContext, openNumber } from "@/lib/accounting/bank-numbers";
import { reconcile } from "@/lib/accounting/reconciliation";
import type { AuditActor } from "@/lib/audit";
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

const ACTOR: AuditActor = { type: "SYSTEM", label: "statement-service check" };
const RUN = Date.now();
const SORT = "30-99-50";
const NUMBER = String(RUN).slice(-8);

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

/** A Lloyds export, newest first, from [date, type, description, out, in, balance] rows. */
function lloyds(rows: [string, string, string, string, string, string][], account = NUMBER): Uint8Array {
  const lines = [
    "Transaction Date,Transaction Type,Sort Code,Account Number,Transaction Description,Debit Amount,Credit Amount,Balance",
    ...rows.map(([d, t, desc, out, inn, bal]) => `${d},${t},'${SORT},${account},${desc},${out},${inn},${bal}`),
  ];
  return new TextEncoder().encode(lines.join("\r\n") + "\r\n");
}

const october = lloyds([
  ["03/10/2026", "DEB", "AMAZON MKTPLACE", "12.99", "", "2487.01"],
  ["02/10/2026", "FPI", '"ACME FRANK, INV001"', "", "1250.00", "2500.00"],
  ["01/10/2026", "DD", "HMRC NDDS", "250.00", "", "1250.00"],
]);
/** Overlaps the first file by two lines, then two new ones. */
const overlap = lloyds([
  ["05/10/2026", "FPO", "SUPPLIER LTD", "100.00", "", "2383.51"],
  ["04/10/2026", "DEB", "COSTA COFFEE", "3.50", "", "2483.51"],
  ["03/10/2026", "DEB", "AMAZON MKTPLACE", "12.99", "", "2487.01"],
  ["02/10/2026", "FPI", '"ACME FRANK, INV001"', "", "1250.00", "2500.00"],
]);

async function main() {
  console.log("\nStatement import check\n");

  const taken = new Set((await prisma.ledgerAccount.findMany({ select: { code: true } })).map((a) => a.code));
  const code = Array.from({ length: 80 }, (_, i) => String(1220 + i)).find((c) => !taken.has(c));
  if (!code) throw new Error("No free 12xx code for the check");
  const ledger = await prisma.ledgerAccount.create({
    data: { code, name: `Statement check ${RUN}`, type: "ASSET" },
  });
  const debtors = await prisma.ledgerAccount.findUniqueOrThrow({ where: { code: "1100" } });

  // ── Bank accounts ─────────────────────────────────────────────────────────
  await expectRefusal("trade debtors is not a bank account", "NOT_A_BANK_ACCOUNT", () =>
    prisma.$transaction((tx) =>
      createBankAccount(tx, { name: "x", ledgerAccountId: debtors.id, sortCode: SORT, accountNumber: NUMBER }, ACTOR)
    )
  );
  await expectRefusal("a sort code is six digits", "INVALID_SORT_CODE", () =>
    prisma.$transaction((tx) =>
      createBankAccount(tx, { name: "x", ledgerAccountId: ledger.id, sortCode: "30-99", accountNumber: NUMBER }, ACTOR)
    )
  );
  const bank = await prisma.$transaction((tx) =>
    createBankAccount(
      tx,
      { name: `Lloyds business ${RUN}`, ledgerAccountId: ledger.id, sortCode: SORT, accountNumber: NUMBER },
      ACTOR
    )
  );
  check("the sort code is stored as digits", bank.sortCode === "309950");
  check("the account number is stored sealed, not as digits", bank.accountNumber!.startsWith("v1.") && !bank.accountNumber!.includes(NUMBER));
  check("the number opens again under its own row", openNumber(bank.accountNumber!, bankAccountNumberContext(bank.id)) === NUMBER);
  check("a blind index is kept for duplicate detection", typeof bank.accountNumberIdx === "string" && bank.accountNumberIdx.length > 10);
  const createAudit = await prisma.auditLog.findFirst({
    where: { action: "bank_account.create", entityId: bank.id }, orderBy: { occurredAt: "desc" },
  });
  const auditedAfter = (createAudit?.after ?? {}) as Record<string, unknown>;
  check("the audit row holds the number masked, never whole or sealed",
    auditedAfter.accountNumber === `••••${NUMBER.slice(-4)}` && !("accountNumberIdx" in auditedAfter) &&
    !JSON.stringify(auditedAfter).includes("v1."));
  const code2 = Array.from({ length: 80 }, (_, i) => String(1220 + i)).find((c) => !taken.has(c) && c !== code);
  const otherLedger = code2
    ? await prisma.ledgerAccount.create({ data: { code: code2, name: `Dup test ${RUN}`, type: "ASSET" } })
    : null;
  if (otherLedger) {
    await expectRefusal("the same details cannot be set up twice", "DUPLICATE_ACCOUNT", () =>
      prisma.$transaction((tx) =>
        createBankAccount(tx, { name: "dup", ledgerAccountId: otherLedger.id, sortCode: SORT, accountNumber: NUMBER }, ACTOR)
      )
    );
  }
  await expectRefusal("one ledger account has one bank account", "ALREADY_LINKED", () =>
    prisma.$transaction((tx) =>
      createBankAccount(tx, { name: "y", ledgerAccountId: ledger.id, sortCode: "111111", accountNumber: "22222222" }, ACTOR)
    )
  );
  await expectDbRefusal("the database refuses a bank account on trade debtors", () =>
    prisma.bankAccount.update({ where: { id: bank.id }, data: { ledgerAccountId: debtors.id } })
  );

  // ── Preview and import ────────────────────────────────────────────────────
  const preview = await previewStatement(prisma, bank.id, october);
  check("the Lloyds columns are found with no set-up", preview.columnProblems.length === 0);
  check("lines are put oldest first", preview.lines.map((l) => l.date).join(",") === "2026-10-01,2026-10-02,2026-10-03");
  check("the running balance follows", preview.balances.breaks.length === 0 && preview.balances.opening === 150000);
  check("nothing is written by a preview", (await prisma.statementLine.count({ where: { bankAccountId: bank.id } })) === 0);

  const first = await prisma.$transaction((tx) =>
    importStatement(tx, bank.id, { fileName: "lloyds-oct.csv", bytes: october }, ACTOR)
  );
  const lines = await prisma.statementLine.findMany({
    where: { bankAccountId: bank.id },
    orderBy: { sequence: "asc" },
  });
  check("three lines are imported", first.batch.lineCount === 3 && lines.length === 3);
  check(
    "money in is positive, money out negative",
    lines.map((l) => l.amount.toFixed(2)).join(",") === "-250.00,1250.00,-12.99"
  );
  check("the quoted description keeps its comma", lines[1].description === "ACME FRANK, INV001");
  check(
    "the import records the statement's opening and closing balance",
    first.batch.openingBalance?.toFixed(2) === "1500.00" && first.batch.closingBalance?.toFixed(2) === "2487.01"
  );

  // ── Duplicates ────────────────────────────────────────────────────────────
  await expectRefusal("the same file twice imports nothing", "NOTHING_NEW", () =>
    prisma.$transaction((tx) => importStatement(tx, bank.id, { fileName: "again.csv", bytes: october }, ACTOR))
  );
  const overlapPreview = await previewStatement(prisma, bank.id, overlap);
  check(
    "an overlapping export shows its two old lines as duplicates",
    overlapPreview.counts.duplicates === 2 && overlapPreview.counts.toImport === 2
  );
  check("and picks up where the statement stood", overlapPreview.continuity?.follows === true);
  const second = await prisma.$transaction((tx) =>
    importStatement(tx, bank.id, { fileName: "lloyds-oct-2.csv", bytes: overlap }, ACTOR)
  );
  check("only the two new lines are written", second.batch.lineCount === 2 && second.batch.duplicateCount === 2);
  const position = await bankPosition(prisma, bank);
  check(
    "the statement now stands at £2,383.51 on 5 October",
    position.statementBalance === 238351 && position.statementDate === "2026-10-05",
    JSON.stringify(position)
  );

  // ── Problems in the file ──────────────────────────────────────────────────
  const gap = lloyds([["09/10/2026", "DEB", "AFTER A GAP", "10.00", "", "2000.00"]]);
  const gapPreview = await previewStatement(prisma, bank.id, gap);
  check("a file that does not follow on is flagged", gapPreview.continuity?.follows === false);

  await expectRefusal("a file for another account is refused", "INVALID_LINES", () =>
    prisma.$transaction((tx) =>
      importStatement(tx, bank.id, { fileName: "other.csv", bytes: lloyds([["06/10/2026", "DEB", "X", "1.00", "", "1.00"]], "87654321") }, ACTOR)
    )
  );
  const broken = lloyds([
    ["08/10/2026", "DEB", "TWO", "10.00", "", "2367.01"],
    // 2,383.51 − 10.00 is 2,373.51; the second line then claims 2,367.01.
  ["07/10/2026", "DEB", "ONE", "10.00", "", "2373.51"],
  ]);
  await expectRefusal("a broken running balance stops the import", "BALANCE_BREAKS", () =>
    prisma.$transaction((tx) => importStatement(tx, bank.id, { fileName: "broken.csv", bytes: broken }, ACTOR))
  );
  const forced = await prisma.$transaction((tx) =>
    importStatement(tx, bank.id, { fileName: "broken.csv", bytes: broken, allowBalanceBreaks: true }, ACTOR)
  );
  const forcedAudit = await prisma.auditLog.findFirst({
    where: { entityType: "StatementImport", entityId: forced.batch.id, action: "statement.import" },
  });
  check(
    "importing anyway is recorded in the audit log",
    (forcedAudit?.after as { allowedBalanceBreaks?: boolean } | null)?.allowedBalanceBreaks === true
  );

  const eu = new TextEncoder().encode(
    "Datum;Typ;Beschreibung;Soll;Haben;Saldo\r\n10.10.2026;DEB;EU FILE;1.000,00;;1.367,01\r\n"
  );
  const euPreview = await previewStatement(prisma, bank.id, eu, {
    columns: { date: "Datum", type: "Typ", description: "Beschreibung", debit: "Soll", credit: "Haben", balance: "Saldo", sortCode: null, accountNumber: null },
    dateFormat: "DD/MM/YYYY",
    numberFormat: "EU",
  });
  check(
    "a mapped semicolon file in EU number format reads, but its date format must match",
    euPreview.lines[0]?.amount === -100000 && euPreview.lines[0].errors.some((e) => e.includes("DD/MM/YYYY"))
  );

  // ── Statement lines are the bank's record ─────────────────────────────────
  await expectDbRefusal("a statement line cannot be edited", () =>
    prisma.statementLine.update({ where: { id: lines[0].id }, data: { amount: "1.00" } })
  );
  // Reconcile the HMRC line (−£250 on 1 October) against a journal for it.
  const tax = await prisma.ledgerAccount.findFirstOrThrow({ where: { type: "EXPENSE", isArchived: false } });
  await prisma.$transaction(async (tx) => {
    const journal = await postNewJournal(
      tx,
      {
        date: new Date("2026-10-01T00:00:00Z"),
        memo: `HMRC ${RUN}`,
        lines: [
          { accountId: tax.id, debit: 25000, credit: 0 },
          { accountId: ledger.id, debit: 0, credit: 25000 },
        ],
      },
      ACTOR
    );
    const bankLine = await tx.journalLine.findFirstOrThrow({ where: { entryId: journal.id, accountId: ledger.id } });
    return reconcile(tx, { bankAccountId: bank.id, statementLineIds: [lines[0].id], journalLineIds: [bankLine.id] }, ACTOR);
  });
  check(
    "reconciliation may mark a line",
    (await prisma.statementLine.findUniqueOrThrow({ where: { id: lines[0].id } })).reconciledAt !== null
  );
  await expectDbRefusal("but not without a reconciliation", () =>
    prisma.statementLine.update({ where: { id: lines[1].id }, data: { reconciledAt: new Date() } })
  );
  await expectDbRefusal("a reconciled line cannot be removed", () =>
    prisma.statementLine.delete({ where: { id: lines[0].id } })
  );
  await expectRefusal("an import with reconciled lines cannot be undone", "RECONCILED", () =>
    prisma.$transaction((tx) => undoStatementImport(tx, first.batch.id, ACTOR))
  );
  await expectRefusal("details cannot change once statements are in", "HAS_STATEMENTS", () =>
    prisma.$transaction((tx) => updateBankAccount(tx, bank.id, { sortCode: "111111" }, ACTOR))
  );

  // ── Undo ──────────────────────────────────────────────────────────────────
  await prisma.$transaction((tx) => undoStatementImport(tx, second.batch.id, ACTOR));
  check("undo removes the import's lines", (await prisma.statementLine.count({ where: { importId: second.batch.id } })) === 0);
  const undone = await prisma.statementImport.findUniqueOrThrow({ where: { id: second.batch.id } });
  check("and keeps the import on record as undone", undone.status === "UNDONE" && undone.undoneAt !== null);
  await expectRefusal("an import is undone once", "ALREADY_UNDONE", () =>
    prisma.$transaction((tx) => undoStatementImport(tx, second.batch.id, ACTOR))
  );
  await expectDbRefusal("the database refuses deleting an import", () =>
    prisma.statementImport.delete({ where: { id: first.batch.id } })
  );
  const again = await previewStatement(prisma, bank.id, overlap);
  check("after an undo its lines can be imported again", again.counts.toImport === 2);

  // ── Two imports of one file at once ───────────────────────────────────────
  const slow = { maxWait: 30_000, timeout: 30_000 };
  const raced = await Promise.allSettled(
    [0, 1, 2].map(() =>
      prisma.$transaction((tx) => importStatement(tx, bank.id, { fileName: "race.csv", bytes: overlap }, ACTOR), slow)
    )
  );
  const won = raced.filter((r) => r.status === "fulfilled").length;
  const lostCleanly = raced.every(
    (r) => r.status === "fulfilled" || (r.reason instanceof AccountingError && r.reason.code === "NOTHING_NEW")
  );
  check("of three simultaneous imports of one file, one writes", won === 1, `${won}`);
  check("the others find nothing new, rather than failing on the unique index", lostCleanly);
  check(
    "and no line is held twice",
    (await prisma.statementLine.count({ where: { bankAccountId: bank.id } })) === 3 + 2 + 2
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
