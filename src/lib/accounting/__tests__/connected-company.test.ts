import { describe, it, expect } from "vitest";
import { companyNamedIn, kindsFor } from "../connected-company";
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
