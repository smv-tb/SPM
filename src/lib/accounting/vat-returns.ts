import type { Prisma } from "@prisma/client";
import { fromPence, toPence } from "@/lib/money";
import { recordAudit, type AuditActor } from "@/lib/audit";
import { BUSINESS_TIME_ZONE } from "@/lib/constants";
import { SYSTEM_ACCOUNT_CODES } from "./chart";
import { calendarDateKey, ledgerDateKey, toLedgerDate } from "./dates";
import { AccountingError } from "./errors";
import { COMPANY_SETTINGS_ID } from "./posting";
import {
  buildVatReturn,
  vatBoxEntries,
  type SourceBox,
  type VatBoxEntry,
  type VatBoxes,
  type VatLedgerLine,
  type VatReturnFigures,
} from "./vat-return";

/**
 * VAT returns (roadmap 7.2): the only code that writes `VatReturn` and
 * `VatReturnLine`. The figures come from the pure `vat-return.ts`; this file
 * decides which ledger lines a return reads and records a filing.
 *
 * A return reads every posted line with a VAT code dated in its period that no
 * filed return has counted, **plus** any such line dated earlier but on or
 * after the first filed return's start: a line posted late into a period
 * already filed. HMRC lets errors under the threshold be corrected on the next
 * return, which is exactly where those lines land. Before anything is filed
 * there is nothing "late": the first return reads its own period only.
 */

type Db = Prisma.TransactionClient;

const SOURCE_BOXES: SourceBox[] = [1, 4, 6, 7];

export interface VatReturnView {
  /** Null for a preview, the return's id once filed. */
  id: string | null;
  periodStart: string;
  periodEnd: string;
  boxes: VatBoxes;
  netPence: { box6: number; box7: number };
  /** Per box, the journals that make it up. */
  entries: Record<SourceBox, VatBoxEntry[]>;
  /** Lines dated before the period: posted late into one already filed. */
  lateLineCount: number;
  lineCount: number;
  filedAt: string | null;
  filedByName: string | null;
  reference: string | null;
}

export interface VatReturnSummary {
  id: string;
  periodStart: string;
  periodEnd: string;
  box5: number;
  filedAt: string;
  filedByName: string | null;
  reference: string | null;
}

export interface VatReturnContext {
  vatRegistered: boolean;
  /** The last filed period's end, YYYY-MM-DD; the next return starts the day after. */
  filedTo: string | null;
  /** The earliest filed period's start: lines from here on can be "late". */
  firstFiledStart: string | null;
}

export async function loadVatReturnContext(db: Db): Promise<VatReturnContext> {
  const [settings, agg] = await Promise.all([
    db.companySettings.findUnique({ where: { id: COMPANY_SETTINGS_ID }, select: { vatRegistered: true } }),
    db.vatReturn.aggregate({ _max: { periodEnd: true }, _min: { periodStart: true } }),
  ]);
  return {
    vatRegistered: settings?.vatRegistered ?? false,
    filedTo: agg._max.periodEnd ? ledgerDateKey(agg._max.periodEnd) : null,
    firstFiledStart: agg._min.periodStart ? ledgerDateKey(agg._min.periodStart) : null,
  };
}

const lineSelect = {
  id: true,
  entryId: true,
  vatCode: true,
  debit: true,
  credit: true,
  account: { select: { code: true, name: true, type: true } },
  entry: { select: { number: true, date: true, memo: true, reference: true, sourceType: true, sourceId: true } },
} satisfies Prisma.JournalLineSelect;

type LineRow = Prisma.JournalLineGetPayload<{ select: typeof lineSelect }>;

function toLedgerLine(row: LineRow): VatLedgerLine {
  return {
    lineId: row.id,
    entryId: row.entryId,
    journalNumber: row.entry.number,
    date: ledgerDateKey(row.entry.date),
    memo: row.entry.memo,
    reference: row.entry.reference,
    sourceType: row.entry.sourceType,
    sourceId: row.entry.sourceId,
    accountCode: row.account.code,
    accountName: row.account.name,
    accountType: row.account.type,
    vatCode: row.vatCode,
    debit: toPence(row.debit),
    credit: toPence(row.credit),
  };
}

function assertPeriod(from: Date, to: Date): void {
  if (from > to) throw new AccountingError("INVALID_PERIOD", "The period starts after it ends", 400);
}

/** The unclaimed ledger lines a return for `from`–`to` reads. */
async function linesForPeriod(db: Db, from: Date, to: Date, ctx: VatReturnContext): Promise<VatLedgerLine[]> {
  const lateFrom = ctx.firstFiledStart ? toLedgerDate(ctx.firstFiledStart) : from;
  const start = lateFrom < from ? lateFrom : from;
  const rows = await db.journalLine.findMany({
    where: {
      vatCode: { not: null },
      vatReturn: null,
      entry: { status: "POSTED", date: { gte: start, lte: to } },
    },
    select: lineSelect,
    orderBy: [{ entry: { date: "asc" } }, { entry: { number: "asc" } }, { lineNumber: "asc" }],
  });
  return rows.map(toLedgerLine);
}

function view(
  figures: VatReturnFigures,
  periodStart: string,
  periodEnd: string,
  filed: { id: string; filedAt: Date; filedByName: string | null; reference: string | null } | null
): VatReturnView {
  const counted = new Set(figures.lineIds);
  const late = new Set(
    figures.contributions.filter((c) => c.line.date < periodStart).map((c) => c.line.lineId)
  );
  return {
    id: filed?.id ?? null,
    periodStart,
    periodEnd,
    boxes: figures.boxes,
    netPence: figures.netPence,
    entries: Object.fromEntries(SOURCE_BOXES.map((b) => [b, vatBoxEntries(figures.contributions, b)])) as Record<
      SourceBox,
      VatBoxEntry[]
    >,
    lateLineCount: late.size,
    lineCount: counted.size,
    filedAt: filed ? filed.filedAt.toISOString() : null,
    filedByName: filed?.filedByName ?? null,
    reference: filed?.reference ?? null,
  };
}

/** What the return for a period would say if it were filed now. */
export async function previewVatReturn(db: Db, from: Date, to: Date): Promise<VatReturnView & { context: VatReturnContext }> {
  assertPeriod(from, to);
  const context = await loadVatReturnContext(db);
  const lines = await linesForPeriod(db, from, to, context);
  const figures = buildVatReturn(lines, SYSTEM_ACCOUNT_CODES.VAT);
  return { ...view(figures, ledgerDateKey(from), ledgerDateKey(to), null), context };
}

export interface FileVatReturnInput {
  from: Date;
  to: Date;
  reference?: string | null;
  /** The boxes the person saw: filing refuses if the ledger has moved since. */
  expected: VatBoxes;
  actor: AuditActor;
  actorName: string | null;
  ipAddress?: string | null;
}

function boxesToColumns(b: VatBoxes) {
  return {
    box1: fromPence(b.box1),
    box2: fromPence(b.box2),
    box3: fromPence(b.box3),
    box4: fromPence(b.box4),
    box5: fromPence(b.box5),
    box6: String(b.box6),
    box7: String(b.box7),
    box8: String(b.box8),
    box9: String(b.box9),
  };
}

function sameBoxes(a: VatBoxes, b: VatBoxes): boolean {
  return (Object.keys(a) as (keyof VatBoxes)[]).every((k) => a[k] === b[k]);
}

/**
 * Records a return as filed. Run in a transaction: it locks the settings row
 * (so filings, and the registration they depend on, queue), refuses a period
 * that has not ended or overlaps one filed, recomputes the figures and
 * refuses if they differ from what the person saw, then stores the boxes and
 * claims every counted line. Audited as `vat_return.file`.
 */
export async function fileVatReturn(tx: Db, input: FileVatReturnInput) {
  const { from, to } = input;
  assertPeriod(from, to);

  const [settings] = await tx.$queryRaw<{ vatRegistered: boolean }[]>`
    SELECT "vatRegistered" FROM "company_settings" WHERE "id" = ${COMPANY_SETTINGS_ID} FOR UPDATE`;
  if (!settings?.vatRegistered) {
    throw new AccountingError("NOT_VAT_REGISTERED", "The company is not VAT registered: there is no return to file", 422);
  }

  const today = calendarDateKey(new Date(), BUSINESS_TIME_ZONE);
  if (ledgerDateKey(to) >= today) {
    throw new AccountingError("PERIOD_NOT_ENDED", "A return can be filed once its period has ended", 422);
  }

  const context = await loadVatReturnContext(tx);
  if (context.filedTo && ledgerDateKey(from) <= context.filedTo) {
    throw new AccountingError(
      "ALREADY_FILED",
      `A VAT return has already been filed up to ${context.filedTo}; the next one must start after it`,
      409
    );
  }

  const lines = await linesForPeriod(tx, from, to, context);
  const figures = buildVatReturn(lines, SYSTEM_ACCOUNT_CODES.VAT);
  if (!sameBoxes(figures.boxes, input.expected)) {
    throw new AccountingError(
      "STALE_FIGURES",
      "The books have changed since these figures were worked out. Check the return again before filing.",
      409
    );
  }

  const reference = input.reference?.trim() || null;
  const created = await tx.vatReturn.create({
    data: {
      periodStart: from,
      periodEnd: to,
      ...boxesToColumns(figures.boxes),
      reference,
      filedById: input.actor.type === "USER" ? input.actor.id : null,
      filedByName: input.actorName,
    },
  });
  if (figures.lineIds.length > 0) {
    await tx.vatReturnLine.createMany({
      data: figures.lineIds.map((journalLineId) => ({ journalLineId, returnId: created.id })),
    });
  }

  await recordAudit(tx, {
    actor: input.actor,
    action: "vat_return.file",
    entityType: "VatReturn",
    entityId: created.id,
    after: {
      periodStart: ledgerDateKey(from),
      periodEnd: ledgerDateKey(to),
      ...boxesToColumns(figures.boxes),
      reference,
      lineCount: figures.lineIds.length,
    },
    ipAddress: input.ipAddress ?? null,
  });

  return view(figures, ledgerDateKey(from), ledgerDateKey(to), created);
}

function boxesFromRow(row: { [K in keyof VatBoxes]: Prisma.Decimal }): VatBoxes {
  return {
    box1: toPence(row.box1),
    box2: toPence(row.box2),
    box3: toPence(row.box3),
    box4: toPence(row.box4),
    box5: toPence(row.box5),
    box6: Number(row.box6.toFixed(0)),
    box7: Number(row.box7.toFixed(0)),
    box8: Number(row.box8.toFixed(0)),
    box9: Number(row.box9.toFixed(0)),
  };
}

export async function listVatReturns(db: Db): Promise<VatReturnSummary[]> {
  const rows = await db.vatReturn.findMany({ orderBy: { periodEnd: "desc" } });
  return rows.map((r) => ({
    id: r.id,
    periodStart: ledgerDateKey(r.periodStart),
    periodEnd: ledgerDateKey(r.periodEnd),
    box5: toPence(r.box5),
    filedAt: r.filedAt.toISOString(),
    filedByName: r.filedByName,
    reference: r.reference,
  }));
}

/**
 * A filed return: the boxes exactly as stored, with the drill-down rebuilt
 * from the lines it claimed (which add up to the same figures).
 */
export async function loadVatReturn(db: Db, id: string): Promise<VatReturnView | null> {
  const row = await db.vatReturn.findUnique({ where: { id } });
  if (!row) return null;
  const claimed = await db.journalLine.findMany({
    where: { vatReturn: { returnId: id } },
    select: lineSelect,
    orderBy: [{ entry: { date: "asc" } }, { entry: { number: "asc" } }, { lineNumber: "asc" }],
  });
  const figures = buildVatReturn(claimed.map(toLedgerLine), SYSTEM_ACCOUNT_CODES.VAT);
  const result = view(figures, ledgerDateKey(row.periodStart), ledgerDateKey(row.periodEnd), row);
  // What was filed is the record, whatever a re-reading says.
  return { ...result, boxes: boxesFromRow(row) };
}
