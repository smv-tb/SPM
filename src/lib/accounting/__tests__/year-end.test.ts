import { describe, it, expect } from "vitest";
import { toRate } from "@/lib/currency";
import {
  addMonthsKey,
  buildChecklist,
  yearEndChecks,
  yearsToList,
  type CheckKey,
  type ConnectedFact,
  type YearEndFacts,
} from "@/lib/accounting/year-end";

/** A year that is ready to close: every check passes. */
const clean = (): YearEndFacts => ({
  year: { start: "2026-11-01", end: "2027-10-31" },
  today: "2027-11-15",
  trialBalance: { balanced: true, totalDebit: 123_45, totalCredit: 123_45 },
  bankAccounts: [{ id: "b1", name: "Current", status: "AGREES", difference: 0, notInBooks: 0, lastLineDate: "2027-10-31" }],
  foreignBalances: [],
  drafts: { journals: 0, invoices: 0, creditNotes: 0, bills: 0 },
  suspense: 0,
  openingAdjustments: 0,
  debtors: { aged: 500_00, ledger: 500_00 },
  creditors: { aged: 0, ledger: 0 },
  fixedAssetsInYear: 0,
  depreciationPosted: false,
  grantsInYear: 0,
  grantsUnreleased: [],
  corporationTaxPosted: true,
  vat: { registered: false, filedTo: null },
  debtorsOver90: [],
  connected: [],
});

const statusOf = (f: YearEndFacts, key: CheckKey) => yearEndChecks(f).find((c) => c.key === key)!.status;

describe("yearEndChecks", () => {
  it("passes every check on a clean year, in a fixed order", () => {
    const checks = yearEndChecks(clean());
    expect(checks.every((c) => c.status === "PASS")).toBe(true);
    expect(checks.map((c) => c.key)).toEqual([
      "year_ended",
      "trial_balance",
      "bank_reconciled",
      "foreign_balances_revalued",
      "no_drafts",
      "suspense_zero",
      "opening_adjustments_zero",
      "debtors_agree",
      "creditors_agree",
      "depreciation_posted",
      "grant_release_posted",
      "corporation_tax_accrued",
      "vat_returns_filed",
      "old_debtors_reviewed",
      "connected_balances_agreed",
      "connected_loan_agreements",
      "connected_values_reviewed",
      "connected_details_given",
    ]);
  });

  it("needs every foreign balance at the rate recorded for the year end", () => {
    const naira = { name: "Naira", currency: "NGN", foreign: 100_000_000, sterling: 500_00, rate: toRate("2000") };
    const check = (...foreignBalances: YearEndFacts["foreignBalances"]) =>
      yearEndChecks({ ...clean(), foreignBalances }).find((c) => c.key === "foreign_balances_revalued")!;
    expect(check(naira)).toMatchObject({ status: "PASS", link: "/books/bank/revaluation?date=2027-10-31" });
    expect(check(naira).detail).toContain("₦2,000 per £1");
    expect(check(naira, { ...naira, rate: null })).toMatchObject({ status: "FAIL", items: [{ amount: 500_00 }] });
    expect(check({ ...naira, rate: null }).items![0].label).toContain("no closing rate");
    // Something dated in the year was posted afterwards.
    expect(check({ ...naira, foreign: 110_000_000 }).items![0].label).toContain("has changed");
    // Emptied, with pounds left behind.
    expect(check({ ...naira, foreign: 0, sterling: 1 }).status).toBe("FAIL");
  });

  it("fails a year that has not ended, including on its last day", () => {
    expect(statusOf({ ...clean(), today: "2027-10-31" }, "year_ended")).toBe("FAIL");
    expect(statusOf({ ...clean(), today: "2027-11-01" }, "year_ended")).toBe("PASS");
  });

  it("fails an unbalanced trial balance and says by how much", () => {
    const c = yearEndChecks({ ...clean(), trialBalance: { balanced: false, totalDebit: 100_01, totalCredit: 100_00 } }).find(
      (x) => x.key === "trial_balance"
    )!;
    expect(c.status).toBe("FAIL");
    expect(c.detail).toContain("0.01");
  });

  it("lists every bank account that does not agree, with the reason", () => {
    const f = clean();
    f.bankAccounts.push(
      { id: "b2", name: "Card", status: "NO_BALANCE", difference: null, notInBooks: 0, lastLineDate: null },
      { id: "b3", name: "Savings", status: "ITEMS_TO_POST", difference: 0, notInBooks: 2, lastLineDate: "2027-10-30" },
      { id: "b4", name: "Euro", status: "DIFFERENCE", difference: -12_00, notInBooks: 0, lastLineDate: "2027-10-30" }
    );
    const c = yearEndChecks(f).find((x) => x.key === "bank_reconciled")!;
    expect(c.status).toBe("FAIL");
    expect(c.items?.map((i) => i.label)).toEqual([
      "Card: no statement imported up to year end",
      "Savings: 2 statement lines not in the books",
      "Euro: differs from the statement by -£12.00",
    ]);
    expect(c.items?.[0].link).toBe("/books/bank/b2/report?asAt=2027-10-31");
  });

  it("fails on any draft in the year and lists each kind", () => {
    const c = yearEndChecks({ ...clean(), drafts: { journals: 1, invoices: 0, creditNotes: 0, bills: 3 } }).find(
      (x) => x.key === "no_drafts"
    )!;
    expect(c.status).toBe("FAIL");
    expect(c.items?.map((i) => i.label)).toEqual(["1 draft journal", "3 draft bills"]);
  });

  it("fails on suspense but only warns on 3900, which waits for the accountant", () => {
    expect(statusOf({ ...clean(), suspense: -1 }, "suspense_zero")).toBe("FAIL");
    expect(statusOf({ ...clean(), openingAdjustments: 250_00 }, "opening_adjustments_zero")).toBe("WARN");
  });

  it("fails when a control account and its aged report disagree", () => {
    expect(statusOf({ ...clean(), debtors: { aged: 500_00, ledger: 499_99 } }, "debtors_agree")).toBe("FAIL");
    expect(statusOf({ ...clean(), creditors: { aged: 10_00, ledger: 0 } }, "creditors_agree")).toBe("FAIL");
  });

  it("warns about depreciation only when there are fixed assets", () => {
    expect(statusOf({ ...clean(), fixedAssetsInYear: 2 }, "depreciation_posted")).toBe("WARN");
    expect(statusOf({ ...clean(), fixedAssetsInYear: 2, depreciationPosted: true }, "depreciation_posted")).toBe("PASS");
  });

  it("warns about each grant with nothing released", () => {
    const c = yearEndChecks({
      ...clean(),
      grantsInYear: 2,
      grantsUnreleased: [{ fundingRecordId: "f1", name: "Innovation grant" }],
    }).find((x) => x.key === "grant_release_posted")!;
    expect(c.status).toBe("WARN");
    expect(c.items).toEqual([{ label: "Innovation grant" }]);
  });

  it("warns when no corporation tax is accrued", () => {
    expect(statusOf({ ...clean(), corporationTaxPosted: false }, "corporation_tax_accrued")).toBe("WARN");
  });

  describe("VAT returns", () => {
    const vat = (filedTo: string | null) => statusOf({ ...clean(), vat: { registered: true, filedTo } }, "vat_returns_filed");

    it("passes when filed to the year end or beyond", () => {
      expect(vat("2027-10-31")).toBe("PASS");
      expect(vat("2027-12-31")).toBe("PASS");
    });

    it("passes when only the quarter running over the year end is unfiled", () => {
      expect(vat("2027-09-30")).toBe("PASS");
      expect(vat("2027-08-31")).toBe("PASS");
    });

    it("fails when a whole quarter inside the year is unfiled, or nothing is filed", () => {
      expect(vat("2027-07-31")).toBe("FAIL");
      expect(vat("2027-06-30")).toBe("FAIL");
      expect(vat(null)).toBe("FAIL");
    });

    it("passes when not VAT registered", () => {
      expect(statusOf(clean(), "vat_returns_filed")).toBe("PASS");
    });
  });

  describe("connected companies", () => {
    const company = (over: Partial<ConnectedFact>): ConnectedFact => ({
      id: "c1", name: "Acme", invested: 0, owedToUs: 0, owedByUs: 0, agreementOnFile: false, entries: 0, documents: 0, ...over,
    });
    const run = (...connected: ConnectedFact[]) => {
      const checks = yearEndChecks({ ...clean(), connected });
      return (key: CheckKey) => checks.find((c) => c.key === key)!;
    };

    it("gives a loan in another currency in both", () => {
      const at = run(company({ owedToUs: 500_00, foreign: { currency: "NGN", owedToUs: 1_000_000_00, owedByUs: 0 } }));
      expect(at("connected_balances_agreed").detail).toContain("Acme owes us £500.00 (₦1,000,000.00)");
      expect(at("connected_values_reviewed").detail).toContain("loan £500.00 (₦1,000,000.00)");
    });

    it("asks for balances, agreements and values wherever money is outstanding", () => {
      const at = run(company({ owedToUs: 1_100_00, invested: 250_00, entries: 3 }), company({ id: "c2", name: "Bolt", owedByUs: 200_00, agreementOnFile: true }));
      expect(at("connected_balances_agreed")).toMatchObject({ status: "WARN", detail: expect.stringContaining("Acme owes us £1,100.00; we owe Bolt £200.00") });
      expect(at("connected_balances_agreed").items?.[0].link).toBe("/company/connected/c1?from=2026-11-01&to=2027-10-31");
      expect(at("connected_loan_agreements")).toMatchObject({ status: "WARN", detail: expect.stringContaining("for Acme.") });
      // What we owe is not an asset, so it has no value to lose.
      expect(at("connected_values_reviewed").detail).toMatch(/^Acme \(shares £250\.00, loan £1,100\.00\)\. /);
      expect(at("connected_details_given").detail).toContain("Acme (3 journals, 0 invoices and bills); Bolt (0 journals");
      expect(at("connected_details_given").downloads?.map((d) => d.href)).toEqual([
        "/api/books/year-end/2027-10-31/connected-companies/pdf",
        "/api/books/year-end/2027-10-31/connected-companies/csv",
      ]);
    });

    it("still wants the accountant told of one with nothing outstanding", () => {
      const at = run(company({}));
      expect(at("connected_details_given").status).toBe("WARN");
      expect(["connected_balances_agreed", "connected_loan_agreements", "connected_values_reviewed"].map((k) => at(k as CheckKey).status)).toEqual(["PASS", "PASS", "PASS"]);
    });

    it("asks again when the balance or the entries change", () => {
      const before = run(company({ owedToUs: 100, entries: 1 }));
      const after = run(company({ owedToUs: 200, entries: 2 }));
      for (const key of ["connected_balances_agreed", "connected_values_reviewed", "connected_details_given"] as const) {
        expect(after(key).detail).not.toBe(before(key).detail);
      }
    });
  });

  it("warns about debts over 90 days with their total", () => {
    const c = yearEndChecks({
      ...clean(),
      debtorsOver90: [
        { contactName: "Acme", amount: 100_00 },
        { contactName: "Beta", amount: 50_50 },
      ],
    }).find((x) => x.key === "old_debtors_reviewed")!;
    expect(c.status).toBe("WARN");
    expect(c.detail).toContain("2 customers owe £150.50");
    expect(c.items).toHaveLength(2);
  });
});

describe("buildChecklist", () => {
  const warned = () => yearEndChecks({ ...clean(), openingAdjustments: 250_00, corporationTaxPosted: false });
  const ack = (checkKey: string, detail: string) => ({ checkKey, detail, note: "Seen", byName: "Admin", at: "2027-11-15T10:00:00Z" });

  it("can close only with no failures and every warning acknowledged", () => {
    const checks = warned();
    expect(buildChecklist(checks, []).canClose).toBe(false);
    expect(buildChecklist(checks, []).openWarnings).toBe(2);

    const acks = checks.filter((c) => c.status === "WARN").map((c) => ack(c.key, c.detail));
    const list = buildChecklist(checks, acks);
    expect(list.openWarnings).toBe(0);
    expect(list.canClose).toBe(true);
  });

  it("does not let an acknowledgement stand once the warning says something else", () => {
    const before = yearEndChecks({ ...clean(), openingAdjustments: 250_00 });
    const a = ack("opening_adjustments_zero", before.find((c) => c.key === "opening_adjustments_zero")!.detail);
    const after = yearEndChecks({ ...clean(), openingAdjustments: 300_00 });
    const list = buildChecklist(after, [a]);
    expect(list.entries.find((e) => e.key === "opening_adjustments_zero")).toMatchObject({ acknowledged: false });
    expect(list.canClose).toBe(false);
  });

  it("never lets an acknowledgement clear a failure", () => {
    const checks = yearEndChecks({ ...clean(), suspense: 1 });
    const list = buildChecklist(checks, [ack("suspense_zero", checks.find((c) => c.key === "suspense_zero")!.detail)]);
    expect(list.failures).toBe(1);
    expect(list.canClose).toBe(false);
  });
});

describe("addMonthsKey", () => {
  it("clamps to the end of a shorter month", () => {
    expect(addMonthsKey("2027-11-30", 3)).toBe("2028-02-29");
    expect(addMonthsKey("2027-08-31", 3)).toBe("2027-11-30");
    expect(addMonthsKey("2027-07-31", 3)).toBe("2027-10-31");
  });
});

describe("yearsToList", () => {
  const next = (y: { start: string; end: string }) => ({
    start: `${Number(y.start.slice(0, 4)) + 1}${y.start.slice(4)}`,
    end: `${Number(y.end.slice(0, 4)) + 1}${y.end.slice(4)}`,
  });
  const fy = (endYear: number) => ({ start: `${endYear - 1}-11-01`, end: `${endYear}-10-31` });

  it("lists from the first year with entries to the current one, newest first", () => {
    expect(yearsToList(fy(2026), fy(2028), next, null)).toEqual([fy(2028), fy(2027), fy(2026)]);
  });

  it("leaves out years that ended at or before the switchover", () => {
    expect(yearsToList(fy(2026), fy(2027), next, "2026-10-31")).toEqual([fy(2027)]);
  });

  it("lists just the current year when nothing is posted", () => {
    expect(yearsToList(null, fy(2027), next, null)).toEqual([fy(2027)]);
  });
});
