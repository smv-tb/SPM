import { describe, it, expect } from "vitest";
import {
  ShareRegisterError,
  allotmentPostingPence,
  formatMicro,
  microToPence,
  parseMicro,
  registerOfMembers,
  replay,
  statementOfCapital,
  validateNewSubdivision,
  type RegisterEvent,
  type ShareClassInfo,
  type Subdivision,
} from "../share-register";

const classes = new Map<string, ShareClassInfo>([
  ["ord", { id: "ord", nominalMicro: parseMicro("0.0001") }],
  ["pref", { id: "pref", nominalMicro: parseMicro("1") }],
]);

const allot = (over: Partial<Extract<RegisterEvent, { kind: "ALLOTMENT" }>> = {}): RegisterEvent => ({
  kind: "ALLOTMENT",
  date: "2026-01-01",
  classId: "ord",
  memberId: "a",
  shares: 1000,
  priceMicro: parseMicro("0.0001"),
  unpaidMicro: 0n,
  ...over,
});

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof ShareRegisterError ? e.code : "OTHER";
  }
  return null;
};

describe("amounts", () => {
  it("parses and formats exactly", () => {
    expect(parseMicro("0.0001")).toBe(100n);
    expect(parseMicro("12")).toBe(12_000_000n);
    expect(formatMicro(100n)).toBe("0.0001");
    expect(formatMicro(12_000_000n)).toBe("12");
  });
  it("rejects floats, signs and more than 6 places", () => {
    for (const bad of ["-1", "1e3", "0.0000001", "", "abc"]) expect(code(() => parseMicro(bad))).toBe("BAD_AMOUNT");
  });
  it("rounds to pence half away from zero", () => {
    expect(microToPence(5_000n)).toBe(1n); // 0.005 → 1p
    expect(microToPence(4_999n)).toBe(0n);
    expect(microToPence(-5_000n)).toBe(-1n);
  });
});

describe("replay", () => {
  it("sums allotments and keeps fractional nominals exact", () => {
    const s = statementOfCapital([allot({ shares: 1_000_000 })], classes, "2026-12-31");
    expect(s.totalShares).toBe(1_000_000);
    expect(s.totalNominalPence).toBe(10_000n); // £100.00
  });

  it("ignores events after the date", () => {
    const s = statementOfCapital([allot(), allot({ date: "2027-01-01" })], classes, "2026-06-01");
    expect(s.totalShares).toBe(1000);
  });

  it("moves shares on a transfer without changing the total", () => {
    const events: RegisterEvent[] = [
      allot(),
      { kind: "TRANSFER", date: "2026-02-01", classId: "ord", fromMemberId: "a", toMemberId: "b", shares: 400 },
    ];
    expect(registerOfMembers(events, classes, "2026-12-31")).toEqual([
      { classId: "ord", memberId: "a", shares: 600 },
      { classId: "ord", memberId: "b", shares: 400 },
    ]);
    expect(statementOfCapital(events, classes, "2026-12-31").totalShares).toBe(1000);
  });

  it("refuses to transfer more than held", () => {
    const events: RegisterEvent[] = [
      allot(),
      { kind: "TRANSFER", date: "2026-02-01", classId: "ord", fromMemberId: "a", toMemberId: "b", shares: 1001 },
    ];
    expect(code(() => replay(events, classes, "2026-12-31"))).toBe("INSUFFICIENT_SHARES");
  });

  it("applies same-day events in recorded order", () => {
    const events: RegisterEvent[] = [
      allot(),
      { kind: "TRANSFER", date: "2026-01-01", classId: "ord", fromMemberId: "a", toMemberId: "b", shares: 1000 },
    ];
    expect(registerOfMembers(events, classes, "2026-01-01")).toEqual([{ classId: "ord", memberId: "b", shares: 1000 }]);
  });

  it("refuses a backdated transfer that breaks later history", () => {
    const events: RegisterEvent[] = [
      allot({ date: "2026-03-01" }),
      { kind: "TRANSFER", date: "2026-02-01", classId: "ord", fromMemberId: "a", toMemberId: "b", shares: 1 },
    ];
    expect(code(() => replay(events, classes, "2026-12-31"))).toBe("INSUFFICIENT_SHARES");
  });

  it("cancels shares and their unpaid amount", () => {
    const events: RegisterEvent[] = [
      allot({ classId: "pref", shares: 10, priceMicro: parseMicro("1"), unpaidMicro: parseMicro("0.25") }),
      { kind: "CANCELLATION", date: "2026-05-01", classId: "pref", memberId: "a", shares: 4, unpaidMicro: parseMicro("0.25") },
    ];
    const row = statementOfCapital(events, classes, "2026-12-31").rows.find((r) => r.classId === "pref")!;
    expect(row.shares).toBe(6);
    expect(row.nominalPence).toBe(600n);
    expect(row.unpaidPence).toBe(150n);
  });

  it("refuses cancelling more unpaid than the class holds", () => {
    const events: RegisterEvent[] = [
      allot({ classId: "pref", shares: 10, priceMicro: parseMicro("1") }),
      { kind: "CANCELLATION", date: "2026-05-01", classId: "pref", memberId: "a", shares: 1, unpaidMicro: parseMicro("0.5") },
    ];
    expect(code(() => replay(events, classes, "2026-12-31"))).toBe("UNPAID_EXCEEDS_CLASS");
  });
});

describe("event rules", () => {
  it("refuses allotment below nominal, bad counts, unknown class, self-transfer", () => {
    expect(code(() => replay([allot({ priceMicro: 99n })], classes, "2026-12-31"))).toBe("BELOW_NOMINAL");
    expect(code(() => replay([allot({ shares: 0 })], classes, "2026-12-31"))).toBe("BAD_SHARES");
    expect(code(() => replay([allot({ shares: 1.5 })], classes, "2026-12-31"))).toBe("BAD_SHARES");
    expect(code(() => replay([allot({ classId: "x" })], classes, "2026-12-31"))).toBe("UNKNOWN_CLASS");
    expect(code(() => replay([allot({ unpaidMicro: 200n })], classes, "2026-12-31"))).toBe("UNPAID_TOO_HIGH");
    const self: RegisterEvent = { kind: "TRANSFER", date: "2026-01-01", classId: "ord", fromMemberId: "a", toMemberId: "a", shares: 1 };
    expect(code(() => replay([allot(), self], classes, "2026-12-31"))).toBe("SAME_MEMBER");
  });
});

describe("allotmentPostingPence", () => {
  it("balances: paid + unpaid = capital + premium", () => {
    const nominal = parseMicro("0.0001");
    const p = allotmentPostingPence(
      { shares: 100_000, priceMicro: parseMicro("1.5"), unpaidMicro: parseMicro("0.5") },
      nominal,
    );
    expect(p.capital).toBe(1000n); // £10.00
    expect(p.premium).toBe(15_000_000n - 1000n); // £150,000 total less £10 nominal
    expect(p.unpaid).toBe(5_000_000n); // 100,000 × £0.50
    expect(p.paid + p.unpaid).toBe(p.capital + p.premium);
  });
});

describe("subdivision", () => {
  const split = (over: Partial<Subdivision> = {}): Subdivision => ({
    kind: "SUBDIVISION",
    date: "2026-02-28",
    classId: "ord",
    sharesBefore: 1,
    sharesAfter: 100,
    nominalBeforeMicro: parseMicro("1"),
    nominalAfterMicro: parseMicro("0.01"),
    ...over,
  });
  /** The class row as it stands afterwards: it always carries today's nominal value. */
  const after = new Map<string, ShareClassInfo>([
    ["ord", { id: "ord", nominalMicro: parseMicro("0.01") }],
    ["pref", { id: "pref", nominalMicro: parseMicro("1") }],
  ]);
  const before: ShareClassInfo = { id: "ord", nominalMicro: parseMicro("1") };
  const first = allot({ date: "2023-10-06", shares: 1, priceMicro: parseMicro("1") });
  const row = (events: RegisterEvent[], asAt: string) => statementOfCapital(events, after, asAt).rows.find((r) => r.classId === "ord")!;

  it("reads one £1 share the day before and a hundred 1p shares after, with the same aggregate", () => {
    const events = [first, split()];
    expect(row(events, "2026-02-27")).toMatchObject({ shares: 1, nominalPerShareMicro: parseMicro("1"), nominalPence: 100n, unpaidPence: 0n });
    expect(registerOfMembers(events, after, "2026-02-27")).toEqual([{ classId: "ord", memberId: "a", shares: 1 }]);
    for (const day of ["2026-02-28", "2026-03-01"]) {
      expect(row(events, day)).toMatchObject({ shares: 100, nominalPerShareMicro: parseMicro("0.01"), nominalPence: 100n, unpaidPence: 0n });
      expect(registerOfMembers(events, after, day)).toEqual([{ classId: "ord", memberId: "a", shares: 100 }]);
    }
  });

  it("keeps the totals equal to the sum of the class rows on both sides", () => {
    const events = [first, split(), allot({ classId: "pref", date: "2024-01-01", shares: 5, priceMicro: parseMicro("1") })];
    for (const [day, shares] of [["2026-02-27", 6], ["2026-03-01", 105]] as const) {
      const s = statementOfCapital(events, after, day);
      expect(s.totalShares).toBe(shares);
      expect(s.totalNominalPence).toBe(600n);
      expect(s.totalNominalPence).toBe(s.rows.reduce((n, r) => n + r.nominalPence, 0n));
    }
  });

  it("multiplies every holder of that class, and no other class", () => {
    const events: RegisterEvent[] = [
      allot({ shares: 3, priceMicro: parseMicro("1") }),
      allot({ memberId: "b", shares: 1, priceMicro: parseMicro("1") }),
      allot({ classId: "pref", shares: 7, priceMicro: parseMicro("1") }),
      split({ sharesBefore: 4, sharesAfter: 400 }),
    ];
    expect(registerOfMembers(events, after, "2026-03-01")).toEqual([
      { classId: "ord", memberId: "a", shares: 300 },
      { classId: "ord", memberId: "b", shares: 100 },
      { classId: "pref", memberId: "a", shares: 7 },
    ]);
  });

  it("keeps aggregate unpaid, so unpaid per share divides by the ratio", () => {
    const events: RegisterEvent[] = [
      allot({ shares: 2, priceMicro: parseMicro("1"), unpaidMicro: parseMicro("0.5") }),
      split({ sharesBefore: 2, sharesAfter: 200 }),
    ];
    expect(row(events, "2026-02-27").unpaidPence).toBe(100n);
    expect(row(events, "2026-03-01").unpaidPence).toBe(100n);
    const cancel = (unpaid: string): RegisterEvent => ({ kind: "CANCELLATION", date: "2026-04-01", classId: "ord", memberId: "a", shares: 200, unpaidMicro: parseMicro(unpaid) });
    expect(row([...events, cancel("0.005")], "2026-04-01")).toMatchObject({ shares: 0, nominalPence: 0n, unpaidPence: 0n });
    expect(code(() => replay([...events, cancel("0.5")], after, "2026-04-01"))).toBe("UNPAID_EXCEEDS_CLASS");
  });

  it("follows two subdivisions in turn", () => {
    const events = [first, split(), split({ date: "2026-06-01", sharesBefore: 100, sharesAfter: 1000, nominalBeforeMicro: parseMicro("0.01"), nominalAfterMicro: parseMicro("0.001") })];
    const today = new Map([["ord", { id: "ord", nominalMicro: parseMicro("0.001") }]]);
    const at = (day: string) => statementOfCapital(events, today, day).rows[0];
    expect(at("2025-01-01")).toMatchObject({ shares: 1, nominalPerShareMicro: parseMicro("1") });
    expect(at("2026-05-31")).toMatchObject({ shares: 100, nominalPerShareMicro: parseMicro("0.01") });
    expect(at("2026-06-01")).toMatchObject({ shares: 1000, nominalPerShareMicro: parseMicro("0.001"), nominalPence: 100n });
  });

  it("checks a backdated allotment against the nominal value of its day", () => {
    const late = (date: string, price: string) => replay([first, split(), allot({ date, shares: 1, memberId: "b", priceMicro: parseMicro(price) })], after, "9999-12-31");
    expect(code(() => late("2025-01-01", "0.01"))).toBe("BELOW_NOMINAL");
    expect(late("2025-01-01", "1").holdings.get("ord|b")).toBe(100);
    expect(late("2026-03-01", "0.01").holdings.get("ord|b")).toBe(1);
  });

  it("applies same-day events in recorded order", () => {
    const sameDay = (n: number): RegisterEvent => ({ kind: "TRANSFER", date: "2026-02-28", classId: "ord", fromMemberId: "a", toMemberId: "b", shares: n });
    expect(registerOfMembers([first, split(), sameDay(40)], after, "2026-02-28")).toEqual([
      { classId: "ord", memberId: "a", shares: 60 },
      { classId: "ord", memberId: "b", shares: 40 },
    ]);
    expect(registerOfMembers([first, sameDay(1), split()], after, "2026-02-28")).toEqual([{ classId: "ord", memberId: "b", shares: 100 }]);
    expect(code(() => replay([first, sameDay(40), split()], after, "2026-02-28"))).toBe("INSUFFICIENT_SHARES");
  });

  it("refuses a changed aggregate, a ratio that is not whole, and zeros", () => {
    const refused = (over: Partial<Subdivision>) => code(() => validateNewSubdivision(split(over), [first], before));
    expect(refused({ nominalAfterMicro: parseMicro("0.02") })).toBe("AGGREGATE_CHANGED");
    expect(refused({ sharesBefore: 2, sharesAfter: 3, nominalBeforeMicro: parseMicro("3"), nominalAfterMicro: parseMicro("2") })).toBe("BAD_RATIO");
    expect(refused({ sharesAfter: 1, nominalAfterMicro: parseMicro("1") })).toBe("BAD_RATIO");
    expect(refused({ sharesBefore: 0 })).toBe("BAD_SHARES");
    expect(refused({ nominalBeforeMicro: 0n, nominalAfterMicro: 0n })).toBe("BAD_AMOUNT");
    expect(refused({})).toBeNull();
  });

  it("must cover every share in issue, start from the class's nominal value, and come last", () => {
    const refused = (event: Subdivision, existing: RegisterEvent[], cls = before) => code(() => validateNewSubdivision(event, existing, cls));
    expect(refused(split({ sharesBefore: 2, sharesAfter: 200 }), [first])).toBe("SHARES_MISMATCH");
    expect(refused(split({ date: "2023-10-05" }), [first])).toBe("SHARES_MISMATCH");
    expect(refused(split({ nominalBeforeMicro: parseMicro("2"), nominalAfterMicro: parseMicro("0.02") }), [first])).toBe("NOMINAL_MISMATCH");
    expect(refused(split({ date: "2025-01-01" }), [first, split()], after.get("ord"))).toBe("SUBDIVISION_ORDER");
    expect(refused(split({ date: "2026-05-01", sharesBefore: 100, sharesAfter: 10_000 }), [first, split()], after.get("ord"))).toBe("NOMINAL_MISMATCH");
  });

  it("accepts a class set up at today's nominal value before its history was entered", () => {
    expect(code(() => validateNewSubdivision(split(), [first], after.get("ord")!))).toBeNull();
  });

  it("never changes the nominal value under an allotment already in the ledger", () => {
    const posted = { ...first, posted: true } as RegisterEvent;
    const refused = (existing: RegisterEvent[], cls: ShareClassInfo) => code(() => validateNewSubdivision(split(), existing, cls));
    expect(refused([posted], before)).toBeNull(); // it was split at £1, and still is
    expect(refused([posted], after.get("ord")!)).toBe("POSTED_NOMINAL"); // it was split at 1p
    expect(refused([first, allot({ date: "2026-03-05", shares: 1, priceMicro: parseMicro("1"), posted: true })], before)).toBe("POSTED_NOMINAL");
  });
});
