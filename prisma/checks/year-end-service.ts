/**
 * Integration check for the year-end checklist (src/lib/accounting/year-end*.ts,
 * year-ends.ts and the `_add_year_end` migration).
 *
 * Works out a real year's checklist, acknowledges a warning through the service
 * (audited, lapses when the warning changes), then tries to get round the
 * database rules with raw SQL: overlapping years, moved dates, closed years,
 * frozen acknowledgements and R&D tags, fixed-asset and grant-schedule shapes.
 * Puts back the settings and removes what it made.
 *
 * Expects the posting-service check to have run first (it reads its journals).
 * Never point this at production. See prisma/checks/README.md.
 *
 *   DATABASE_URL=postgresql://… npx tsx prisma/checks/year-end-service.ts
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { AccountingError } from "@/lib/accounting/errors";
import { COMPANY_SETTINGS_ID } from "@/lib/accounting/posting";
import type { AuditActor } from "@/lib/audit";
import { listFinancialYears, loadYearEnd, resolveYear } from "@/lib/accounting/year-end-query";
import { acknowledgeCheck } from "@/lib/accounting/year-ends";

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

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

async function expectDbRefusal(label: string, because: RegExp, sql: string, ...values: unknown[]) {
  try {
    await prisma.$executeRawUnsafe(sql, ...values);
    check(label, false, "the database allowed it");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    check(label, because.test(message), message.split("\n").find((l) => l.trim()) ?? message);
  }
}

async function expectDbAllowed(label: string, sql: string, ...values: unknown[]) {
  try {
    await prisma.$executeRawUnsafe(sql, ...values);
    check(label, true);
  } catch (error) {
    check(label, false, error instanceof Error ? error.message.split("\n")[0] : String(error));
  }
}

const YEAR_END = "2026-10-31";
const TODAY = "2026-11-15";
const tx = <T>(fn: (db: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => Promise<T>) =>
  prisma.$transaction(fn, { timeout: 30_000 });

async function main() {
  const settings = await prisma.companySettings.findUniqueOrThrow({ where: { id: COMPANY_SETTINGS_ID } });
  const admin = await prisma.user.findFirst({ where: { role: "ADMIN" }, select: { id: true, name: true } });
  const actor: AuditActor = admin ? { type: "USER", id: admin.id, label: admin.name } : { type: "SYSTEM", label: "year-end check" };

  await prisma.companySettings.update({ where: { id: COMPANY_SETTINGS_ID }, data: { yearStartMonth: 11, yearStartDay: 1 } });
  try {
    console.log("▶ years and the checklist");
    const years = await tx((db) => listFinancialYears(db, TODAY));
    check("the year to 31 Oct 2026 is listed", years.some((y) => y.end === YEAR_END && y.start === "2025-11-01"));
    check("years are newest first", years.every((y, i) => i === 0 || y.end < years[i - 1].end));
    await expectRefusal("a day that is not a year end is refused", "NOT_A_YEAR_END", () => tx((db) => resolveYear(db, "2026-10-30")));

    const view = await tx((db) => loadYearEnd(db, YEAR_END, TODAY));
    const entry = (key: string) => view.checklist.entries.find((e) => e.key === key)!;
    check("eighteen checks", view.checklist.entries.length === 18);
    check("the year has ended on the given day", entry("year_ended").status === "PASS");
    check("the trial balance balances", entry("trial_balance").status === "PASS");
    check(
      "the checklist cannot close while anything fails or warns",
      view.checklist.canClose === (view.checklist.failures === 0 && view.checklist.openWarnings === 0)
    );
    const current = await tx((db) => loadYearEnd(db, "2027-10-31", TODAY));
    check("the current year has not ended", current.checklist.entries.find((e) => e.key === "year_ended")!.status === "FAIL");

    console.log("▶ acknowledging");
    const warn = view.checklist.entries.find((e) => e.status === "WARN");
    const pass = view.checklist.entries.find((e) => e.status === "PASS")!;
    const fail = view.checklist.entries.find((e) => e.status === "FAIL");
    const ack = (checkKey: string, note = "Looked at with the accountant") =>
      tx((db) => acknowledgeCheck(db, { yearEnd: YEAR_END, checkKey, note, actor, actorName: admin?.name ?? null, today: TODAY }));

    await expectRefusal("an unknown check is refused", "UNKNOWN_CHECK", () => ack("made_up"));
    await expectRefusal("a passing check has nothing to acknowledge", "NOT_A_WARNING", () => ack(pass.key));
    if (fail) await expectRefusal("a failure cannot be acknowledged", "NOT_A_WARNING", () => ack(fail.key));
    await expectRefusal("an empty note is refused", "NOTE_REQUIRED", () => ack(warn?.key ?? "corporation_tax_accrued", "   "));

    if (!warn) {
      check("there is a warning to acknowledge in this data", false, "none found");
    } else {
      const saved = await ack(warn.key);
      check("a warning is acknowledged with what it said", saved.detail === warn.detail);
      const again = await ack(warn.key, "Second look");
      check("acknowledging again replaces the note", again.note === "Second look");
      const rows = await prisma.yearEndAcknowledgement.count({ where: { checkKey: warn.key, year: { end: new Date(`${YEAR_END}T00:00:00Z`) } } });
      check("one acknowledgement per check per year", rows === 1);
      const audits = await prisma.auditLog.count({ where: { action: "books.year_end_acknowledge" } });
      check("each acknowledgement is audited", audits >= 2);
      const after = await tx((db) => loadYearEnd(db, YEAR_END, TODAY));
      check("the checklist shows it acknowledged", after.checklist.entries.find((e) => e.key === warn.key)!.acknowledged);

      await prisma.yearEndAcknowledgement.updateMany({ where: { checkKey: warn.key }, data: { detail: "It used to say something else." } });
      const lapsed = await tx((db) => loadYearEnd(db, YEAR_END, TODAY));
      check("an acknowledgement lapses when the warning changes", !lapsed.checklist.entries.find((e) => e.key === warn.key)!.acknowledged);
    }

    console.log("▶ financial year rules (raw SQL)");
    const year = await prisma.financialYear.findUniqueOrThrow({ where: { end: new Date(`${YEAR_END}T00:00:00Z`) } });
    await expectDbRefusal(
      "an overlapping year is refused",
      /cannot overlap/,
      `INSERT INTO financial_years (id, start, "end", "updatedAt") VALUES ('yr-overlap', '2026-05-01', '2027-04-30', now())`
    );
    await expectDbRefusal(
      "a year longer than thirteen months is refused",
      /financial_years_dates_check/,
      `INSERT INTO financial_years (id, start, "end", "updatedAt") VALUES ('yr-long', '2030-01-01', '2031-06-30', now())`
    );
    await expectDbRefusal("a year's dates cannot change", /dates cannot change/, `UPDATE financial_years SET "end" = '2026-10-30' WHERE id = $1`, year.id);
    await expectDbRefusal(
      "closing without a checklist snapshot is refused",
      /financial_years_closed_check/,
      `UPDATE financial_years SET status = 'CLOSED', "closedAt" = now() WHERE id = $1`,
      year.id
    );
    await expectDbAllowed(
      "closing with a snapshot is allowed",
      `UPDATE financial_years SET status = 'CLOSED', "closedAt" = now(), checklist = '{}' WHERE id = $1`,
      year.id
    );
    await expectDbRefusal(
      "a closed year cannot be changed",
      /cannot be changed; reopen it first/,
      `UPDATE financial_years SET checklist = '{"x":1}' WHERE id = $1`,
      year.id
    );
    await expectDbRefusal("a closed year cannot be deleted", /cannot be deleted/, `DELETE FROM financial_years WHERE id = $1`, year.id);
    await expectDbRefusal(
      "a closed year's acknowledgements are frozen",
      /checklist cannot change/,
      `UPDATE year_end_acknowledgements SET note = 'changed' WHERE "yearId" = $1`,
      year.id
    );
    await expectDbRefusal(
      "nothing new is acknowledged in a closed year",
      /checklist cannot change/,
      `INSERT INTO year_end_acknowledgements (id, "yearId", "checkKey", note, detail, "updatedAt") VALUES ('ack-closed', $1, 'suspense_zero', 'n', 'd', now())`,
      year.id
    );
    if (warn) await expectRefusal("the service refuses a closed year too", "YEAR_CLOSED", () => ack(warn.key));

    console.log("▶ R&D tags (raw SQL)");
    const posted = await prisma.journalLine.findFirstOrThrow({
      where: { entry: { status: "POSTED", date: { gte: year.start, lte: year.end } } },
      select: { id: true },
    });
    const draft = await prisma.journalLine.findFirst({ where: { entry: { status: "DRAFT" } }, select: { id: true } });
    await expectDbRefusal(
      "a line in a closed year cannot be tagged",
      /year is closed/,
      `INSERT INTO rd_cost_tags ("journalLineId", category, percent, "updatedAt") VALUES ($1, 'STAFF', 50, now())`,
      posted.id
    );
    await expectDbAllowed("a closed year can be reopened", `UPDATE financial_years SET status = 'OPEN', "closedAt" = NULL WHERE id = $1`, year.id);
    await expectDbAllowed(
      "a posted line in an open year can be tagged",
      `INSERT INTO rd_cost_tags ("journalLineId", category, percent, "updatedAt") VALUES ($1, 'STAFF', 50, now())`,
      posted.id
    );
    await expectDbRefusal("a tag's percent stays 1-100", /rd_cost_tags_percent_check/, `UPDATE rd_cost_tags SET percent = 0 WHERE "journalLineId" = $1`, posted.id);
    if (draft) {
      await expectDbRefusal(
        "a draft line cannot be tagged",
        /Only a posted journal line/,
        `INSERT INTO rd_cost_tags ("journalLineId", category, percent, "updatedAt") VALUES ($1, 'STAFF', 50, now())`,
        draft.id
      );
    }
    await prisma.$executeRawUnsafe(`UPDATE financial_years SET status = 'CLOSED', "closedAt" = now(), checklist = '{}' WHERE id = $1`, year.id);
    await expectDbRefusal("a tag freezes when its year closes", /year is closed/, `UPDATE rd_cost_tags SET percent = 60 WHERE "journalLineId" = $1`, posted.id);
    await expectDbRefusal("a frozen tag cannot be deleted", /year is closed/, `DELETE FROM rd_cost_tags WHERE "journalLineId" = $1`, posted.id);
    await prisma.$executeRawUnsafe(`UPDATE financial_years SET status = 'OPEN', "closedAt" = NULL WHERE id = $1`, year.id);

    console.log("▶ fixed assets and grant schedules (raw SQL)");
    const asset = async (cols: string) =>
      `INSERT INTO fixed_assets (id, name, "assetAccountId", "depreciationAccountId", cost, "acquiredOn", method, "usefulLifeMonths", "ratePct", residual, "updatedAt")
       SELECT 'fa-check', 'Laptop', a.id, d.id, ${cols}, now() FROM ledger_accounts a, ledger_accounts d WHERE a.code = '1000' AND d.code = '1010'`;
    await expectDbRefusal("a residual at or above cost is refused", /fixed_assets_cost_check/, await asset(`1000, '2026-01-10', 'STRAIGHT_LINE', 36, NULL, 1000`));
    await expectDbRefusal("straight line needs a useful life", /fixed_assets_method_check/, await asset(`1000, '2026-01-10', 'STRAIGHT_LINE', NULL, NULL, 0`));
    await expectDbRefusal("reducing balance needs a rate, not a life", /fixed_assets_method_check/, await asset(`1000, '2026-01-10', 'REDUCING_BALANCE', 36, 25, 0`));
    await expectDbAllowed("a well-formed asset is accepted", await asset(`1000, '2026-01-10', 'STRAIGHT_LINE', 36, NULL, 0`));
    await expectDbRefusal(
      "a disposal before acquisition is refused",
      /fixed_assets_disposal_check/,
      `UPDATE fixed_assets SET "disposedOn" = '2025-12-31', "disposalProceeds" = 0 WHERE id = 'fa-check'`
    );
    await expectDbRefusal(
      "a disposal needs its proceeds",
      /fixed_assets_disposal_check/,
      `UPDATE fixed_assets SET "disposedOn" = '2026-06-30' WHERE id = 'fa-check'`
    );
    await expectDbAllowed("an asset with no depreciation posted can be deleted", `DELETE FROM fixed_assets WHERE id = 'fa-check'`);

    const funding = await prisma.fundingRecord.findFirst({ select: { id: true } });
    if (funding) {
      await expectDbRefusal(
        "a grant schedule cannot end before it starts",
        /grant_release_schedules_dates_check/,
        `INSERT INTO grant_release_schedules (id, "fundingRecordId", basis, "startsOn", "endsOn", "updatedAt") VALUES ('grs-check', $1, 'TIME', '2027-01-01', '2026-12-31', now())`,
        funding.id
      );
    } else {
      console.log("  skip  grant schedule shape (no funding record in this database)");
    }
  } finally {
    // Put everything back: tags, acknowledgements and the year rows, then the settings.
    await prisma.$executeRawUnsafe(`UPDATE financial_years SET status = 'OPEN', "closedAt" = NULL, "closingJournalId" = NULL WHERE status = 'CLOSED'`);
    await prisma.rdCostTag.deleteMany({});
    await prisma.fixedAsset.deleteMany({ where: { id: "fa-check" } });
    await prisma.yearEndAcknowledgement.deleteMany({});
    await prisma.financialYear.deleteMany({});
    await prisma.companySettings.update({
      where: { id: COMPANY_SETTINGS_ID },
      data: { yearStartMonth: settings.yearStartMonth, yearStartDay: settings.yearStartDay },
    });
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    for (const f of failures) console.log(`  ✘ ${f}`);
    process.exitCode = 1;
  }
}

main().finally(() => prisma.$disconnect());
