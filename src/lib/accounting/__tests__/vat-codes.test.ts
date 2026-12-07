import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import {
  VAT_CODES,
  chargedRateBp,
  lineVatPence,
  normaliseVatCode,
  notionalVatPence,
  supplierVatProblem,
  vatCode,
  vatCodeProblem,
  vatCodesFor,
  vatRegistrationProblems,
  vatTotalsByCode,
} from "@/lib/accounting/vat-codes";
import { priceInvoice, validateInvoice } from "@/lib/accounting/invoice";
import { priceBill, validateBill } from "@/lib/accounting/bill";

describe("VAT_CODES", () => {
  it("has unique codes that fit the column and are usable somewhere", () => {
    const codes = VAT_CODES.map((c) => c.code);
    expect(new Set(codes).size).toBe(codes.length);
    for (const c of VAT_CODES) {
      expect(c.code.length).toBeLessThanOrEqual(20);
      expect(c.sales ?? c.purchases, c.code).toBeDefined();
    }
  });

  it("puts the standard rate in the boxes HMRC expects", () => {
    expect(vatCode("S20")).toMatchObject({
      rateBp: 2000,
      sales: { netBoxes: [6], vatBoxes: [1] },
      purchases: { netBoxes: [7], vatBoxes: [4] },
    });
  });

  it("accounts for reverse-charge VAT on both sides of the return at once", () => {
    for (const c of VAT_CODES.filter((c) => c.reverseCharge && c.purchases)) {
      expect(c.purchases!.vatBoxes, c.code).toEqual([1, 4]);
    }
    // Services from abroad also count as a supply.
    expect(vatCode("RC20")!.purchases!.netBoxes).toEqual([6, 7]);
    // The seller under the domestic reverse charge declares only the net.
    expect(vatCode("DRC20S")!.sales).toEqual({ netBoxes: [6], vatBoxes: [] });
  });

  it("splits codes by side", () => {
    const sales = vatCodesFor("sales").map((c) => c.code);
    const purchases = vatCodesFor("purchases").map((c) => c.code);
    expect(sales).toContain("DRC20S");
    expect(sales).not.toContain("RC20");
    expect(purchases).toContain("PVA20");
    expect(purchases).not.toContain("DRC20S");
  });

  it("matches the CHECK constraints in the migration", () => {
    const migrationsDir = path.resolve(__dirname, "../../../../prisma/migrations");
    const dir = readdirSync(migrationsDir).find((d) => d.endsWith("_add_vat_codes"));
    expect(dir, "VAT codes migration").toBeDefined();
    const sql = readFileSync(path.join(migrationsDir, dir!, "migration.sql"), "utf8");

    const listFor = (table: string): string[] => {
      const match = sql.match(new RegExp(`"${table}"[\\s\\S]*?IN \\(([^)]*)\\)`));
      expect(match, table).not.toBeNull();
      return match![1].split(",").map((s) => s.trim().replace(/^'|'$/g, ""));
    };
    const sales = vatCodesFor("sales").map((c) => c.code);
    const purchases = vatCodesFor("purchases").map((c) => c.code);

    expect(listFor("invoice_lines")).toEqual(sales);
    expect(listFor("credit_note_lines")).toEqual(sales);
    expect(listFor("bill_lines")).toEqual(purchases);
    expect(listFor("journal_lines")).toEqual(VAT_CODES.map((c) => c.code));
  });
});

describe("vatCodeProblem", () => {
  it("allows no code and known codes on their side", () => {
    expect(vatCodeProblem(null, "sales")).toBeNull();
    expect(vatCodeProblem("S20", "sales")).toBeNull();
    expect(vatCodeProblem("PVA20", "purchases")).toBeNull();
  });

  it("refuses unknown codes and codes from the other side", () => {
    expect(vatCodeProblem("T1", "sales")).toMatch(/not a VAT code/);
    expect(vatCodeProblem("s20", "sales")).toMatch(/not a VAT code/);
    expect(vatCodeProblem("RC20", "sales")).toMatch(/purchases only/);
    expect(vatCodeProblem("DRC20S", "purchases")).toMatch(/sales only/);
  });
});

describe("normaliseVatCode", () => {
  it("turns blank into null and trims", () => {
    expect(normaliseVatCode(undefined)).toBeNull();
    expect(normaliseVatCode("  ")).toBeNull();
    expect(normaliseVatCode(" S20 ")).toBe("S20");
  });
});

describe("document validation", () => {
  const invoiceLine = { name: "Consulting", unit: "day", quantity: 1000, unitPrice: 50000 };
  const billLine = { description: "Hosting", quantity: 1000, unitPrice: 2000 };

  it("names the invoice line carrying a bad code", () => {
    const problems = validateInvoice(
      { lines: [{ ...invoiceLine, vatCode: "S20" }, { ...invoiceLine, vatCode: "PVA20" }] },
      "draft",
      "invoice",
      true
    );
    expect(problems).toEqual([expect.objectContaining({ code: "LINE_VAT_CODE", line: 2 })]);
  });

  it("names the bill line carrying a bad code", () => {
    const problems = validateBill({ lines: [{ ...billLine, vatCode: "DRC20S" }] }, "draft", true);
    expect(problems).toEqual([expect.objectContaining({ code: "LINE_VAT_CODE", line: 1 })]);
  });
});

describe("lineVatPence", () => {
  it("charges the rate on the net, to the penny", () => {
    expect(lineVatPence(10_000, "S20")).toBe(2_000);
    expect(lineVatPence(10_000, "R5")).toBe(500);
  });

  it("rounds half away from zero, as Postgres round() does", () => {
    // £0.025 VAT on 12.5p → 3p; £0.0249… on 12.4p → 2p.
    expect(lineVatPence(1_250, "S20")).toBe(250);
    expect(lineVatPence(13, "S20")).toBe(3); // 2.6p
    expect(lineVatPence(12, "S20")).toBe(2); // 2.4p
    expect(lineVatPence(10, "R5")).toBe(1); // 0.5p
    expect(lineVatPence(9, "R5")).toBe(0); // 0.45p
    expect(lineVatPence(-10, "R5")).toBe(-1);
  });

  it("charges nothing with no code, a zero or exempt code, or under the reverse charge", () => {
    for (const code of [null, undefined, "Z0", "EX", "OS", "DRC20S", "DRC20", "RC20", "PVA20", "PVA5", "NOPE"]) {
      expect(lineVatPence(10_000, code), String(code)).toBe(0);
    }
  });

  it("stays exact for the largest amount a column holds", () => {
    // Decimal(14,2) tops out just under £1tn (99,999,999,999,999p); × 2000
    // is past Number.MAX_SAFE_INTEGER, so a float would lose the last digit.
    expect(lineVatPence(99_999_999_999_997, "S20")).toBe(19_999_999_999_999); // …999.4
    expect(lineVatPence(99_999_999_999_999, "S20")).toBe(20_000_000_000_000); // …999.8
  });
});

describe("notionalVatPence", () => {
  it("is the VAT the reverse charge leaves the buyer to declare", () => {
    expect(notionalVatPence(10_000, "DRC20S")).toBe(2_000);
    expect(notionalVatPence(10_000, "PVA5")).toBe(500);
    expect(notionalVatPence(10_000, "S20")).toBe(2_000);
    expect(notionalVatPence(10_000, "EX")).toBe(0);
    expect(notionalVatPence(10_000, null)).toBe(0);
  });
});

describe("supplierVatProblem", () => {
  it("accepts our figure or the supplier's within a penny", () => {
    expect(supplierVatProblem(1_013, "S20", 203)).toBeNull(); // ours: 202.6 → 203
    expect(supplierVatProblem(1_013, "S20", 202)).toBeNull();
    expect(supplierVatProblem(1_013, "S20", 204)).toBeNull();
    expect(supplierVatProblem(1_013, "S20", 205)).toMatch(/penny/);
  });

  it("insists on none where the code charges none", () => {
    expect(supplierVatProblem(1_000, "Z0", 0)).toBeNull();
    expect(supplierVatProblem(1_000, "Z0", 1)).toMatch(/no VAT/);
    expect(supplierVatProblem(1_000, "RC20", 200)).toMatch(/no VAT/);
    expect(supplierVatProblem(1_000, null, 1)).toMatch(/no VAT/);
    expect(supplierVatProblem(1_000, "S20", -1)).toMatch(/negative/);
  });
});

describe("pricing with VAT", () => {
  const invoiceLine = { name: "Consulting", unit: "day", quantity: 1000, unitPrice: 50000 };

  it("adds line VAT to the invoice total", () => {
    const priced = priceInvoice([
      { ...invoiceLine, vatCode: "S20" },
      { ...invoiceLine, quantity: 500, vatCode: "R5" },
      { ...invoiceLine, vatCode: "DRC20S" },
    ]);
    expect(priced.lines.map((l) => l.vatAmount)).toEqual([10_000, 1_250, 0]);
    expect(priced.subtotal).toBe(125_000);
    expect(priced.vatTotal).toBe(11_250);
    expect(priced.total).toBe(136_250);
  });

  it("takes the supplier's VAT on a bill line when given", () => {
    const priced = priceBill([
      { description: "Hosting", quantity: 1000, unitPrice: 1_013, vatCode: "S20" },
      { description: "Domain", quantity: 1000, unitPrice: 1_013, vatCode: "S20", vatAmount: 202 },
    ]);
    expect(priced.lines.map((l) => l.vatAmount)).toEqual([203, 202]);
    expect(priced.total).toBe(2_026 + 405);
  });

  it("refuses a supplier's VAT that is more than rounding", () => {
    const problems = validateBill(
      { lines: [{ description: "Hosting", quantity: 1000, unitPrice: 1_000, vatCode: "S20", vatAmount: 250 }] },
      "draft",
      true
    );
    expect(problems).toEqual([expect.objectContaining({ code: "LINE_VAT_AMOUNT", line: 1 })]);
  });

  it("totals net and VAT per code for the totals block", () => {
    const priced = priceInvoice([
      { ...invoiceLine, vatCode: "R5" },
      { ...invoiceLine, vatCode: "S20" },
      { ...invoiceLine, vatCode: "S20" },
      { ...invoiceLine, vatCode: null },
    ]);
    expect(vatTotalsByCode(priced.lines)).toEqual([
      expect.objectContaining({ code: "S20", net: 100_000, vat: 20_000 }),
      expect.objectContaining({ code: "R5", net: 50_000, vat: 2_500 }),
    ]);
  });
});

describe("VAT registration", () => {
  const lines = [{ vatCode: "S20" }, { vatCode: null }];

  it("refuses codes, in any mode, before registration", () => {
    expect(vatRegistrationProblems(lines, "draft", false)).toEqual([
      expect.objectContaining({ code: "VAT_NOT_REGISTERED", line: 1 }),
    ]);
  });

  it("needs a code on every line to approve once registered, but not on a draft", () => {
    expect(vatRegistrationProblems(lines, "draft", true)).toEqual([]);
    expect(vatRegistrationProblems(lines, "approve", true)).toEqual([
      expect.objectContaining({ code: "LINE_VAT_CODE", line: 2 }),
    ]);
  });

  it("is applied by the document rules", () => {
    const invoiceLine = { name: "Consulting", unit: "day", quantity: 1000, unitPrice: 50000 };
    expect(
      validateInvoice({ lines: [{ ...invoiceLine, vatCode: "S20" }] }, "draft", "invoice", false).map((p) => p.code)
    ).toEqual(["VAT_NOT_REGISTERED"]);
    expect(
      validateBill({ lines: [{ description: "Hosting", quantity: 1000, unitPrice: 1 }] }, "approve", true).map(
        (p) => p.code
      )
    ).toEqual(["LINE_ACCOUNT", "LINE_VAT_CODE"]);
  });
});

describe("the VAT amounts migration", () => {
  const migrationsDir = path.resolve(__dirname, "../../../../prisma/migrations");
  const dir = readdirSync(migrationsDir).find((d) => d.endsWith("_add_vat_amounts"));
  const sql = dir ? readFileSync(path.join(migrationsDir, dir, "migration.sql"), "utf8") : "";

  it("charges the same rates as chargedRateBp", () => {
    expect(dir, "VAT amounts migration").toBeDefined();
    const fn = sql.match(/FUNCTION "vat_charged_rate"[\s\S]*?\$\$([\s\S]*?)\$\$/);
    expect(fn).not.toBeNull();
    const rates = new Map(
      [...fn![1].matchAll(/WHEN '([^']+)' THEN ([0-9.]+)/g)].map((m) => [m[1], Math.round(Number(m[2]) * 10000)])
    );
    expect(fn![1]).toMatch(/ELSE 0\b/);
    for (const c of VAT_CODES) {
      expect(rates.get(c.code) ?? 0, c.code).toBe(chargedRateBp(c.code));
    }
  });

  it("checks every line table and every document total", () => {
    for (const table of ["invoice_lines", "credit_note_lines", "bill_lines"]) {
      expect(sql).toContain(`"${table}_vat_amount_check"`);
    }
    for (const table of ["invoices", "credit_notes", "bills"]) {
      expect(sql).toMatch(new RegExp(`"${table}_total_check" CHECK \\("vatTotal" >= 0 AND "total" = "subtotal" \\+ "vatTotal"\\)`));
    }
  });
});
