import { describe, expect, it } from "vitest";
import { toRate } from "@/lib/currency";
import { journalTotals, reverseLines, validateJournal } from "@/lib/accounting/journal";
import { revalue, revaluationLines, type ForeignBalance } from "@/lib/accounting/revaluation";

const naira: ForeignBalance = { key: "ngn", accountId: "ngn", code: "1220", name: "Naira", currency: "NGN", foreign: 100_000_000, sterling: 500_00 };
const dollars: ForeignBalance = { key: "usd", accountId: "usd", code: "1230", name: "Dollars", currency: "USD", foreign: -125_00, sterling: -90_00 };
const at = (ngn: string, usd = "1.25") => new Map([["NGN", toRate(ngn)], ["USD", toRate(usd)]]);

describe("revalue", () => {
  it("works out a gain when the pound buys less, and a loss when it buys more", () => {
    expect(revalue([naira], at("1600"))[0]).toMatchObject({ closing: 625_00, difference: 125_00 });
    expect(revalue([naira], at("2500"))[0]).toMatchObject({ closing: 400_00, difference: -100_00 });
  });

  it("treats an overdrawn balance as money owed", () => {
    expect(revalue([dollars], at("1600"))[0]).toMatchObject({ closing: -100_00, difference: -10_00 });
  });

  it("clears the pounds left on an emptied account", () => {
    expect(revalue([{ ...naira, foreign: 0, sterling: 3_00 }], at("1600"))[0]).toMatchObject({ closing: 0, difference: -3_00 });
  });

  it("leaves out a currency with no rate", () => {
    expect(revalue([naira, dollars], new Map([["USD", toRate("1.25")]])).map((b) => b.currency)).toEqual(["USD"]);
  });
});

describe("revaluationLines", () => {
  const lines = revaluationLines(revalue([naira, dollars], at("1600")), "8100");
  const accounts = new Map(
    [["ngn", "NGN"], ["usd", "USD"], ["8100", null]].map(([id, currency]) => [id!, { id: id!, code: id!, name: id!, isArchived: false, currency }])
  );
  const problems = (l: typeof lines, revaluation?: boolean) =>
    validateJournal({ date: new Date("2027-10-31"), lines: l }, { lockDate: null, accounts, mode: "post", revaluation }).map((p) => p.code);

  it("balances, a gain as a credit and a loss as a debit", () => {
    expect(journalTotals(lines).difference).toBe(0);
    expect(lines.map((l) => [l.accountId, l.debit, l.credit])).toEqual([
      ["ngn", 125_00, 0], ["8100", 0, 125_00], ["usd", 0, 10_00], ["8100", 10_00, 0],
    ]);
  });

  it("names the company on a loan's line, and only there", () => {
    const loan: ForeignBalance = { ...naira, key: "1310:c1", accountId: "1310", connectedCompanyId: "c1" };
    expect(revaluationLines(revalue([loan, naira], at("1600")), "8100").map((l) => [l.accountId, l.connectedCompanyId])).toEqual([
      ["1310", "c1"], ["8100", undefined], ["ngn", undefined], ["8100", undefined],
    ]);
  });

  it("moves no foreign money, and neither does its reversal", () => {
    for (const l of [...lines, ...reverseLines(lines)]) if (l.foreign) expect(Object.is(l.foreign.amount, 0)).toBe(true);
  });

  it("posts nothing for a balance already at the rate", () => {
    expect(revaluationLines(revalue([naira], at("2000")), "8100")).toEqual([]);
  });

  it("is allowed a zero foreign amount only as a revaluation", () => {
    expect(problems(lines, true)).toEqual([]);
    expect(problems(reverseLines(lines), true)).toEqual([]);
    expect(problems(lines)).toEqual(["INVALID_AMOUNT", "INVALID_AMOUNT"]);
  });

  it("still checks an amount that is not zero", () => {
    const wrong = lines.map((l) => (l.foreign ? { ...l, foreign: { ...l.foreign, amount: 5 } } : l));
    expect(problems(wrong, true)).toContain("RATE_MISMATCH");
  });
});
