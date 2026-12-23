/**
 * Share register rules: pure and dependency-free (no Prisma), like `sales.ts`.
 *
 * The register of members and the statement of capital are DERIVED from events
 * (allotments, transfers, cancellations, subdivisions); nothing here is stored state. Money per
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
      | "UNPAID_EXCEEDS_CLASS"
      | "BAD_RATIO"
      | "AGGREGATE_CHANGED"
      | "NOMINAL_MISMATCH"
      | "SHARES_MISMATCH"
      | "SUBDIVISION_ORDER"
      | "POSTED_NOMINAL",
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
  /** Nominal value per share today, micro-pounds. Earlier values come from the subdivisions (`nominalOn`). */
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
  /** Its journal is in the ledger, split at the nominal value in force when it was recorded. */
  posted?: boolean;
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

/** Every share of a class split into the same whole number of shares, for all holders alike. */
export interface Subdivision extends EventBase {
  kind: "SUBDIVISION";
  classId: string;
  /** Shares of the class in issue before and after. */
  sharesBefore: number;
  sharesAfter: number;
  /** Nominal value per share before and after, micro-pounds. */
  nominalBeforeMicro: bigint;
  nominalAfterMicro: bigint;
}

export type RegisterEvent = Allotment | Transfer | Cancellation | Subdivision;

const isCount = (n: number) => Number.isSafeInteger(n) && n > 0;

/**
 * The nominal value per share of one class at the end of `date`: what the last
 * subdivision up to then left it at; otherwise what the first one started from;
 * otherwise (never subdivided) today's. `subdivisions` are that class's, all of them,
 * in the order they happened.
 */
export function nominalOn(
  subdivisions: readonly Pick<Subdivision, "date" | "nominalBeforeMicro" | "nominalAfterMicro">[],
  todayMicro: bigint,
  date: string,
): bigint {
  const past = subdivisions.filter((s) => s.date <= date);
  if (past.length > 0) return past[past.length - 1].nominalAfterMicro;
  return subdivisions[0]?.nominalBeforeMicro ?? todayMicro;
}

const inOrder = (events: readonly RegisterEvent[]): RegisterEvent[] =>
  events
    .map((e, i) => ({ e, i }))
    .sort((a, b) => (a.e.date < b.e.date ? -1 : a.e.date > b.e.date ? 1 : a.i - b.i))
    .map(({ e }) => e);

/** A class's subdivisions in the order they happened. */
export const subdivisionsOf = (events: readonly RegisterEvent[], classId: string): Subdivision[] =>
  inOrder(events).filter((e): e is Subdivision => e.kind === "SUBDIVISION" && e.classId === classId);

function validateSubdivision(event: Subdivision): void {
  if (!isCount(event.sharesBefore) || !isCount(event.sharesAfter)) {
    throw new ShareRegisterError("BAD_SHARES", "Shares must be a whole number above zero");
  }
  if (event.nominalBeforeMicro <= 0n || event.nominalAfterMicro <= 0n) {
    throw new ShareRegisterError("BAD_AMOUNT", "Nominal value must be above zero");
  }
  if (event.sharesAfter <= event.sharesBefore || event.sharesAfter % event.sharesBefore !== 0) {
    throw new ShareRegisterError("BAD_RATIO", "Each share must be split into the same whole number of shares, two or more");
  }
  if (BigInt(event.sharesBefore) * event.nominalBeforeMicro !== BigInt(event.sharesAfter) * event.nominalAfterMicro) {
    throw new ShareRegisterError("AGGREGATE_CHANGED", "A subdivision cannot change the aggregate nominal value");
  }
}

/**
 * Rules that need no history, beyond the nominal value in force when the event
 * happened. Throws `ShareRegisterError`.
 */
export function validateEvent(event: RegisterEvent, classes: ReadonlyMap<string, ShareClassInfo>, nominalMicro: bigint): void {
  if (!classes.has(event.classId)) throw new ShareRegisterError("UNKNOWN_CLASS", "Unknown share class");
  if (event.kind === "SUBDIVISION") return validateSubdivision(event);
  if (!isCount(event.shares)) throw new ShareRegisterError("BAD_SHARES", "Shares must be a whole number above zero");
  if (event.kind === "ALLOTMENT") {
    if (event.priceMicro < nominalMicro) {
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
  /** Nominal value per share in force at the date, micro-pounds. */
  nominalPerShareMicro: bigint;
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
 *
 * `events` must be the whole history, not only the part up to `asAt`: a later
 * subdivision is what says what the nominal value used to be.
 *
 * A subdivision multiplies every holding of its class by its ratio. Aggregate nominal
 * and aggregate unpaid do not move, so nominal and unpaid per share divide by it.
 */
export function replay(
  events: readonly RegisterEvent[],
  classes: ReadonlyMap<string, ShareClassInfo>,
  asAt: string,
): RegisterState {
  const holdings = new Map<string, number>();
  const totals = new Map<string, ClassTotals>();
  for (const c of classes.values()) {
    // "" sorts before every date: the value the class's history opens with.
    const opening = nominalOn(subdivisionsOf(events, c.id), c.nominalMicro, "");
    totals.set(c.id, { classId: c.id, shares: 0, nominalPerShareMicro: opening, nominalMicro: 0n, unpaidMicro: 0n });
  }

  const ordered = inOrder(events).filter((e) => e.date <= asAt);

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
    const total = totals.get(event.classId);
    if (!total) throw new ShareRegisterError("UNKNOWN_CLASS", "Unknown share class");
    validateEvent(event, classes, total.nominalPerShareMicro);
    if (event.kind === "SUBDIVISION") {
      if (event.nominalBeforeMicro !== total.nominalPerShareMicro) {
        throw new ShareRegisterError("NOMINAL_MISMATCH", "The subdivision does not start from the class's nominal value");
      }
      const ratio = event.sharesAfter / event.sharesBefore;
      if (!Number.isSafeInteger(total.shares * ratio)) {
        throw new ShareRegisterError("BAD_SHARES", "That would make more shares than the register can count");
      }
      for (const [key, held] of holdings) {
        if (key.startsWith(holdingKey(event.classId, ""))) holdings.set(key, held * ratio);
      }
      total.shares *= ratio;
      total.nominalPerShareMicro = event.nominalAfterMicro;
      continue;
    }
    const n = BigInt(event.shares);
    if (event.kind === "ALLOTMENT") {
      move(event.classId, event.memberId, event.shares);
      total.shares += event.shares;
      total.nominalMicro += total.nominalPerShareMicro * n;
      total.unpaidMicro += event.unpaidMicro * n;
    } else if (event.kind === "TRANSFER") {
      move(event.classId, event.fromMemberId, -event.shares);
      move(event.classId, event.toMemberId, event.shares);
    } else {
      move(event.classId, event.memberId, -event.shares);
      total.shares -= event.shares;
      total.nominalMicro -= total.nominalPerShareMicro * n;
      total.unpaidMicro -= event.unpaidMicro * n;
      if (total.unpaidMicro < 0n) {
        throw new ShareRegisterError("UNPAID_EXCEEDS_CLASS", "Cancelled unpaid exceeds the class's unpaid amount");
      }
    }
  }
  return { holdings, classes: totals };
}

/**
 * The rules for recording a subdivision against the history so far. `replay` then
 * checks the history with it included. Throws `ShareRegisterError`.
 *
 * The class normally stands at the nominal value before the subdivision. It may instead
 * have been set up at today's value, before its history was entered; its first
 * subdivision then says what the value used to be.
 */
export function validateNewSubdivision(event: Subdivision, existing: readonly RegisterEvent[], cls: ShareClassInfo): void {
  validateSubdivision(event);
  const earlier = subdivisionsOf(existing, cls.id);
  if (earlier.some((s) => s.date > event.date)) {
    throw new ShareRegisterError("SUBDIVISION_ORDER", "This class already has a later subdivision; subdivisions are recorded in date order");
  }

  const restates = event.nominalBeforeMicro !== cls.nominalMicro;
  if (restates && (earlier.length > 0 || event.nominalAfterMicro !== cls.nominalMicro)) {
    throw new ShareRegisterError(
      "NOMINAL_MISMATCH",
      `The class's nominal value is £${formatMicro(cls.nominalMicro)}, not £${formatMicro(event.nominalBeforeMicro)}`,
    );
  }

  // A posted allotment was split into capital and premium at a nominal value that must
  // not change underneath its journal.
  const moved = existing.some(
    (e) => e.kind === "ALLOTMENT" && e.classId === cls.id && e.posted && (restates ? e.date <= event.date : e.date > event.date),
  );
  if (moved) {
    throw new ShareRegisterError(
      "POSTED_NOMINAL",
      "That would change the nominal value of an allotment already posted to the ledger",
    );
  }

  const inIssue = replay(existing, new Map([[cls.id, cls]]), event.date).classes.get(cls.id)!.shares;
  if (inIssue !== event.sharesBefore) {
    throw new ShareRegisterError(
      "SHARES_MISMATCH",
      `A subdivision covers every share of the class: ${inIssue} in issue on that date, not ${event.sharesBefore}`,
    );
  }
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
    nominalPerShareMicro: t.nominalPerShareMicro,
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
