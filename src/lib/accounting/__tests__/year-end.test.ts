import { describe, it, expect } from "vitest";
import {
  addMonthsKey,
  buildChecklist,
  yearEndChecks,
  yearsToList,
  type CheckKey,
  type YearEndFacts,
} from "@/lib/accounting/year-end";

/** A year that is ready to close: every check passes. */
const clean = (): YearEndFacts => ({
  year: { start: "2026-11-01", end: "2027-10-31" },
  today: "2027-11-15",
  trialBalance: { balanced: true, totalDebit: 123_45, totalCredit: 123_45 },
  bankAccounts: [{ id: "b1", name: "Current", status: "AGREES", difference: 0, notInBooks: 0, lastLineDate: "2027-10-31" }],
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
    ]);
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
