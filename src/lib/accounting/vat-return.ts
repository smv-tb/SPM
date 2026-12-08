/**
 * The nine-box VAT return (roadmap 7.2), worked out from posted journal lines
 * — accrual basis: a line counts in the period its journal is dated in.
 *
 * Every document posting carries the line's VAT code on both the net line and
 * the VAT line (see `invoicePostingLines` / `billPostingLines`), so the return
 * needs nothing from the documents themselves:
 *
 * - A **net line** (any account but the VAT control account) is on the sales
 *   side when its account is INCOME and on the purchases side otherwise. Its
 *   code's treatment for that side says which of boxes 6 and 7 it counts in.
 *   Sales count credit − debit, purchases debit − credit, so a credit note or
 *   a reversal subtracts by itself.
 * - A **VAT line** (the control account, 2200) takes the side of the net lines
 *   in the same journal with the same code: output VAT (box 1) on sales, input
 *   VAT (box 4) on purchases. A manual journal with no such net line falls
 *   back to the direction: a credit is output, a debit input.
 * - **Reverse charge** puts no VAT on the document, so nothing reaches 2200:
 *   the return adds the VAT the net implies to boxes 1 and 4 at once
 *   (`notionalVatPence`, per journal line).
 * - A line with no code, or one the catalogue does not know, is not on the
 *   return (wages, transfers, payments to HMRC).
 *
 * Boxes 6–9 are whole pounds, pence dropped (HMRC: "leave out the pence");
 * boxes 1–5 are to the penny. Boxes 2, 8 and 9 (Northern Ireland trade with
 * the EU) stay 0 until the catalogue has codes for them.
 *
 * Pure and dependency-free: the query feeds it rows, the tests feed it cases.
 */
import { notionalVatPence, vatCode as findVatCode, type VatSide } from "./vat-codes";

export type VatBox = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

export const VAT_BOXES: readonly VatBox[] = [1, 2, 3, 4, 5, 6, 7, 8, 9];

/** HMRC's wording, shortened only where the original runs to a paragraph. */
export const VAT_BOX_LABEL: Record<VatBox, string> = {
  1: "VAT due on sales and other outputs",
  2: "VAT due on acquisitions from EU member states (Northern Ireland only)",
  3: "Total VAT due (box 1 + box 2)",
  4: "VAT reclaimed on purchases and other inputs",
  5: "Net VAT to pay to HMRC or reclaim (box 3 − box 4)",
  6: "Total value of sales and all other outputs, excluding VAT",
  7: "Total value of purchases and all other inputs, excluding VAT",
  8: "Total value of supplies of goods to EU member states (Northern Ireland only)",
  9: "Total value of acquisitions of goods from EU member states (Northern Ireland only)",
};

/** Boxes a line can count toward directly; 3 and 5 are sums, 2/8/9 have no codes yet. */
export type SourceBox = 1 | 4 | 6 | 7;

/** One posted journal line, as the return reads it. Amounts in pence. */
export interface VatLedgerLine {
  lineId: string;
  entryId: string;
  journalNumber: number | null;
  /** YYYY-MM-DD. */
  date: string;
  memo: string;
  reference: string | null;
  sourceType: string;
  sourceId: string | null;
  accountCode: string;
  accountName: string;
  accountType: string;
  vatCode: string | null;
  debit: number;
  credit: number;
}

/** One line's part in one box. */
export interface VatContribution {
  box: SourceBox;
  amount: number;
  /** True when the VAT is worked out from the net (reverse charge), not posted. */
  notional: boolean;
  line: VatLedgerLine;
}

export interface VatBoxes {
  /** Boxes 1–5 in pence; 6–9 in whole pounds. */
  box1: number;
  box2: number;
  box3: number;
  box4: number;
  box5: number;
  box6: number;
  box7: number;
  box8: number;
  box9: number;
}

export interface VatReturnFigures {
  boxes: VatBoxes;
  /** Boxes 6 and 7 before the pence are dropped, so the drill-down adds up. */
  netPence: { box6: number; box7: number };
  contributions: VatContribution[];
  /** Ids of every line that counted toward a box: what filing the return claims. */
  lineIds: string[];
}

/** Whole pounds, pence dropped toward zero (a net refund keeps its sign). */
export function wholePounds(pence: number): number {
  return Math.trunc(pence / 100);
}

function sideOfNetLine(line: VatLedgerLine): VatSide {
  return line.accountType === "INCOME" ? "sales" : "purchases";
}

/**
 * Each line's contributions to the boxes. `vatAccountCode` is the control
 * account (2200); passed in so the module needs no chart.
 */
export function vatContributions(lines: VatLedgerLine[], vatAccountCode: string): VatContribution[] {
  // Which side each journal's net lines put each code on, so its VAT line can follow.
  const sideByEntryCode = new Map<string, VatSide>();
  for (const line of lines) {
    if (line.accountCode === vatAccountCode || !line.vatCode) continue;
    sideByEntryCode.set(`${line.entryId}\u0000${line.vatCode}`, sideOfNetLine(line));
  }

  const out: VatContribution[] = [];
  for (const line of lines) {
    const code = line.vatCode ? findVatCode(line.vatCode) : undefined;
    if (!code) continue;

    if (line.accountCode === vatAccountCode) {
      const side =
        sideByEntryCode.get(`${line.entryId}\u0000${code.code}`) ?? (line.credit > 0 ? "sales" : "purchases");
      const amount = side === "sales" ? line.credit - line.debit : line.debit - line.credit;
      if (amount !== 0) out.push({ box: side === "sales" ? 1 : 4, amount, notional: false, line });
      continue;
    }

    const side = sideOfNetLine(line);
    // A manual journal may use a code on the side it is not meant for; read it
    // the way the code is defined rather than drop it from the return.
    const treatment = code[side] ?? code.sales ?? code.purchases;
    if (!treatment) continue;
    const amount = side === "sales" ? line.credit - line.debit : line.debit - line.credit;
    if (amount === 0) continue;
    for (const box of treatment.netBoxes) out.push({ box, amount, notional: false, line });
    if (code.reverseCharge && treatment.vatBoxes.length > 0) {
      const vat = notionalVatPence(amount, code.code);
      if (vat !== 0) for (const box of treatment.vatBoxes) out.push({ box, amount: vat, notional: true, line });
    }
  }
  return out;
}

/** The nine boxes from a set of contributions. */
export function vatBoxesFrom(contributions: VatContribution[]): Pick<VatReturnFigures, "boxes" | "netPence"> {
  const sum = (box: SourceBox) => contributions.filter((c) => c.box === box).reduce((t, c) => t + c.amount, 0);
  const box1 = sum(1);
  const box2 = 0;
  const box3 = box1 + box2;
  const box4 = sum(4);
  const net6 = sum(6);
  const net7 = sum(7);
  return {
    boxes: {
      box1,
      box2,
      box3,
      box4,
      box5: box3 - box4,
      box6: wholePounds(net6),
      box7: wholePounds(net7),
      box8: 0,
      box9: 0,
    },
    netPence: { box6: net6, box7: net7 },
  };
}

export function buildVatReturn(lines: VatLedgerLine[], vatAccountCode: string): VatReturnFigures {
  const contributions = vatContributions(lines, vatAccountCode);
  const lineIds = [...new Set(contributions.map((c) => c.line.lineId))];
  return { ...vatBoxesFrom(contributions), contributions, lineIds };
}

/** Box 5 in words: HMRC's form asks for the figure; people ask which way it goes. */
export function netVatDirection(box5: number): "pay" | "reclaim" | "nil" {
  return box5 > 0 ? "pay" : box5 < 0 ? "reclaim" : "nil";
}

/** One row of a box's drill-down: a journal's lines in that box added together. */
export interface VatBoxEntry {
  entryId: string;
  journalNumber: number | null;
  date: string;
  memo: string;
  reference: string | null;
  sourceType: string;
  sourceId: string | null;
  vatCodes: string[];
  amount: number;
  notional: boolean;
}

/** A box's contributions grouped per journal, oldest first: the drill-down. */
export function vatBoxEntries(contributions: VatContribution[], box: SourceBox): VatBoxEntry[] {
  const byEntry = new Map<string, VatBoxEntry>();
  for (const c of contributions) {
    if (c.box !== box) continue;
    const l = c.line;
    const row =
      byEntry.get(l.entryId) ??
      ({
        entryId: l.entryId,
        journalNumber: l.journalNumber,
        date: l.date,
        memo: l.memo,
        reference: l.reference,
        sourceType: l.sourceType,
        sourceId: l.sourceId,
        vatCodes: [],
        amount: 0,
        notional: false,
      } satisfies VatBoxEntry);
    row.amount += c.amount;
    row.notional ||= c.notional;
    if (l.vatCode && !row.vatCodes.includes(l.vatCode)) row.vatCodes.push(l.vatCode);
    byEntry.set(l.entryId, row);
  }
  return [...byEntry.values()].sort(
    (a, b) => a.date.localeCompare(b.date) || (a.journalNumber ?? 0) - (b.journalNumber ?? 0)
  );
}

function addDays(key: string, days: number): string {
  const d = new Date(`${key}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function addMonths(key: string, months: number): string {
  const [y, m, day] = key.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + months, day));
  return d.toISOString().slice(0, 10);
}

/**
 * The period the screen opens on. After a filing: the three months starting
 * the day after it (VAT periods are quarters). Before any: the last whole
 * calendar quarter before today — a guess the person corrects to their own
 * stagger, after which the filings carry it forward.
 */
export function defaultVatPeriod(today: string, filedTo: string | null): { from: string; to: string } {
  if (filedTo) {
    const from = addDays(filedTo, 1);
    return { from, to: addDays(addMonths(from, 3), -1) };
  }
  const [y, m] = today.split("-").map(Number);
  const quarterStart = `${y}-${String(Math.floor((m - 1) / 3) * 3 + 1).padStart(2, "0")}-01`;
  const from = addMonths(quarterStart, -3);
  return { from, to: addDays(quarterStart, -1) };
}
