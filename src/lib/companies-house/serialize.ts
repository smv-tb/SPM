import type { Prisma } from "@prisma/client";
import { ledgerDateKey } from "@/lib/accounting/dates";

/** JSON shapes for the share register: decimals as text, dates as YYYY-MM-DD, `seq` as text (it is a BigInt). */

export const serializeShareClass = (c: {
  id: string;
  name: string;
  currency: string;
  nominalValue: Prisma.Decimal;
  rights: string;
  archivedAt: Date | null;
}) => ({
  id: c.id,
  name: c.name,
  currency: c.currency,
  nominalValue: c.nominalValue.toFixed(),
  rights: c.rights,
  archived: c.archivedAt !== null,
});

export const serializeShareMember = (m: { id: string; kind: string; name: string; address: string; archivedAt: Date | null }) => ({
  id: m.id,
  kind: m.kind,
  name: m.name,
  address: m.address,
  archived: m.archivedAt !== null,
});

export const serializeShareEvent = (e: {
  id: string;
  seq: bigint;
  kind: string;
  date: Date;
  classId: string;
  memberId: string | null;
  fromMemberId: string | null;
  toMemberId: string | null;
  shares: number;
  sharesBefore: number | null;
  nominalBefore: Prisma.Decimal | null;
  nominalAfter: Prisma.Decimal | null;
  pricePerShare: Prisma.Decimal | null;
  unpaidPerShare: Prisma.Decimal | null;
  consideration: string | null;
  considerationNote: string | null;
  authority: string | null;
  journalId: string | null;
}) => ({
  id: e.id,
  seq: e.seq.toString(),
  kind: e.kind,
  date: ledgerDateKey(e.date),
  classId: e.classId,
  memberId: e.memberId,
  fromMemberId: e.fromMemberId,
  toMemberId: e.toMemberId,
  /** SUBDIVISION: the number in issue afterwards. */
  shares: e.shares,
  sharesBefore: e.sharesBefore,
  nominalBefore: e.nominalBefore?.toFixed() ?? null,
  nominalAfter: e.nominalAfter?.toFixed() ?? null,
  pricePerShare: e.pricePerShare?.toFixed() ?? null,
  unpaidPerShare: e.unpaidPerShare?.toFixed() ?? null,
  consideration: e.consideration,
  considerationNote: e.considerationNote,
  authority: e.authority,
  journalId: e.journalId,
});
