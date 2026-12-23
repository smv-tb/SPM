import { describe, it, expect } from "vitest";
import { accountNumberProblem } from "@/lib/accounting/account-details";
import { bankAccountCreateSchema } from "@/schemas/books";

const ledgerAccountId = "3f0c4f0e-6f0a-4c39-9b57-0f3f5a0d7a11";
const errors = (input: object) => {
  const result = bankAccountCreateSchema.safeParse({ name: "Account", ledgerAccountId, ...input });
  return result.success ? {} : result.error.flatten().fieldErrors;
};

describe("accountNumberProblem", () => {
  it("follows each currency's own shape", () => {
    expect(accountNumberProblem("GBP", " 12345678 ")).toBeNull();
    expect(accountNumberProblem("GBP", "0123456789")).toContain("eight digits");
    expect(accountNumberProblem("NGN", "0123456789")).toBeNull();
    expect(accountNumberProblem("NGN", "12345678")).toContain("ten digits");
    expect(accountNumberProblem("EUR", "DE89 3704 0044 0532 0130 00")).toBeNull();
    expect(accountNumberProblem("USD", "12-34")).not.toBeNull();
    expect(accountNumberProblem("NGN", undefined)).not.toBeNull();
  });
});

describe("bankAccountCreateSchema", () => {
  it("still takes a UK account without a currency", () => {
    expect(errors({ sortCode: "30-99-50", accountNumber: "12345678" })).toEqual({});
    expect(errors({ accountNumber: "1234" })).toMatchObject({ sortCode: expect.anything(), accountNumber: expect.anything() });
    expect(errors({ sortCode: "309950", accountNumber: "12345678", bankName: "A bank" })).toHaveProperty("bankName");
  });

  it("asks a foreign account for its bank, not a sort code", () => {
    const naira = { currency: "NGN", bankName: "Example Bank", accountNumber: "0123456789" };
    expect(errors(naira)).toEqual({});
    expect(errors({ ...naira, bankName: undefined })).toHaveProperty("bankName");
    expect(errors({ ...naira, sortCode: "309950" })).toHaveProperty("sortCode");
    expect(errors({ ...naira, currency: "JPY" })).toHaveProperty("currency");
  });

  it("keeps cards in sterling", () => {
    expect(errors({ kind: "CREDIT_CARD", cardLastFour: "1234" })).toEqual({});
    expect(errors({ kind: "CREDIT_CARD", cardLastFour: "1234", currency: "USD" })).toHaveProperty("currency");
  });
});
