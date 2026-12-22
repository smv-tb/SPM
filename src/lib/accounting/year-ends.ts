import { Prisma } from "@prisma/client";
import { BUSINESS_TIME_ZONE } from "@/lib/constants";
import { recordAudit, type AuditActor } from "@/lib/audit";
import { calendarDateKey, toLedgerDate } from "./dates";
import { AccountingError } from "./errors";
import { CHECK_KEYS, yearEndChecks, type CheckKey } from "./year-end";
import { loadYearEndFacts, resolveYear } from "./year-end-query";

/**
 * The one writer of `FinancialYear` and `YearEndAcknowledgement` (Phase 9).
 * Everything takes the caller's transaction, so the change and its audit row
 * commit together. Closing and reopening (9.3, 9.5) will live here too.
 */

type Db = Prisma.TransactionClient;

/** The stored row for a year, created the first time anything is recorded against it. */
async function storedYear(tx: Db, year: { start: string; end: string }) {
  return tx.financialYear.upsert({
    where: { end: toLedgerDate(year.end) },
    create: { start: toLedgerDate(year.start), end: toLedgerDate(year.end) },
    update: {},
    select: { id: true, status: true },
  });
}

export interface AcknowledgeInput {
  yearEnd: string;
  checkKey: string;
  note: string;
  actor: AuditActor;
  actorName: string | null;
  ipAddress?: string | null;
  today?: string;
}

/**
 * Accepts a checklist warning with a note. The check is worked out again
 * here rather than trusted from the screen: only a current WARN can be
 * acknowledged, and what it says now is what is stored, so the
 * acknowledgement lapses if the warning changes. Audited as
 * `books.year_end_acknowledge`.
 */
export async function acknowledgeCheck(tx: Db, input: AcknowledgeInput) {
  if (!(CHECK_KEYS as readonly string[]).includes(input.checkKey)) {
    throw new AccountingError("UNKNOWN_CHECK", "There is no such checklist item", 400);
  }
  const note = input.note.trim();
  if (!note) throw new AccountingError("NOTE_REQUIRED", "Say why the warning is acceptable", 400);
  if (note.length > 2000) throw new AccountingError("NOTE_TOO_LONG", "Keep the note under 2,000 characters", 400);

  const year = await resolveYear(tx, input.yearEnd);
  const today = input.today ?? calendarDateKey(new Date(), BUSINESS_TIME_ZONE);
  const check = yearEndChecks(await loadYearEndFacts(tx, year, today)).find((c) => c.key === (input.checkKey as CheckKey))!;
  if (check.status !== "WARN") {
    throw new AccountingError(
      "NOT_A_WARNING",
      check.status === "FAIL" ? "A failed check has to be put right, not acknowledged" : "This check has nothing to acknowledge",
      422
    );
  }

  const stored = await storedYear(tx, year);
  if (stored.status === "CLOSED") throw new AccountingError("YEAR_CLOSED", "The year is closed", 409);

  const before = await tx.yearEndAcknowledgement.findUnique({
    where: { yearId_checkKey: { yearId: stored.id, checkKey: check.key } },
    select: { note: true, detail: true },
  });
  const byId = input.actor.type === "USER" ? input.actor.id : null;
  const saved = await tx.yearEndAcknowledgement.upsert({
    where: { yearId_checkKey: { yearId: stored.id, checkKey: check.key } },
    create: {
      yearId: stored.id,
      checkKey: check.key,
      note,
      detail: check.detail,
      acknowledgedById: byId,
      acknowledgedByName: input.actorName,
    },
    update: { note, detail: check.detail, acknowledgedById: byId, acknowledgedByName: input.actorName },
  });

  await recordAudit(tx, {
    actor: input.actor,
    action: "books.year_end_acknowledge",
    entityType: "FinancialYear",
    entityId: stored.id,
    before: before ? { checkKey: check.key, ...before } : null,
    after: { yearEnd: year.end, checkKey: check.key, note, detail: check.detail },
    ipAddress: input.ipAddress ?? null,
  });

  return { checkKey: saved.checkKey, note: saved.note, detail: saved.detail };
}
