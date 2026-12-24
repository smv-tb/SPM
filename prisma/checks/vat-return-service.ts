/**
 * Integration check for VAT returns (src/lib/accounting/vat-returns.ts and the
 * `_add_vat_returns` migration).
 *
 * Posts document-shaped journals (as invoice and bill approval post them, VAT
 * code on the net and the VAT line), previews and files a return, then tries
 * to get round each rule with raw SQL. Uses 2021 dates so other checks'
 * postings in the shared database stay out of its periods.
 *
 * Never point this at production. See prisma/checks/README.md.
 *
 *   DATABASE_URL=postgresql://… npx tsx prisma/checks/vat-return-service.ts
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { AccountingError } from "@/lib/accounting/errors";
import { calendarDateKey, toLedgerDate } from "@/lib/accounting/dates";
import { postNewJournal, reverseJournal, createDraftJournal } from "@/lib/accounting/posting";
import { fileVatReturn, loadVatReturn, previewVatReturn } from "@/lib/accounting/vat-returns";
import type { VatBoxes } from "@/lib/accounting/vat-return";
import type { JournalLineDraft } from "@/lib/accounting/journal";
import type { AuditActor } from "@/lib/audit";
import { BUSINESS_TIME_ZONE } from "@/lib/constants";

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
const ACTOR: AuditActor = { type: "SYSTEM", label: "vat-return check" };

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
    const actual = error instanceof AccountingError ? error.code : `${error}`;
    check(label, actual === code, `expected ${code}, got ${actual}`);
  }
}

async function expectSqlRefusal(label: string, pattern: RegExp, sql: string) {
  try {
    await prisma.$executeRawUnsafe(sql);
    check(label, false, "the database allowed it");
  } catch (error) {
    check(label, pattern.test(String(error)), String(error).slice(0, 200));
  }
}

const p = (pounds: number) => Math.round(pounds * 100);

async function main() {
  const ids = new Map<string, string>();
  for (const a of await prisma.ledgerAccount.findMany({ select: { id: true, code: true } })) ids.set(a.code, a.id);
  const expense = await prisma.ledgerAccount.findFirstOrThrow({
    where: { type: "EXPENSE", isArchived: false },
    orderBy: { code: "asc" },
  });
  const acc = (code: string) => {
    const id = ids.get(code);
    if (!id) throw new Error(`no account ${code}`);
    return id;
  };
  const ln = (accountId: string, debit: number, credit: number, vatCode: string | null = null): JournalLineDraft => ({
    accountId,
    debit: p(debit),
    credit: p(credit),
    vatCode,
  });
  const post = (date: string, memo: string, lines: JournalLineDraft[]) =>
    prisma.$transaction((tx) => postNewJournal(tx, { date: toLedgerDate(date), memo, reference: null, lines }, ACTOR));

  await prisma.companySettings.update({ where: { id: "default" }, data: { vatRegistered: false, lockDate: null } });

  console.log("▶ a quarter of document-shaped postings");
  const invoice = await post("2021-01-10", "VAT check invoice", [
    ln(acc("1100"), 1200, 0),
    ln(acc("4000"), 0, 1000, "S20"),
    ln(acc("2200"), 0, 200, "S20"),
  ]);
  await post("2021-02-05", "VAT check bill", [
    ln(expense.id, 300, 0, "S20"),
    ln(acc("2200"), 60, 0, "S20"),
    ln(acc("2100"), 0, 360),
  ]);
  await post("2021-03-01", "VAT check reverse-charge bill", [ln(expense.id, 100, 0, "DRC20"), ln(acc("2100"), 0, 100)]);
  await post("2021-03-02", "VAT check wages, no code", [ln(expense.id, 500, 0), ln(acc("2100"), 0, 500)]);
  // A draft with a code must not count.
  await prisma.$transaction((tx) =>
    createDraftJournal(
      tx,
      { date: toLedgerDate("2021-03-03"), memo: "VAT check draft", reference: null, lines: [ln(acc("4000"), 0, 999, "S20"), ln(acc("1100"), 999, 0)] },
      ACTOR
    )
  );

  const q1 = await prisma.$transaction((tx) => previewVatReturn(tx, toLedgerDate("2021-01-01"), toLedgerDate("2021-03-31")));
  const want: VatBoxes = { box1: 22_000, box2: 0, box3: 22_000, box4: 8_000, box5: 14_000, box6: 1_000, box7: 400, box8: 0, box9: 0 };
  check("preview has the nine boxes the postings imply", JSON.stringify(q1.boxes) === JSON.stringify(want), JSON.stringify(q1.boxes));
  check("preview counts five lines (no draft, no uncoded wages)", q1.lineCount === 5, String(q1.lineCount));
  check("reverse-charge VAT shows as worked out in box 1", q1.entries[1].some((e) => e.notional && e.amount === 2_000));
  check("nothing is late before anything is filed", q1.lateLineCount === 0);

  console.log("▶ filing");
  const from = toLedgerDate("2021-01-01");
  const to = toLedgerDate("2021-03-31");
  const file = (expected: VatBoxes, f = from, t = to) =>
    prisma.$transaction((tx) => fileVatReturn(tx, { from: f, to: t, expected, actor: ACTOR, actorName: "Check", reference: "CHK-1" }));

  await expectRefusal("not VAT registered → refused", "NOT_VAT_REGISTERED", () => file(want));
  await prisma.companySettings.update({ where: { id: "default" }, data: { vatRegistered: true } });
  await expectRefusal("figures that moved since the preview → refused", "STALE_FIGURES", () => file({ ...want, box1: 1 }));
  const today = calendarDateKey(new Date(), BUSINESS_TIME_ZONE);
  await expectRefusal("a period that has not ended → refused", "PERIOD_NOT_ENDED", () => file(want, from, toLedgerDate(today)));

  const filed = await file(want);
  check("filed with the figures seen", filed.id !== null && filed.boxes.box5 === 14_000);
  const claimed = await prisma.vatReturnLine.count({ where: { returnId: filed.id! } });
  check("it claims the five counted lines", claimed === 5, String(claimed));
  const audit = await prisma.auditLog.count({ where: { entityType: "VatReturn", entityId: filed.id!, action: "vat_return.file" } });
  check("filing is audited", audit === 1);
  const reread = await prisma.$transaction((tx) => loadVatReturn(tx, filed.id!));
  check("the filed return reads back the same boxes", JSON.stringify(reread?.boxes) === JSON.stringify(want));
  check("its drill-down is rebuilt from the claimed lines", reread?.entries[4].length === 2 && reread?.lineCount === 5);

  await expectRefusal("filing the same period again → refused", "ALREADY_FILED", () => file(want));

  console.log("▶ late postings and corrections");
  await post("2021-02-20", "VAT check late invoice", [ln(acc("1100"), 60, 0), ln(acc("4000"), 0, 50, "S20"), ln(acc("2200"), 0, 10, "S20")]);
  await prisma.$transaction((tx) => reverseJournal(tx, invoice.id, { date: toLedgerDate("2021-05-01"), memo: "VAT check void" }, ACTOR));
  const q2 = await prisma.$transaction((tx) => previewVatReturn(tx, toLedgerDate("2021-04-01"), toLedgerDate("2021-06-30")));
  check("a line posted late into a filed period goes on the next return", q2.lateLineCount === 2, String(q2.lateLineCount));
  check("the next return nets the late invoice and the void", q2.boxes.box1 === 1_000 - 20_000 && q2.boxes.box6 === 50 - 1_000, JSON.stringify(q2.boxes));
  check("box 5 goes negative for a refund", q2.boxes.box5 === -19_000);
  const stillFiled = await prisma.$transaction((tx) => loadVatReturn(tx, filed.id!));
  check("the filed return did not move", JSON.stringify(stillFiled?.boxes) === JSON.stringify(want));
  const q1Again = await prisma.$transaction((tx) => previewVatReturn(tx, from, to));
  check("re-previewing the filed period leaves its claimed lines out", q1Again.boxes.box1 === 1_000, String(q1Again.boxes.box1));

  console.log("▶ the database's own rules");
  const id = filed.id!;
  await expectSqlRefusal("a filed return cannot be updated", /cannot be changed/, `UPDATE "vat_returns" SET "box1" = 0 WHERE "id" = '${id}'`);
  await expectSqlRefusal("a filed return cannot be deleted", /cannot be changed/, `DELETE FROM "vat_returns" WHERE "id" = '${id}'`);
  await expectSqlRefusal("its claimed lines cannot be released", /cannot be changed/, `DELETE FROM "vat_return_lines" WHERE "returnId" = '${id}'`);
  await expectSqlRefusal(
    "an overlapping return is refused",
    /already been filed up to/,
    `INSERT INTO "vat_returns" ("id","periodStart","periodEnd","box1","box2","box3","box4","box5","box6","box7","box8","box9")
     VALUES (gen_random_uuid()::text, '2021-03-01', '2021-05-31', 0,0,0,0,0,0,0,0,0)`
  );
  await expectSqlRefusal(
    "boxes that do not add up are refused",
    /vat_returns_boxes_check/,
    `INSERT INTO "vat_returns" ("id","periodStart","periodEnd","box1","box2","box3","box4","box5","box6","box7","box8","box9")
     VALUES (gen_random_uuid()::text, '2022-01-01', '2022-03-31', 10,0,10,0,5,0,0,0,0)`
  );
  await expectSqlRefusal(
    "pence in box 6 are refused",
    /vat_returns_boxes_check/,
    `INSERT INTO "vat_returns" ("id","periodStart","periodEnd","box1","box2","box3","box4","box5","box6","box7","box8","box9")
     VALUES (gen_random_uuid()::text, '2022-01-01', '2022-03-31', 0,0,0,0,0,1.50,0,0,0)`
  );
  const uncoded = await prisma.journalLine.findFirstOrThrow({ where: { vatCode: null, entry: { status: "POSTED", memo: "VAT check wages, no code" } } });
  const draftLine = await prisma.journalLine.findFirstOrThrow({ where: { entry: { status: "DRAFT", memo: "VAT check draft" }, vatCode: "S20" } });
  const later = await prisma.journalLine.findFirstOrThrow({ where: { vatCode: "S20", entry: { memo: "VAT check void" } } });
  await expectSqlRefusal("a line with no VAT code cannot be claimed", /carry a VAT code/, `INSERT INTO "vat_return_lines" VALUES ('${uncoded.id}', '${id}')`);
  await expectSqlRefusal("a draft line cannot be claimed", /posted journal lines/, `INSERT INTO "vat_return_lines" VALUES ('${draftLine.id}', '${id}')`);
  await expectSqlRefusal("a line after the period cannot be claimed", /after the return's period/, `INSERT INTO "vat_return_lines" VALUES ('${later.id}', '${id}')`);
  const anyClaimed = await prisma.vatReturnLine.findFirstOrThrow({ where: { returnId: id } });
  await expectSqlRefusal("a line is counted once, ever", /vat_return_lines_pkey|duplicate key/, `INSERT INTO "vat_return_lines" VALUES ('${anyClaimed.journalLineId}', '${id}')`);

  await prisma.companySettings.update({ where: { id: "default" }, data: { vatRegistered: false } });
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    for (const f of failures) console.log(`  - ${f}`);
    process.exitCode = 1;
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
