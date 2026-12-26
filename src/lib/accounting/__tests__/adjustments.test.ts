import { describe, expect, it } from "vitest";
import { adjustmentProblems, adjustmentReversalDate, isYearEnd, suggestedYearEnd } from "@/lib/accounting/adjustments";
import { ledgerDateKey, toLedgerDate } from "@/lib/accounting/dates";
import type { AccountRef } from "@/lib/accounting/journal";

const NOVEMBER = { month: 11, day: 1 };
const MARCH = { month: 3, day: 1 };

describe("the dates of an auto-reversing journal", () => {
  it("is dated a year end, leap years included", () => {
    expect(isYearEnd(toLedgerDate("2027-10-31"), NOVEMBER)).toBe(true);
    expect(isYearEnd(toLedgerDate("2027-10-30"), NOVEMBER)).toBe(false);
    expect(isYearEnd(toLedgerDate("2027-11-01"), NOVEMBER)).toBe(false);
    expect(isYearEnd(toLedgerDate("2028-02-29"), MARCH)).toBe(true);
    expect(isYearEnd(toLedgerDate("2028-02-28"), MARCH)).toBe(false);
  });

  it("is reversed on the first day of the next year", () => {
    expect(ledgerDateKey(adjustmentReversalDate(toLedgerDate("2027-10-31")))).toBe("2027-11-01");
    expect(ledgerDateKey(adjustmentReversalDate(toLedgerDate("2027-12-31")))).toBe("2028-01-01");
  });

  it("offers the year that ended last, or the current one once that is locked", () => {
    expect(suggestedYearEnd("2027-11-20", NOVEMBER, null)).toBe("2027-10-31");
    expect(suggestedYearEnd("2027-11-20", NOVEMBER, "2027-09-30")).toBe("2027-10-31");
    expect(suggestedYearEnd("2027-11-20", NOVEMBER, "2027-10-31")).toBe("2028-10-31");
    expect(suggestedYearEnd("2027-10-31", NOVEMBER, "2026-10-31")).toBe("2027-10-31");
  });
});

describe("adjustmentProblems", () => {
  const account = (code: string, extra: Partial<AccountRef> = {}): [string, AccountRef] => [
    code,
    { id: code, code, name: `Account ${code}`, isArchived: false, ...extra },
  ];
  const accounts = new Map([
    account("1100"), account("1150"), account("1200"), account("2100"), account("2150"),
    account("2200"), account("2220"), account("2300", { perCompany: true, holdsLoans: true }),
    account("2980", { perCompany: true }), account("2999"),
    account("3000"), account("3010"), account("3100"), account("3900"),
    account("2600", { isBank: true }), account("6510"),
  ]);
  const problems = (date: string, ...codes: string[]) =>
    adjustmentProblems(
      { date: toLedgerDate(date), lines: codes.map((accountId) => ({ accountId })) },
      { yearStart: NOVEMBER, accounts }
    );

  it("allows accruals and prepayments at a year end", () => {
    expect(problems("2027-10-31", "6510", "2150")).toEqual([]);
    expect(problems("2027-10-31", "1150", "6510")).toEqual([]);
  });

  it("refuses any other day, naming the one it should be", () => {
    const [problem] = problems("2027-05-31", "6510", "2150");
    expect(problem).toMatchObject({ code: "NOT_YEAR_END" });
    expect(problem!.message).toContain("2027-10-31");
  });

  it.each([
    "1200", "2600", "1100", "2100", "2220",
    "2200", "2999", "3000", "3010", "3100", "3900", "2300", "2980",
  ])("refuses %s, on its line", (code) => {
    expect(problems("2027-10-31", "6510", code)).toEqual([expect.objectContaining({ code: "NOT_ADJUSTABLE", line: 2 })]);
  });

  it("refuses a line carrying a VAT code, naming the line", () => {
    const [coded] = adjustmentProblems(
      { date: toLedgerDate("2027-10-31"), lines: [{ accountId: "2150" }, { accountId: "6510", vatCode: "S20" }] },
      { yearStart: NOVEMBER, accounts }
    );
    expect(coded).toMatchObject({ code: "NOT_ADJUSTABLE", line: 2 });
    expect(coded!.message).toContain("S20");
  });
});
