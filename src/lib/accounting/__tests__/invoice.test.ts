import { describe, it, expect } from "vitest";
import { AccountingError } from "@/lib/accounting/errors";
import {
  assertTransition,
  canTransition,
  formatInvoiceNumber,
  invoicePostingLines,
  isEditable,
  priceInvoice,
  validateInvoice,
  type InvoiceLineInput,
} from "@/lib/accounting/invoice";
import { toMilli } from "@/lib/accounting/sales";
import { toPence } from "@/lib/money";

function line(overrides: Partial<InvoiceLineInput> = {}): InvoiceLineInput {
  return {
    name: "BI Consultation",
    unit: "day",
    quantity: toMilli("0.5"),
    unitPrice: toPence("500.00"),
    ...overrides,
  };
}

describe("formatInvoiceNumber", () => {
  it("pads to the configured width", () => {
    expect(formatInvoiceNumber("INV", 1, 3)).toBe("INV001");
    expect(formatInvoiceNumber("INV", 24, 3)).toBe("INV024");
  });

  it("grows past the padding rather than wrapping", () => {
    expect(formatInvoiceNumber("INV", 1000, 3)).toBe("INV1000");
  });

  it("takes any configured prefix, including none", () => {
    expect(formatInvoiceNumber("SMV-", 7, 4)).toBe("SMV-0007");
    expect(formatInvoiceNumber("", 7, 3)).toBe("007");
  });

  it.each([0, -1, 1.5])("refuses %j as a sequence", (n) => {
    expect(() => formatInvoiceNumber("INV", n, 3)).toThrow(AccountingError);
  });
});

describe("priceInvoice", () => {
  it("prices INV023 exactly: 0.5 days at £500.00", () => {
    const priced = priceInvoice([line()]);
    expect(priced.lines[0].amount).toBe(25_000);
    expect(priced.subtotal).toBe(25_000);
    // No VAT code, no VAT: the total is the subtotal.
    expect(priced.vatTotal).toBe(0);
    expect(priced.total).toBe(25_000);
  });

  it("adds lines in pence, not floats", () => {
    const priced = priceInvoice([
      line({ quantity: toMilli("1"), unitPrice: toPence("0.10") }),
      line({ quantity: toMilli("1"), unitPrice: toPence("0.20") }),
    ]);
    expect(priced.total).toBe(30);
  });

  it("is zero for no lines", () => {
    expect(priceInvoice([]).total).toBe(0);
  });
});

describe("validateInvoice", () => {
  it("accepts a normal line", () => {
    expect(validateInvoice({ lines: [line()] }, "approve", "invoice", false)).toEqual([]);
  });

  it("refuses a nameless or unitless line, naming the line", () => {
    const problems = validateInvoice({ lines: [line(), line({ name: "  " })] }, "draft", "invoice", false);
    expect(problems).toEqual([{ code: "LINE_NAME", message: expect.any(String), line: 2 }]);
  });

  it("refuses a zero or negative quantity — that is a credit note", () => {
    expect(validateInvoice({ lines: [line({ quantity: 0 })] }, "draft", "invoice", false)[0].code).toBe("LINE_QUANTITY");
    expect(validateInvoice({ lines: [line({ quantity: toMilli("-1") })] }, "draft", "invoice", false)[0].code).toBe(
      "LINE_QUANTITY"
    );
  });

  it("lets a draft have no lines, but not an approval", () => {
    expect(validateInvoice({ lines: [] }, "draft", "invoice", false)).toEqual([]);
    expect(validateInvoice({ lines: [] }, "approve", "invoice", false).map((p) => p.code)).toContain("NO_LINES");
  });

  it("refuses to approve an invoice for nothing", () => {
    const problems = validateInvoice({ lines: [line({ unitPrice: 0 })] }, "approve", "invoice", false);
    expect(problems.map((p) => p.code)).toContain("ZERO_TOTAL");
  });
});

describe("status transitions", () => {
  it("only a draft is editable", () => {
    expect(isEditable("DRAFT")).toBe(true);
    for (const status of ["APPROVED", "SENT", "PART_PAID", "PAID", "VOID"] as const) {
      expect(isEditable(status)).toBe(false);
    }
  });

  it("follows draft → approved → sent → paid", () => {
    expect(canTransition("DRAFT", "APPROVED")).toBe(true);
    expect(canTransition("APPROVED", "SENT")).toBe(true);
    expect(canTransition("SENT", "PART_PAID")).toBe(true);
    expect(canTransition("PART_PAID", "PAID")).toBe(true);
  });

  it("cannot go backwards or skip to sent from a draft", () => {
    expect(canTransition("DRAFT", "SENT")).toBe(false);
    expect(canTransition("SENT", "APPROVED")).toBe(false);
    expect(canTransition("PAID", "VOID")).toBe(false);
  });

  it("can be voided until it is paid", () => {
    expect(canTransition("DRAFT", "VOID")).toBe(true);
    expect(canTransition("APPROVED", "VOID")).toBe(true);
    expect(canTransition("VOID", "APPROVED")).toBe(false);
  });

  it("explains a refused move", () => {
    expect(() => assertTransition("PAID", "VOID")).toThrow(/final/);
    expect(() => assertTransition("DRAFT", "SENT")).toThrow(/draft invoice cannot become sent/i);
  });
});

describe("invoicePostingLines", () => {
  const accounts = { debtors: "acc-1100", defaultIncome: "acc-4000", vat: "acc-2200" };
  const OTHER = "acc-4100";
  const net = (amount: number, incomeAccountId: string | null = null) => ({
    amount,
    vatAmount: 0,
    vatCode: null,
    incomeAccountId,
  });

  it("debits debtors the total and credits sales", () => {
    expect(invoicePostingLines([net(25_000)], accounts)).toEqual([
      { accountId: accounts.debtors, debit: 25_000, credit: 0, vatCode: null },
      { accountId: accounts.defaultIncome, debit: 0, credit: 25_000, vatCode: null },
    ]);
  });

  it("sums lines that share an income account", () => {
    expect(invoicePostingLines([net(25_000), net(10_000), net(5_000, OTHER)], accounts)).toEqual([
      { accountId: accounts.debtors, debit: 40_000, credit: 0, vatCode: null },
      { accountId: accounts.defaultIncome, debit: 0, credit: 35_000, vatCode: null },
      { accountId: OTHER, debit: 0, credit: 5_000, vatCode: null },
    ]);
  });

  it("credits VAT to the VAT account and keeps each code on its lines", () => {
    const lines = invoicePostingLines(
      [
        { amount: 10_000, vatAmount: 2_000, vatCode: "S20", incomeAccountId: null },
        { amount: 5_000, vatAmount: 1_000, vatCode: "S20", incomeAccountId: null },
        { amount: 2_000, vatAmount: 100, vatCode: "R5", incomeAccountId: null },
        { amount: 1_000, vatAmount: 0, vatCode: "Z0", incomeAccountId: null },
      ],
      accounts
    );
    expect(lines).toEqual([
      { accountId: accounts.debtors, debit: 21_100, credit: 0, vatCode: null },
      { accountId: accounts.defaultIncome, debit: 0, credit: 15_000, vatCode: "S20" },
      { accountId: accounts.defaultIncome, debit: 0, credit: 2_000, vatCode: "R5" },
      { accountId: accounts.defaultIncome, debit: 0, credit: 1_000, vatCode: "Z0" },
      { accountId: accounts.vat, debit: 0, credit: 3_000, vatCode: "S20" },
      { accountId: accounts.vat, debit: 0, credit: 100, vatCode: "R5" },
    ]);
  });

  it("posts no VAT line under the domestic reverse charge", () => {
    const lines = invoicePostingLines(
      [{ amount: 10_000, vatAmount: 0, vatCode: "DRC20S", incomeAccountId: null }],
      accounts
    );
    expect(lines.map((l) => l.accountId)).toEqual([accounts.debtors, accounts.defaultIncome]);
    expect(lines[1].vatCode).toBe("DRC20S");
  });

  it("balances whatever the split", () => {
    const lines = invoicePostingLines(
      [
        { amount: 3_333, vatAmount: 667, vatCode: "S20", incomeAccountId: OTHER },
        net(6_667),
      ],
      accounts
    );
    const debit = lines.reduce((s, l) => s + l.debit, 0);
    const credit = lines.reduce((s, l) => s + l.credit, 0);
    expect(debit).toBe(credit);
    expect(debit).toBe(10_667);
  });
});
