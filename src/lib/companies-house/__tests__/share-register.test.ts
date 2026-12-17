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
  type RegisterEvent,
  type ShareClassInfo,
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
