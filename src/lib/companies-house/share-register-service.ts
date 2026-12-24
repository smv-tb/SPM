import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { recordAudit, type AuditActor } from "@/lib/audit";
import { SYSTEM_ACCOUNT_CODES } from "@/lib/accounting/chart";
import { ledgerDateKey } from "@/lib/accounting/dates";
import { AccountingError } from "@/lib/accounting/errors";
import { accountIdForCode, userId } from "@/lib/accounting/invoices";
import { isBankAccountCode } from "@/lib/accounting/payment";
import { postNewJournal } from "@/lib/accounting/posting";
import {
  ShareRegisterError,
  allotmentPostingPence,
  formatMicro,
  nominalOn,
  parseMicro,
  replay,
  subdivisionsOf,
  validateNewSubdivision,
  type RegisterEvent,
  type ShareClassInfo,
  type Subdivision,
} from "./share-register";

/**
 * The only code that writes `ShareClass`, `ShareMember` and `ShareEvent`. Every
 * function takes the caller's transaction, so the change, its audit row and (for a
 * cash allotment) its journal commit together.
 *
 * Holdings are never stored: they are replayed from the events. The pure rules in
 * `share-register.ts` give the caller a message first; the triggers in the
 * `_add_share_register` and `_add_share_subdivision` migrations are the backstop for
 * anything that bypasses this.
 * Events are insert-only, so a mistake is put right by a new event.
 */

type Tx = Prisma.TransactionClient;

/** Pure-rule failures become the books' own error type, so routes handle one kind. */
async function guarded<T>(work: () => Promise<T> | T): Promise<T> {
  try {
    return await work();
  } catch (e) {
    if (e instanceof ShareRegisterError) throw new AccountingError(e.code, e.message, 422);
    throw e;
  }
}

const text = (value: string, what: string, max: number): string => {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) {
    throw new AccountingError("INVALID_TEXT", `${what} must be 1 to ${max} characters`, 422);
  }
  return trimmed;
};

// ── Classes ───────────────────────────────────────────────────────────────

export interface ShareClassInput {
  name: string;
  /** Nominal value per share as a decimal string, up to 6 places ("0.0001"). */
  nominalValue: string;
  rights: string;
  currency?: string;
}

const auditableClass = (c: { name: string; currency: string; nominalValue: Prisma.Decimal; rights: string; archivedAt: Date | null }) => ({
  name: c.name,
  currency: c.currency,
  nominalValue: c.nominalValue.toFixed(),
  rights: c.rights,
  archived: c.archivedAt !== null,
});

export async function createShareClass(tx: Tx, input: ShareClassInput, actor: AuditActor) {
  const nominal = await guarded(() => parseMicro(input.nominalValue));
  if (nominal <= 0n) throw new AccountingError("BAD_AMOUNT", "Nominal value must be above zero", 422);
  const currency = (input.currency ?? "GBP").trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new AccountingError("INVALID_CURRENCY", "Currency must be a 3-letter code", 422);
  const name = text(input.name, "Class name", 100);

  const clash = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "share_classes" WHERE lower(btrim("name")) = lower(${name}) LIMIT 1`;
  if (clash.length > 0) throw new AccountingError("DUPLICATE_CLASS", `There is already a class called ${name}`, 409);

  const created = await tx.shareClass.create({
    data: { name, currency, nominalValue: formatMicro(nominal), rights: text(input.rights, "Rights", 5000) },
  });
  await recordAudit(tx, {
    actor,
    action: "share_class.create",
    entityType: "ShareClass",
    entityId: created.id,
    after: auditableClass(created),
  });
  return created;
}

export interface ShareClassPatch {
  name?: string;
  rights?: string;
  /** Allowed only while the class has no events; after that only `subdivideShares` moves it. */
  nominalValue?: string;
  archived?: boolean;
}

export async function updateShareClass(tx: Tx, id: string, patch: ShareClassPatch, actor: AuditActor) {
  const before = await tx.shareClass.findUnique({ where: { id } });
  if (!before) throw new AccountingError("NOT_FOUND", "Share class not found", 404);

  const data: Prisma.ShareClassUpdateInput = {};
  if (patch.name !== undefined) data.name = text(patch.name, "Class name", 100);
  if (patch.rights !== undefined) data.rights = text(patch.rights, "Rights", 5000);
  if (patch.nominalValue !== undefined) {
    const nominal = await guarded(() => parseMicro(patch.nominalValue!));
    if (nominal <= 0n) throw new AccountingError("BAD_AMOUNT", "Nominal value must be above zero", 422);
    if (formatMicro(nominal) !== formatMicro(parseMicro(before.nominalValue.toFixed()))) {
      const used = await tx.shareEvent.count({ where: { classId: id } });
      if (used > 0) {
        throw new AccountingError("NOMINAL_FIXED", "A class with shares allotted cannot change its nominal value", 409);
      }
      data.nominalValue = formatMicro(nominal);
    }
  }
  if (patch.archived !== undefined) data.archivedAt = patch.archived ? (before.archivedAt ?? new Date()) : null;

  const after = await tx.shareClass.update({ where: { id }, data });
  await recordAudit(tx, {
    actor,
    action: patch.archived === true ? "share_class.archive" : patch.archived === false ? "share_class.restore" : "share_class.update",
    entityType: "ShareClass",
    entityId: id,
    before: auditableClass(before),
    after: auditableClass(after),
  });
  return after;
}

// ── Members ───────────────────────────────────────────────────────────────

export interface ShareMemberInput {
  kind: "INDIVIDUAL" | "CORPORATE";
  name: string;
  /** Service address as it will appear on the public register. */
  address: string;
}

const auditableMember = (m: { kind: string; name: string; address: string; archivedAt: Date | null }) => ({
  kind: m.kind,
  name: m.name,
  address: m.address,
  archived: m.archivedAt !== null,
});

export async function createShareMember(tx: Tx, input: ShareMemberInput, actor: AuditActor) {
  const created = await tx.shareMember.create({
    data: { kind: input.kind, name: text(input.name, "Name", 200), address: text(input.address, "Address", 500) },
  });
  await recordAudit(tx, {
    actor,
    action: "share_member.create",
    entityType: "ShareMember",
    entityId: created.id,
    after: auditableMember(created),
  });
  return created;
}

export async function updateShareMember(
  tx: Tx,
  id: string,
  patch: Partial<Omit<ShareMemberInput, "kind">> & { archived?: boolean },
  actor: AuditActor,
) {
  const before = await tx.shareMember.findUnique({ where: { id } });
  if (!before) throw new AccountingError("NOT_FOUND", "Member not found", 404);
  const data: Prisma.ShareMemberUpdateInput = {};
  if (patch.name !== undefined) data.name = text(patch.name, "Name", 200);
  if (patch.address !== undefined) data.address = text(patch.address, "Address", 500);
  if (patch.archived !== undefined) data.archivedAt = patch.archived ? (before.archivedAt ?? new Date()) : null;

  const after = await tx.shareMember.update({ where: { id }, data });
  await recordAudit(tx, {
    actor,
    action: patch.archived === true ? "share_member.archive" : patch.archived === false ? "share_member.restore" : "share_member.update",
    entityType: "ShareMember",
    entityId: id,
    before: auditableMember(before),
    after: auditableMember(after),
  });
  return after;
}

// ── Events ────────────────────────────────────────────────────────────────

/** Locks the class row so two people recording against one class queue, then loads its history. */
async function lockClassAndLoadEvents(tx: Tx, classId: string) {
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "share_classes" WHERE "id" = ${classId} FOR UPDATE`;
  if (locked.length === 0) throw new AccountingError("UNKNOWN_CLASS", "That share class does not exist", 422);
  const cls = await tx.shareClass.findUniqueOrThrow({ where: { id: classId } });
  if (cls.archivedAt) throw new AccountingError("ARCHIVED_CLASS", `${cls.name} is archived`, 422);

  const rows = await tx.shareEvent.findMany({ where: { classId }, orderBy: [{ date: "asc" }, { seq: "asc" }] });
  const existing = rows.map(toRegisterEvent);
  const info = new Map<string, ShareClassInfo>([[cls.id, { id: cls.id, nominalMicro: parseMicro(cls.nominalValue.toFixed()) }]]);
  return { cls, existing, info };
}

export function toRegisterEvent(row: {
  kind: "ALLOTMENT" | "TRANSFER" | "CANCELLATION" | "SUBDIVISION";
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
  journalId: string | null;
}): RegisterEvent {
  const date = ledgerDateKey(row.date);
  const micro = (d: Prisma.Decimal | null) => (d ? parseMicro(d.toFixed()) : 0n);
  if (row.kind === "ALLOTMENT") {
    return { kind: "ALLOTMENT", date, classId: row.classId, memberId: row.memberId!, shares: row.shares, priceMicro: micro(row.pricePerShare), unpaidMicro: micro(row.unpaidPerShare), posted: row.journalId !== null };
  }
  if (row.kind === "SUBDIVISION") {
    return {
      kind: "SUBDIVISION", date, classId: row.classId, sharesBefore: row.sharesBefore!, sharesAfter: row.shares,
      nominalBeforeMicro: micro(row.nominalBefore), nominalAfterMicro: micro(row.nominalAfter),
    };
  }
  if (row.kind === "TRANSFER") {
    return { kind: "TRANSFER", date, classId: row.classId, fromMemberId: row.fromMemberId!, toMemberId: row.toMemberId!, shares: row.shares };
  }
  return { kind: "CANCELLATION", date, classId: row.classId, memberId: row.memberId!, shares: row.shares, unpaidMicro: micro(row.unpaidPerShare) };
}

async function assertLiveMembers(tx: Tx, ids: string[]) {
  const members = await tx.shareMember.findMany({ where: { id: { in: ids } } });
  for (const id of ids) {
    const m = members.find((x) => x.id === id);
    if (!m) throw new AccountingError("UNKNOWN_MEMBER", "That member does not exist", 422);
    if (m.archivedAt) throw new AccountingError("ARCHIVED_MEMBER", `${m.name} is archived`, 422);
  }
}

/** Checks the new event against the class's whole history (including a backdated one). */
async function checkAgainstHistory(event: RegisterEvent, existing: RegisterEvent[], info: Map<string, ShareClassInfo>) {
  await guarded(() => replay([...existing, event], info, "9999-12-31"));
}

interface EventCommon {
  date: Date;
  classId: string;
  shares: number;
}

export interface AllotmentInput extends EventCommon {
  memberId: string;
  /** Issue price per share (nominal + premium), decimal string. */
  pricePerShare: string;
  /** Unpaid per share, decimal string; "0" for fully paid. */
  unpaidPerShare: string;
  consideration: "CASH" | "NON_CASH";
  /** Required for NON_CASH: what was given instead of cash. */
  considerationNote?: string | null;
  /** Resolution or articles reference authorising the allotment. */
  authority?: string | null;
  /**
   * Post the cash allotment to the ledger (the default for CASH). Turn it off for
   * opening data whose capital is already in the books, or when it was posted by hand.
   * A NON_CASH allotment never posts: its journal depends on what was given.
   */
  postToLedger?: boolean;
  /** The 12xx bank account that received the money. Needed when anything was paid. */
  bankAccountId?: string | null;
}

const auditableEvent = (e: {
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
  kind: e.kind,
  date: ledgerDateKey(e.date),
  classId: e.classId,
  memberId: e.memberId,
  fromMemberId: e.fromMemberId,
  toMemberId: e.toMemberId,
  shares: e.shares,
  pricePerShare: e.pricePerShare?.toFixed() ?? null,
  unpaidPerShare: e.unpaidPerShare?.toFixed() ?? null,
  consideration: e.consideration,
  considerationNote: e.considerationNote,
  authority: e.authority,
  journalId: e.journalId,
  ...(e.kind === "SUBDIVISION"
    ? { sharesBefore: e.sharesBefore, nominalBefore: e.nominalBefore?.toFixed() ?? null, nominalAfter: e.nominalAfter?.toFixed() ?? null }
    : {}),
});

export async function allotShares(tx: Tx, input: AllotmentInput, actor: AuditActor) {
  const { cls, existing, info } = await lockClassAndLoadEvents(tx, input.classId);
  await assertLiveMembers(tx, [input.memberId]);

  const priceMicro = await guarded(() => parseMicro(input.pricePerShare));
  const unpaidMicro = await guarded(() => parseMicro(input.unpaidPerShare));
  const note = input.considerationNote?.trim() || null;
  if (input.consideration === "NON_CASH" && !note) {
    throw new AccountingError("NOTE_REQUIRED", "Say what was given instead of cash", 422);
  }

  const event: RegisterEvent = {
    kind: "ALLOTMENT",
    date: ledgerDateKey(input.date),
    classId: cls.id,
    memberId: input.memberId,
    shares: input.shares,
    priceMicro,
    unpaidMicro,
  };
  await checkAgainstHistory(event, existing, info);

  const id = randomUUID();
  const wantsPosting = input.consideration === "CASH" && input.postToLedger !== false;
  let journalId: string | null = null;

  if (wantsPosting) {
    // The nominal value on the day, which for a backdated allotment may not be today's.
    const nominalMicro = nominalOn(subdivisionsOf(existing, cls.id), info.get(cls.id)!.nominalMicro, event.date);
    const pence = await guarded(() => allotmentPostingPence(event, nominalMicro));
    const lines: { accountId: string; debit: number; credit: number; description: string }[] = [];
    const description = `${input.shares} ${cls.name} shares`;

    if (pence.paid > 0n) {
      if (!input.bankAccountId) throw new AccountingError("BANK_REQUIRED", "Choose the bank account that received the money", 422);
      const bank = await tx.ledgerAccount.findUnique({ where: { id: input.bankAccountId } });
      if (!bank || bank.isArchived || bank.type !== "ASSET" || !isBankAccountCode(bank.code)) {
        throw new AccountingError("NOT_BANK_ACCOUNT", "That is not a live bank account", 422);
      }
      lines.push({ accountId: bank.id, debit: Number(pence.paid), credit: 0, description });
    }
    if (pence.unpaid > 0n) {
      lines.push({ accountId: await accountIdForCode(tx, "1300"), debit: Number(pence.unpaid), credit: 0, description: `${description}: called up, not paid` });
    }
    lines.push({ accountId: await accountIdForCode(tx, SYSTEM_ACCOUNT_CODES.SHARE_CAPITAL), debit: 0, credit: Number(pence.capital), description });
    if (pence.premium > 0n) {
      lines.push({ accountId: await accountIdForCode(tx, SYSTEM_ACCOUNT_CODES.SHARE_PREMIUM), debit: 0, credit: Number(pence.premium), description });
    }

    const journal = await postNewJournal(
      tx,
      {
        date: input.date,
        memo: `Allotment of ${description}`,
        reference: null,
        sourceType: "SYSTEM",
        sourceId: `share-allotment:${id}`,
        lines,
      },
      actor,
    );
    journalId = journal.id;
  }

  const created = await tx.shareEvent.create({
    data: {
      id,
      kind: "ALLOTMENT",
      date: input.date,
      classId: cls.id,
      memberId: input.memberId,
      shares: input.shares,
      pricePerShare: formatMicro(priceMicro),
      unpaidPerShare: formatMicro(unpaidMicro),
      consideration: input.consideration,
      considerationNote: note,
      authority: input.authority?.trim() || null,
      journalId,
      createdById: userId(actor),
    },
  });
  await recordAudit(tx, {
    actor,
    action: "share_event.allot",
    entityType: "ShareEvent",
    entityId: created.id,
    after: auditableEvent(created),
  });
  return created;
}

export interface TransferInput extends EventCommon {
  fromMemberId: string;
  toMemberId: string;
}

export async function transferShares(tx: Tx, input: TransferInput, actor: AuditActor) {
  const { cls, existing, info } = await lockClassAndLoadEvents(tx, input.classId);
  await assertLiveMembers(tx, [input.fromMemberId, input.toMemberId]);

  await checkAgainstHistory(
    {
      kind: "TRANSFER",
      date: ledgerDateKey(input.date),
      classId: cls.id,
      fromMemberId: input.fromMemberId,
      toMemberId: input.toMemberId,
      shares: input.shares,
    },
    existing,
    info,
  );

  const created = await tx.shareEvent.create({
    data: {
      kind: "TRANSFER",
      date: input.date,
      classId: cls.id,
      fromMemberId: input.fromMemberId,
      toMemberId: input.toMemberId,
      shares: input.shares,
      createdById: userId(actor),
    },
  });
  await recordAudit(tx, { actor, action: "share_event.transfer", entityType: "ShareEvent", entityId: created.id, after: auditableEvent(created) });
  return created;
}

export interface CancellationInput extends EventCommon {
  memberId: string;
  /** Unpaid per share on the cancelled shares ("0" when fully paid). */
  unpaidPerShare: string;
  /** Resolution or articles reference authorising the buy-back or redemption. */
  authority?: string | null;
}

/**
 * Cancels shares (a buy-back, redemption or surrender). This changes the register and
 * the statement of capital only: paying the member is an ordinary journal, because
 * the accounting depends on the route taken (distributable profits, capital redemption
 * reserve), which is for the accountant.
 */
export async function cancelShares(tx: Tx, input: CancellationInput, actor: AuditActor) {
  const { cls, existing, info } = await lockClassAndLoadEvents(tx, input.classId);
  await assertLiveMembers(tx, [input.memberId]);
  const unpaidMicro = await guarded(() => parseMicro(input.unpaidPerShare));

  await checkAgainstHistory(
    { kind: "CANCELLATION", date: ledgerDateKey(input.date), classId: cls.id, memberId: input.memberId, shares: input.shares, unpaidMicro },
    existing,
    info,
  );

  const created = await tx.shareEvent.create({
    data: {
      kind: "CANCELLATION",
      date: input.date,
      classId: cls.id,
      memberId: input.memberId,
      shares: input.shares,
      unpaidPerShare: formatMicro(unpaidMicro),
      authority: input.authority?.trim() || null,
      createdById: userId(actor),
    },
  });
  await recordAudit(tx, { actor, action: "share_event.cancel", entityType: "ShareEvent", entityId: created.id, after: auditableEvent(created) });
  return created;
}

export interface SubdivisionInput {
  /** The day the resolution took effect. */
  date: Date;
  classId: string;
  /** Every share of the class in issue before it. */
  sharesBefore: number;
  /** Nominal value per share before, decimal string. */
  nominalBefore: string;
  /** A whole multiple of `sharesBefore`. */
  sharesAfter: number;
  nominalAfter: string;
  /** The resolution, and the filing that reported it. */
  authority: string;
}

/**
 * Subdivides a class: every holding is multiplied by the same whole number and the
 * nominal value per share divides by it. It stays the same class, with the same rights,
 * and share capital does not change, so nothing posts to the ledger. The class row
 * moves to the new nominal value here, in the same transaction.
 */
export async function subdivideShares(tx: Tx, input: SubdivisionInput, actor: AuditActor) {
  const { cls, existing, info } = await lockClassAndLoadEvents(tx, input.classId);
  const authority = text(input.authority, "Authority", 500);
  const event: Subdivision = {
    kind: "SUBDIVISION",
    date: ledgerDateKey(input.date),
    classId: cls.id,
    sharesBefore: input.sharesBefore,
    sharesAfter: input.sharesAfter,
    nominalBeforeMicro: await guarded(() => parseMicro(input.nominalBefore)),
    nominalAfterMicro: await guarded(() => parseMicro(input.nominalAfter)),
  };
  await guarded(() => validateNewSubdivision(event, existing, info.get(cls.id)!));
  await checkAgainstHistory(event, existing, info);

  const nominalAfter = formatMicro(event.nominalAfterMicro);
  // The event goes first: the database lets the class's nominal value move only to match one.
  const created = await tx.shareEvent.create({
    data: {
      kind: "SUBDIVISION",
      date: input.date,
      classId: cls.id,
      shares: event.sharesAfter,
      sharesBefore: event.sharesBefore,
      nominalBefore: formatMicro(event.nominalBeforeMicro),
      nominalAfter,
      authority,
      createdById: userId(actor),
    },
  });
  await recordAudit(tx, { actor, action: "share_event.subdivide", entityType: "ShareEvent", entityId: created.id, after: auditableEvent(created) });

  if (event.nominalAfterMicro !== info.get(cls.id)!.nominalMicro) {
    const after = await tx.shareClass.update({ where: { id: cls.id }, data: { nominalValue: nominalAfter } });
    await recordAudit(tx, {
      actor,
      action: "share_class.subdivide",
      entityType: "ShareClass",
      entityId: cls.id,
      before: auditableClass(cls),
      after: auditableClass(after),
    });
  }
  return created;
}
