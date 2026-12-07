import { describe, expect, it } from "vitest";
import {
  RECEIPT_REMOVAL_WINDOW_MS,
  canRemoveReceipt,
  cleanWaiverReason,
  journalMissingReceipt,
  lineNeedsReceipt,
  receiptRefusal,
} from "../receipts";

const expense = { code: "6400", type: "EXPENSE" };
const card = { code: "2050", type: "LIABILITY" };
const bank = { code: "1200", type: "ASSET" };

describe("lineNeedsReceipt", () => {
  it("wants proof for a debit to an expense or an asset bought", () => {
    expect(lineNeedsReceipt({ debit: 1200, account: expense })).toBe(true);
    expect(lineNeedsReceipt({ debit: 99900, account: { code: "1000", type: "ASSET" } })).toBe(true);
    expect(lineNeedsReceipt({ debit: 5000, account: { code: "1150", type: "ASSET" } })).toBe(true);
  });

  it("does not for credits, banks, debtors, cards or VAT", () => {
    expect(lineNeedsReceipt({ debit: 0, account: expense })).toBe(false);
    expect(lineNeedsReceipt({ debit: 1000, account: bank })).toBe(false);
    expect(lineNeedsReceipt({ debit: 1000, account: { code: "1100", type: "ASSET" } })).toBe(false);
    expect(lineNeedsReceipt({ debit: 1000, account: card })).toBe(false);
    expect(lineNeedsReceipt({ debit: 200, account: { code: "2200", type: "LIABILITY" } })).toBe(false);
  });
});

describe("receiptRefusal", () => {
  it("accepts manual and statement journals", () => {
    expect(receiptRefusal({ sourceType: "MANUAL", document: null })).toBeNull();
    expect(receiptRefusal({ sourceType: "SYSTEM", document: null })).toBeNull();
  });

  it("refuses reversals and points a bill's journal at the bill", () => {
    expect(receiptRefusal({ sourceType: "REVERSAL", document: null })).toMatch(/reversal/);
    expect(receiptRefusal({ sourceType: "SYSTEM", document: "bill" })).toMatch(/attach the document to the bill/);
    expect(receiptRefusal({ sourceType: "SYSTEM", document: "invoice" })).toMatch(/invoice/);
  });
});

describe("journalMissingReceipt", () => {
  const purchase = {
    status: "POSTED",
    sourceType: "SYSTEM",
    reversed: false,
    waived: false,
    receipts: 0,
    document: null,
    lines: [
      { debit: 1499, account: expense },
      { debit: 0, account: card },
    ],
  };

  it("flags posted spending with nothing attached", () => {
    expect(journalMissingReceipt(purchase)).toBe(true);
  });

  it("is satisfied by a receipt or a reason", () => {
    expect(journalMissingReceipt({ ...purchase, receipts: 1 })).toBe(false);
    expect(journalMissingReceipt({ ...purchase, waived: true })).toBe(false);
  });

  it("ignores drafts, reversed journals, reversals and opening balances", () => {
    expect(journalMissingReceipt({ ...purchase, status: "DRAFT" })).toBe(false);
    expect(journalMissingReceipt({ ...purchase, reversed: true })).toBe(false);
    expect(journalMissingReceipt({ ...purchase, sourceType: "REVERSAL" })).toBe(false);
    expect(journalMissingReceipt({ ...purchase, sourceType: "OPENING_BALANCE" })).toBe(false);
  });

  it("ignores journals that spend nothing", () => {
    expect(
      journalMissingReceipt({ ...purchase, lines: [{ debit: 5000, account: card }, { debit: 0, account: bank }] })
    ).toBe(false);
  });

  it("looks at the bill's attachments for a bill's journal", () => {
    expect(journalMissingReceipt({ ...purchase, document: "bill", billAttachments: 0 })).toBe(true);
    expect(journalMissingReceipt({ ...purchase, document: "bill", billAttachments: 2 })).toBe(false);
    expect(journalMissingReceipt({ ...purchase, document: "supplier payment" })).toBe(false);
  });
});

describe("canRemoveReceipt", () => {
  const now = new Date("2026-12-07T12:00:00Z");
  const mine = { uploadedById: "u1", createdAt: new Date(now.getTime() - 60_000) };

  it("lets anyone remove from a draft", () => {
    expect(canRemoveReceipt(mine, "DRAFT", "someone-else", now)).toBe(true);
  });

  it("lets the uploader remove their own file within 24 hours of a posted journal", () => {
    expect(canRemoveReceipt(mine, "POSTED", "u1", now)).toBe(true);
    expect(canRemoveReceipt(mine, "POSTED", "u2", now)).toBe(false);
    expect(canRemoveReceipt(mine, "POSTED", null, now)).toBe(false);
  });

  it("keeps it as evidence after 24 hours", () => {
    const old = { uploadedById: "u1", createdAt: new Date(now.getTime() - RECEIPT_REMOVAL_WINDOW_MS) };
    expect(canRemoveReceipt(old, "POSTED", "u1", now)).toBe(false);
  });
});

describe("cleanWaiverReason", () => {
  it("collapses spaces and refuses empty or long reasons", () => {
    expect(cleanWaiverReason("  Bank   charge ")).toBe("Bank charge");
    expect(cleanWaiverReason("   ")).toBeNull();
    expect(cleanWaiverReason("x".repeat(301))).toBeNull();
  });
});
