/**
 * Share register rules: pure and dependency-free (no Prisma), like `sales.ts`.
 *
 * The register of members and the statement of capital are DERIVED from events
 * (allotments, transfers, cancellations); nothing here is stored state. Money per
 * share is held as integer micro-pounds (1 = £0.000001) so nominal values such as
 * £0.0001 are exact. Aggregates are rounded to pence only when asked for
 * (`microToPence`, half away from zero, like `lineAmountPence`).
 */

export const MICRO = 1_000_000n;

export class ShareRegisterError extends Error {
  constructor(
    readonly code:
      | "BAD_AMOUNT"
      | "BAD_SHARES"
      | "BELOW_NOMINAL"
      | "UNPAID_TOO_HIGH"
      | "UNKNOWN_CLASS"
      | "SAME_MEMBER"
      | "INSUFFICIENT_SHARES"
      | "UNPAID_EXCEEDS_CLASS",
    message: string,
  ) {
    super(message);
    this.name = "ShareRegisterError";
  }
}

/** Parse a decimal string ("0.0001", "1.25") into micro-pounds. Never reads a float. */
export function parseMicro(value: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(value.trim());
  if (!m) throw new ShareRegisterError("BAD_AMOUNT", `"${value}" is not an amount with at most 6 decimal places`);
  return BigInt(m[1]) * MICRO + BigInt((m[2] ?? "").padEnd(6, "0") || "0");
}

/** Micro-pounds as a plain decimal string, trimmed ("100000" → "0.1"). */
export function formatMicro(micro: bigint): string {
  const whole = micro / MICRO;
  const frac = (micro % MICRO).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/** Round micro-pounds to whole pence, half away from zero. */
export function microToPence(micro: bigint): bigint {
  const unit = MICRO / 100n; // 10_000 micro per penny
  const abs = micro < 0n ? -micro : micro;
  const rounded = (abs + unit / 2n) / unit;
  return micro < 0n ? -rounded : rounded;
}

export interface ShareClassInfo {
  id: string;
  /** Nominal value per share, micro-pounds. */
  nominalMicro: bigint;
}

interface EventBase {
  date: string; // YYYY-MM-DD
}

export interface Allotment extends EventBase {
  kind: "ALLOTMENT";
  classId: string;
  memberId: string;
  shares: number;
  /** Issue price per share (nominal + premium), micro-pounds. */
  priceMicro: bigint;
  /** Unpaid per share (called up or not), micro-pounds. */
  unpaidMicro: bigint;
}

export interface Transfer extends EventBase {
  kind: "TRANSFER";
  classId: string;
  fromMemberId: string;
  toMemberId: string;
  shares: number;
}

/** Buy-back, redemption or cancellation of shares held by one member. */
export interface Cancellation extends EventBase {
  kind: "CANCELLATION";
  classId: string;
  memberId: string;
  shares: number;
  /** Unpaid per share on the cancelled shares, so aggregate unpaid stays exact. */
  unpaidMicro: bigint;
}

export type RegisterEvent = Allotment | Transfer | Cancellation;

const isCount = (n: number) => Number.isSafeInteger(n) && n > 0;

/** Rules that need no history. Throws `ShareRegisterError`. */
export function validateEvent(event: RegisterEvent, classes: ReadonlyMap<string, ShareClassInfo>): void {
  const cls = classes.get(event.classId);
  if (!cls) throw new ShareRegisterError("UNKNOWN_CLASS", "Unknown share class");
  if (!isCount(event.shares)) throw new ShareRegisterError("BAD_SHARES", "Shares must be a whole number above zero");
  if (event.kind === "ALLOTMENT") {
    if (event.priceMicro < cls.nominalMicro) {
      throw new ShareRegisterError("BELOW_NOMINAL", "Shares cannot be allotted below their nominal value");
    }
    if (event.unpaidMicro < 0n || event.unpaidMicro > event.priceMicro) {
      throw new ShareRegisterError("UNPAID_TOO_HIGH", "Unpaid per share cannot exceed the issue price");
    }
  }
  if (event.kind === "CANCELLATION" && event.unpaidMicro < 0n) {
    throw new ShareRegisterError("UNPAID_TOO_HIGH", "Unpaid per share cannot be negative");
  }
  if (event.kind === "TRANSFER" && event.fromMemberId === event.toMemberId) {
    throw new ShareRegisterError("SAME_MEMBER", "A transfer needs two different members");
  }
}

export interface ClassTotals {
  classId: string;
  shares: number;
  /** Aggregate nominal value, micro-pounds. */
  nominalMicro: bigint;
  /** Aggregate unpaid, micro-pounds. */
  unpaidMicro: bigint;
}

export interface RegisterState {
  /** `${classId}|${memberId}` → shares. Zero holdings are removed. */
  holdings: Map<string, number>;
  classes: Map<string, ClassTotals>;
}

const holdingKey = (classId: string, memberId: string) => `${classId}|${memberId}`;

/**
 * Replay events in date order (stable: same-day events apply in the order given,
 * which is how they were recorded) up to and including `asAt`. Refuses any history
 * that would make a holding or a class's unpaid amount negative.
 */
export function replay(
  events: readonly RegisterEvent[],
  classes: ReadonlyMap<string, ShareClassInfo>,
  asAt: string,
): RegisterState {
  const holdings = new Map<string, number>();
  const totals = new Map<string, ClassTotals>();
  for (const c of classes.values()) totals.set(c.id, { classId: c.id, shares: 0, nominalMicro: 0n, unpaidMicro: 0n });

  const ordered = events
    .map((e, i) => ({ e, i }))
    .filter(({ e }) => e.date <= asAt)
    .sort((a, b) => (a.e.date < b.e.date ? -1 : a.e.date > b.e.date ? 1 : a.i - b.i))
    .map(({ e }) => e);

  const move = (classId: string, memberId: string, delta: number) => {
    const key = holdingKey(classId, memberId);
    const next = (holdings.get(key) ?? 0) + delta;
    if (next < 0) {
      throw new ShareRegisterError("INSUFFICIENT_SHARES", "That would take a member's holding below zero");
    }
    if (next === 0) holdings.delete(key);
    else holdings.set(key, next);
  };

  for (const event of ordered) {
    validateEvent(event, classes);
    const cls = classes.get(event.classId)!;
    const total = totals.get(event.classId)!;
    const n = BigInt(event.shares);
    if (event.kind === "ALLOTMENT") {
      move(event.classId, event.memberId, event.shares);
      total.shares += event.shares;
      total.nominalMicro += cls.nominalMicro * n;
      total.unpaidMicro += event.unpaidMicro * n;
    } else if (event.kind === "TRANSFER") {
      move(event.classId, event.fromMemberId, -event.shares);
      move(event.classId, event.toMemberId, event.shares);
    } else {
      move(event.classId, event.memberId, -event.shares);
      total.shares -= event.shares;
      total.nominalMicro -= cls.nominalMicro * n;
      total.unpaidMicro -= event.unpaidMicro * n;
      if (total.unpaidMicro < 0n) {
        throw new ShareRegisterError("UNPAID_EXCEEDS_CLASS", "Cancelled unpaid exceeds the class's unpaid amount");
      }
    }
  }
  return { holdings, classes: totals };
}

/** Statement of capital at a date: per-class totals, in class order, nominal and unpaid in whole pence. */
export function statementOfCapital(
  events: readonly RegisterEvent[],
  classes: ReadonlyMap<string, ShareClassInfo>,
  asAt: string,
) {
  const state = replay(events, classes, asAt);
  const rows = [...state.classes.values()].map((t) => ({
    classId: t.classId,
    shares: t.shares,
    nominalPence: microToPence(t.nominalMicro),
    unpaidPence: microToPence(t.unpaidMicro),
  }));
  return {
    rows,
    totalShares: rows.reduce((s, r) => s + r.shares, 0),
    totalNominalPence: rows.reduce((s, r) => s + r.nominalPence, 0n),
    totalUnpaidPence: rows.reduce((s, r) => s + r.unpaidPence, 0n),
  };
}

/** Register of members at a date: one row per member and class, largest first. */
export function registerOfMembers(
  events: readonly RegisterEvent[],
  classes: ReadonlyMap<string, ShareClassInfo>,
  asAt: string,
) {
  const state = replay(events, classes, asAt);
  return [...state.holdings.entries()]
    .map(([key, shares]) => {
      const [classId, memberId] = key.split("|");
      return { classId, memberId, shares };
    })
    .sort((a, b) => b.shares - a.shares || a.memberId.localeCompare(b.memberId));
}

/**
 * Ledger split for a cash allotment, in whole pence:
 *   Dr bank (paid) + Dr 1300 other debtors (called up, unpaid)
 *   Cr 3000 share capital (nominal) + Cr 3010 share premium (the rest).
 * Debits always equal credits: premium is the balancing figure.
 */
export function allotmentPostingPence(a: Pick<Allotment, "shares" | "priceMicro" | "unpaidMicro">, nominalMicro: bigint) {
  const n = BigInt(a.shares);
  const capital = microToPence(nominalMicro * n);
  const unpaid = microToPence(a.unpaidMicro * n);
  const total = microToPence(a.priceMicro * n);
  const premium = total - capital;
  const paid = total - unpaid;
  if (premium < 0n || paid < 0n) {
    throw new ShareRegisterError("UNPAID_TOO_HIGH", "Amounts do not reconcile to whole pence");
  }
  return { paid, unpaid, capital, premium };
}
