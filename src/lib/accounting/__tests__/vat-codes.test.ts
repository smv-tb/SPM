import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import {
  VAT_CODES,
  normaliseVatCode,
  vatCode,
  vatCodeProblem,
  vatCodesFor,
} from "@/lib/accounting/vat-codes";
import { validateInvoice } from "@/lib/accounting/invoice";
import { validateBill } from "@/lib/accounting/bill";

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
      "draft"
    );
    expect(problems).toEqual([expect.objectContaining({ code: "LINE_VAT_CODE", line: 2 })]);
  });

  it("names the bill line carrying a bad code", () => {
    const problems = validateBill({ lines: [{ ...billLine, vatCode: "DRC20S" }] }, "draft");
    expect(problems).toEqual([expect.objectContaining({ code: "LINE_VAT_CODE", line: 1 })]);
  });
});
