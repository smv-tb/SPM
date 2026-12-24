/**
 * Integration check for reading statements in any layout: settings chosen on
 * the import screen are used and remembered, a file that no longer fits is not
 * read by guesswork, and changing the description columns cannot bring the
 * same lines in twice unnoticed.
 *
 * Never point this at production. See prisma/checks/README.md.
 *
 *   DATABASE_URL=postgresql://… npx tsx prisma/checks/statement-layouts.ts
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import type { AuditActor } from "@/lib/audit";
import { AccountingError } from "@/lib/accounting/errors";
import { createBankAccount, importStatement, previewStatement, type BankAccountInput } from "@/lib/accounting/statements";

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
const ACTOR: AuditActor = { type: "SYSTEM", label: "statement-layouts check" };
const RUN = Date.now();
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail: unknown = "") {
  if (ok) passed++;
  else failed++;
  console.log(`  ${ok ? "pass" : "FAIL"}  ${label}${ok ? "" : ` — ${JSON.stringify(detail)}`}`);
}
type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
const run = <T>(fn: (tx: Tx) => Promise<T>) => prisma.$transaction(fn, { maxWait: 30_000, timeout: 60_000 });
const bytes = (lines: string[]) => new TextEncoder().encode(lines.join("\n"));
const load = (id: string, file: Uint8Array, profile?: unknown, extra = {}) =>
  run((tx) => importStatement(tx, id, { fileName: "check.csv", bytes: file, profile, ...extra }, ACTOR));
const codeOf = (p: Promise<unknown>) => p.then(() => "allowed", (e) => (e instanceof AccountingError ? e.code : `${e}`));
const saved = async (id: string) =>
  (await prisma.bankAccount.findUniqueOrThrow({ where: { id } })).importProfile as Record<string, unknown>;

async function main() {
  const taken = new Set((await prisma.ledgerAccount.findMany({ select: { code: true } })).map((a) => a.code));
  const free = Array.from({ length: 98 }, (_, i) => String(1201 + i)).filter((c) => !taken.has(c));
  let n = 0;
  const account = async (over: Partial<BankAccountInput> = {}) => {
    const ledger = await prisma.ledgerAccount.create({ data: { code: free.shift()!, name: `Layout ${RUN} ${++n}`, type: "ASSET" } });
    const input = { name: `Layout ${RUN} ${n}`, ledgerAccountId: ledger.id, sortCode: "309950", accountNumber: String(RUN + n).slice(-8), ...over };
    return (await run((tx) => createBankAccount(tx, input as BankAccountInput, ACTOR))) as { id: string };
  };

  console.log("\nA title block, dashes in the dates and totals below");
  const naira = await account({ sortCode: undefined, currency: "NGN", bankName: "Example Bank", accountNumber: `00${String(RUN).slice(-8)}` });
  const titled = (extra: string[] = []) => bytes([
    "STATEMENT OF ACCOUNT,,,,,", ...extra, "NAME,EXAMPLE LTD,,START,01-01-2026,", "CURRENCY,NGN,,,,",
    "TXN DATE,VAL DATE,REMARKS,DEBIT,CREDIT,BALANCE",
    "16-02-2026,16-02-2026,TRANSFER IN,,1000,1000", "18-02-2026,18-02-2026,FEE,100,,900",
    "TOTAL DEBIT,100,,,,", "PRINTED BY:,SOMEONE,,,,23-12-2026 14:06",
  ]);
  const first = await previewStatement(prisma, naira.id, titled());
  check("the columns and date format are suggested", first.counts.toImport === 2 && first.profile.dateFormat === "DD-MM-YYYY", [first.columnProblems, first.counts]);
  check("the rows left out are reported", first.leftOut.above.length === 3 && first.leftOut.below.length === 2, first.leftOut);
  check("lines keep their row in the file", first.lines[0].row === 5, first.lines[0]);
  check("a suggestion cannot be imported unseen", first.suggested && (await codeOf(load(naira.id, titled()))) === "BAD_COLUMNS");
  await load(naira.id, titled(), { ...first.profile, headingRow: 4 });
  check("a heading row the columns find by themselves is not pinned", (await saved(naira.id)).headingRow === null);
  const longer = await previewStatement(prisma, naira.id, titled(["BRANCH,LAGOS,,,,"]));
  check("so a longer title next time still reads", longer.counts.duplicates === 2 && longer.counts.invalid === 0, longer.counts);

  console.log("\nA file with no headings");
  const plain = await account();
  const bare = bytes(["01.12.2026;SHOP;Card;12,50;D", "02.12.2026;PAY;Ref 1;100,00;C"]);
  const settings = {
    columns: { date: "Column 1", description: "Column 2", debit: null, credit: null, amount: "Column 4", direction: "Column 5" },
    dateFormat: "DD.MM.YYYY", numberFormat: "EU", amountSign: "BY_COLUMN", delimiter: ";", headingRow: 0,
  };
  await load(plain.id, bare, settings);
  const lines = await prisma.statementLine.findMany({ where: { bankAccountId: plain.id }, orderBy: { sequence: "asc" } });
  check("amounts take their direction from the other column", lines.map((l) => l.amount.toFixed(2)).join() === "-12.50,100.00", lines);
  const s = await saved(plain.id);
  check("every setting is remembered", s.headingRow === 0 && s.delimiter === ";" && s.amountSign === "BY_COLUMN" && s.numberFormat === "EU", s);
  check("and used with nothing sent", (await previewStatement(prisma, plain.id, bare)).counts.duplicates === 2);

  console.log("\nThe same lines read with another description");
  const changed = { ...settings, columns: { ...settings.columns, details: "Column 3" } };
  const again = await previewStatement(prisma, plain.id, bare, changed);
  check("are seen for what they are", again.counts.toImport === 2 && again.lookalikes === 2, [again.counts, again.lookalikes]);
  check("and refused", (await codeOf(load(plain.id, bare, changed))) === "LOOKALIKES");
  check("nothing was written", (await prisma.statementLine.count({ where: { bankAccountId: plain.id } })) === 2);
  const more = bytes(["02.12.2026;PAY;Ref 1;100,00;C", "02.12.2026;PAY TWO;Ref 2;100,00;C", "03.12.2026;SHOP;Card;12,50;D"]);
  const overlap = await previewStatement(prisma, plain.id, more);
  check("a real second payment of the same amount is not mistaken for one", overlap.lookalikes === 0 && overlap.counts.toImport === 2, [overlap.counts, overlap.lookalikes]);
  await load(plain.id, bare, changed, { allowLookalikes: true });
  const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "statement.import" }, orderBy: { chainSeq: "desc" } });
  check("confirming imports them, on the record", (audit.after as Record<string, unknown>).allowedLookalikes === 2, audit.after);

  console.log("\nA file that no longer fits");
  const other = await previewStatement(prisma, plain.id, bytes(["When,What,Amount", "2026-12-01,SHOP,-5.00"]), {
    ...settings, delimiter: null, headingRow: null,
  });
  check("settings that were sent are not replaced by suggestions", other.columnProblems.length > 0 && other.lines.length === 0, other.columnProblems);
  const uk = await account();
  const card = await previewStatement(prisma, uk.id, bytes(["Date,Description,Amount", "01/02/2026,SHOP,-5.00"]));
  check("one amount column still asks what positive means", card.columnProblems.length === 1 && card.columnProblems[0].field === "amount", card.columnProblems);
  check("dates that could be either way round are said to be", card.dateFormats.length === 2, card.dateFormats);

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
}
main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
