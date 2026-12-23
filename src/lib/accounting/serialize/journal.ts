import { toPence, type Pence } from "@/lib/money";
import { fromRate } from "@/lib/currency";
import { ledgerDateKey } from "../dates";
import { readForeign, type ForeignColumns } from "../foreign";
import type { Money } from "./shared";

export interface SerializedLine {
  id: string;
  lineNumber: number;
  accountId: string;
  accountCode?: string;
  accountName?: string;
  description: string | null;
  debit: Pence;
  credit: Pence;
  /** Null on a sterling line; then so are the two below. */
  currency: string | null;
  /** Integer minor units of `currency`, signed like debit − credit. */
  currencyAmount: number | null;
  /** Foreign units per £1, as text so nothing is rounded. */
  exchangeRate: string | null;
  projectId: string | null;
  phaseId: string | null;
  milestoneId: string | null;
  connectedCompanyId: string | null;
  connectedCompanyName?: string;
}

interface LineRow extends ForeignColumns {
  id: string;
  lineNumber: number;
  accountId: string;
  description: string | null;
  debit: Money;
  credit: Money;
  projectId: string | null;
  phaseId: string | null;
  milestoneId: string | null;
  account?: { code: string; name: string } | null;
  connectedCompanyId?: string | null;
  connectedCompany?: { name: string } | null;
}

export function serializeLine(line: LineRow): SerializedLine {
  const foreign = readForeign(line);
  return {
    id: line.id,
    lineNumber: line.lineNumber,
    accountId: line.accountId,
    accountCode: line.account?.code,
    accountName: line.account?.name,
    description: line.description,
    debit: toPence(line.debit),
    credit: toPence(line.credit),
    currency: foreign?.currency ?? null,
    currencyAmount: foreign?.amount ?? null,
    exchangeRate: foreign ? fromRate(foreign.rate) : null,
    projectId: line.projectId,
    phaseId: line.phaseId,
    milestoneId: line.milestoneId,
    connectedCompanyId: line.connectedCompanyId ?? null,
    connectedCompanyName: line.connectedCompany?.name,
  };
}

interface EntryRow {
  id: string;
  number: number | null;
  date: Date;
  reference: string | null;
  memo: string;
  status: string;
  sourceType: string;
  sourceId: string | null;
  reversesId: string | null;
  postedAt: Date | null;
  createdAt: Date;
  lines?: LineRow[];
  reversedBy?: { id: string; number: number | null } | null;
  postedBy?: { id: string; name: string } | null;
  createdBy?: { id: string; name: string } | null;
}

export function serializeEntry(entry: EntryRow) {
  const lines = entry.lines?.map(serializeLine);
  return {
    id: entry.id,
    number: entry.number,
    date: ledgerDateKey(entry.date),
    reference: entry.reference,
    memo: entry.memo,
    status: entry.status,
    sourceType: entry.sourceType,
    sourceId: entry.sourceId,
    reversesId: entry.reversesId,
    reversedBy: entry.reversedBy ?? null,
    postedAt: entry.postedAt?.toISOString() ?? null,
    createdAt: entry.createdAt.toISOString(),
    postedBy: entry.postedBy ?? null,
    createdBy: entry.createdBy ?? null,
    lines,
    totalDebit: lines?.reduce((s, l) => s + l.debit, 0),
    totalCredit: lines?.reduce((s, l) => s + l.credit, 0),
  };
}
