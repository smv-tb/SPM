import { describe, it, expect } from "vitest";
import { MONEY_KINDS, companyNamedIn, isLoanKind, kindsFor, releasedSterling } from "../connected-company";
import { isBillAccount } from "../bill";

describe("kindsFor", () => {
  it("offers only what the direction and the ownership allow", () => {
    expect(kindsFor(-100, "SUBSIDIARY")).toEqual(["LOAN_GIVEN", "LOAN_REPAID_BY_US", "SHARES_BOUGHT"]);
    expect(kindsFor(-100, "COMMON_OWNER")).toEqual(["LOAN_GIVEN", "LOAN_REPAID_BY_US"]);
    expect(kindsFor(100, "SUBSIDIARY")).toEqual(["LOAN_REPAID_TO_US", "LOAN_RECEIVED", "DIVIDEND"]);
    expect(kindsFor(100, "PARENT")).toEqual(["LOAN_REPAID_TO_US", "LOAN_RECEIVED"]);
  });
});

describe("companyNamedIn", () => {
  const acme = { id: "a", names: ["Acme-Widgets (Overseas) Ltd"] };
  const bolt = { id: "b", names: ["Bolt & Sons Limited", "Bolts Trading"] };
  const all = [acme, bolt];

  it.each([
    ["ACME WIDGETS OVERSEAS", acme],
    ["FPO acme-widgets overseas ltd REF 12", acme],
    ["Payment to BOLT AND SONS", bolt],
    ["BOLTS TRADING LTD", bolt],
    // Cut off by the bank where the description ends.
    ["FPO ACME WIDGETS OVER", acme],
  ])("finds the company in %s", (text, company) => {
    expect(companyNamedIn(text, all)).toBe(company);
  });

  it.each(["ACME", "ACME WIDGET SHOP", "ACME WIDGETS OVER THERE", "THUNDERBOLT AND SONS", "TFL TRAVEL", ""])("does not see one in %s", (text) => {
    expect(companyNamedIn(text, all)).toBeNull();
  });

  it("does not go by a name too short to tell apart", () => {
    expect(companyNamedIn("ABC TAXIS", [{ names: ["ABC Ltd"] }])).toBeNull();
    expect(companyNamedIn("ANYTHING", [{ names: ["Ltd"] }])).toBeNull();
  });
});

it("a bill cannot be booked to an account kept for connected companies", () => {
  expect(isBillAccount({ code: "1310", type: "ASSET", connectedRole: "OWED_BY" })).toBe(false);
  expect(isBillAccount({ code: "1310", type: "ASSET", connectedRole: null })).toBe(true);
});

describe("releasedSterling", () => {
  const owed = { foreign: 1_000_000_00, sterling: 500_01 };

  it("takes off the share repaid, to the nearest penny", () => {
    expect(releasedSterling(owed, 400_000_00)).toBe(200_00);
    expect(releasedSterling(owed, 500_000_00)).toBe(250_01);
  });

  it("leaves nothing behind when the last of it is repaid in parts", () => {
    let { foreign, sterling } = owed;
    for (const part of [333_333_33, 333_333_33, 333_333_34]) {
      const off = releasedSterling({ foreign, sterling }, part);
      foreign -= part;
      sterling -= off;
    }
    expect([foreign, sterling]).toEqual([0, 0]);
  });

  it("is exact on sums too large to multiply as numbers", () => {
    expect(releasedSterling({ foreign: 9_000_000_000_000_00, sterling: 4_500_000_000_03 }, 3_000_000_000_000_00)).toBe(1_500_000_000_01);
  });
});

it("counts loans and repayments as in the loan's currency, not shares or dividends", () => {
  expect(MONEY_KINDS.filter((k) => !isLoanKind(k)).sort()).toEqual(["DIVIDEND", "SHARES_BOUGHT"]);
});
