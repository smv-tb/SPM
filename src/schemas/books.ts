import { z } from "zod";
import { ACCOUNT_TYPES } from "@/lib/accounting/chart";
import { accountNumberProblem } from "@/lib/accounting/account-details";
import { DOCUMENT_KINDS, MAX_LOAN_TERMS, MONEY_KINDS, RELATIONSHIPS } from "@/lib/accounting/connected-company";
import { BASE_CURRENCY, FOREIGN_CURRENCIES } from "@/lib/currency";
import {
  AMOUNT_SIGNS,
  DATE_FORMATS,
  DELIMITERS,
  HEADING_SEARCH_ROWS,
  NUMBER_FORMATS,
  STATEMENT_FIELDS,
} from "@/lib/accounting/statement-import";
import { partialUpdate } from "./_helpers";

/**
 * Request shapes for the books API.
 *
 * Amounts stay as the caller wrote them here (string or number, in pounds) and
 * are converted to integer pence by `toLineDrafts` — one place that knows how
 * money is parsed, rather than a `z.coerce.number()` that would quietly turn
 * "1.005" into a float.
 */

const dateOnly = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Dates must be YYYY-MM-DD");

const amount = z.union([z.string(), z.number()]);

export const AccountTypeEnum = z.enum(ACCOUNT_TYPES);

export const accountCreateSchema = z.object({
  code: z.string().regex(/^\d{4}$/, "Account codes are four digits"),
  name: z.string().min(1, "Name is required").max(120),
  type: AccountTypeEnum,
  description: z.string().max(500).nullable().optional(),
});

export const accountUpdateSchema = z
  .object({
    code: z.string().regex(/^\d{4}$/, "Account codes are four digits").optional(),
    name: z.string().min(1, "Name is required").max(120).optional(),
    type: AccountTypeEnum.optional(),
    description: z.string().max(500).nullable().optional(),
    isArchived: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "Nothing to update");

export const ForeignCurrencyEnum = z.enum(FOREIGN_CURRENCIES);

export const journalLineSchema = z.object({
  accountId: z.string().uuid("Invalid account"),
  /** Always sterling, on a foreign line too. */
  debit: amount.nullable().optional(),
  credit: amount.nullable().optional(),
  /** What the line was in the currency it moved in: all three, or none. */
  currency: ForeignCurrencyEnum.nullable().optional(),
  /** Unsigned: the side comes from debit or credit. */
  currencyAmount: amount.nullable().optional(),
  /** Foreign units per £1. */
  exchangeRate: amount.nullable().optional(),
  description: z.string().max(300).nullable().optional(),
  // Tracking dimensions are not UUID-validated: legacy phases and projects
  // carry slug-style ids from the ODS migration (same reasoning as funding).
  projectId: z.string().min(1).nullable().optional(),
  phaseId: z.string().min(1).nullable().optional(),
  milestoneId: z.string().min(1).nullable().optional(),
  /** The connected company it was with; needed on the accounts kept company by company. */
  connectedCompanyId: z.string().uuid("Invalid company").nullable().optional(),
});

export const journalSchema = z.object({
  date: dateOnly,
  memo: z.string().min(1, "A description is required").max(300),
  reference: z.string().max(100).nullable().optional(),
  lines: z.array(journalLineSchema).min(1, "Add at least one line").max(200),
  /** Post immediately rather than leaving a draft. */
  post: z.boolean().default(false),
  /**
   * An accrual or prepayment: dated a year end and reversed the next day when
   * posted. Left out on an update, the draft stays as it was.
   */
  autoReverse: z.boolean().optional(),
});

/**
 * A company cost someone paid with their own money: owed back to them through
 * the director's loan account. Sterling needs no rate; anything else needs the
 * rate and where it came from.
 */
export const personalCostSchema = z
  .object({
    date: dateOnly,
    accountId: z.string().uuid("Choose what the money was spent on"),
    currency: z.enum([BASE_CURRENCY, ...FOREIGN_CURRENCIES]).default(BASE_CURRENCY),
    /** In `currency`, as written. */
    amount,
    exchangeRate: amount.nullable().optional(),
    rateSource: z.string().trim().max(100).nullable().optional(),
    description: z.string().trim().min(1, "Say what it was for").max(300),
    reference: z.string().max(100).nullable().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.currency === BASE_CURRENCY) return;
    if (v.exchangeRate == null || String(v.exchangeRate).trim() === "") {
      ctx.addIssue({ code: "custom", path: ["exchangeRate"], message: "Give the exchange rate" });
    }
    if (!v.rateSource) {
      ctx.addIssue({ code: "custom", path: ["rateSource"], message: "Say where the exchange rate came from" });
    }
  });

export const exchangeRateQuerySchema = z.object({ currency: ForeignCurrencyEnum, date: dateOnly });

/** Balances in other currencies restated at a day's closing rates: one rate for each currency held. */
export const revaluationSchema = z.object({
  date: dateOnly,
  rates: z
    .array(
      z.object({
        currency: ForeignCurrencyEnum,
        exchangeRate: amount,
        rateSource: z.string().trim().min(1, "Say where the exchange rate came from").max(100),
      })
    )
    .min(1, "Give the closing rate")
    .max(FOREIGN_CURRENCIES.length)
    .refine((rates) => new Set(rates.map((r) => r.currency)).size === rates.length, "Give one rate for each currency"),
});

export const journalReverseSchema = z.object({
  date: dateOnly,
  memo: z.string().max(300).nullable().optional(),
});

export const companySettingsSchema = z
  .object({
    legalName: z.string().max(200).optional(),
    companyNumber: z.string().max(20).nullable().optional(),
    vatNumber: z.string().max(20).nullable().optional(),
    vatRegistered: z.boolean().optional(),
    baseCurrency: z.string().length(3, "Use a 3-letter currency code").optional(),
    yearStartMonth: z.number().int().min(1).max(12).optional(),
    // Capped at 28 so the financial year starts on a day that exists every year.
    yearStartDay: z.number().int().min(1).max(28).optional(),
    invoicePrefix: z.string().regex(/^[A-Z0-9-]{0,10}$/, "Use capitals, digits or -").optional(),
    nextInvoiceNumber: z.number().int().min(1).optional(),
    invoiceNumberPad: z.number().int().min(1).max(10).optional(),
    creditNotePrefix: z.string().regex(/^[A-Z0-9-]{0,10}$/, "Use capitals, digits or -").optional(),
    nextCreditNoteNumber: z.number().int().min(1).optional(),
    registeredAddress: z.string().max(600).nullable().optional(),
    placeOfRegistration: z.string().max(100).nullable().optional(),
    bankAccountName: z.string().max(120).nullable().optional(),
    bankSortCode: z.string().max(10).nullable().optional(),
    bankAccountNumber: z.string().max(20).nullable().optional(),
    requireSecondApprover: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "Nothing to update");

export const ContactTypeEnum = z.enum(["CUSTOMER", "SUPPLIER", "BOTH"]);

// Addresses are free text: a UK address, a French one and a "care of" line do
// not share a set of fields worth enforcing.
const address = z.string().max(600).nullable().optional();
const contactName = z.string().min(1, "A name is required").max(200);
// 0 = due on receipt. The cap is a typo guard; the same range is a CHECK.
const paymentTerms = z.number().int().min(0).max(365, "Terms longer than a year are probably a typo");

export const contactCreateSchema = z.object({
  type: ContactTypeEnum.default("CUSTOMER"),
  name: contactName,
  email: z.string().email("Not a valid email address").max(200).nullable().optional(),
  phone: z.string().max(50).nullable().optional(),
  taxId: z.string().max(40).nullable().optional(),
  billingAddress: address,
  shippingAddress: address,
  paymentTermsDays: paymentTerms.default(0),
  notes: z.string().max(2000).nullable().optional(),
});

export const contactUpdateSchema = z
  .object({
    type: ContactTypeEnum.optional(),
    name: contactName.optional(),
    email: z.string().email("Not a valid email address").max(200).nullable().optional(),
    phone: z.string().max(50).nullable().optional(),
    taxId: z.string().max(40).nullable().optional(),
    billingAddress: address,
    shippingAddress: address,
    paymentTermsDays: paymentTerms.optional(),
    notes: z.string().max(2000).nullable().optional(),
    isArchived: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "Nothing to update");

const productName = z.string().min(1, "A name is required").max(200);
const productUnit = z.string().min(1, "A unit is required").max(30);
// Codes are normalised and validated by `sales.ts`; length is all Zod checks.
const productCode = z.string().min(1, "A code is required").max(24);

export const productCreateSchema = z.object({
  code: productCode,
  name: productName,
  description: z.string().max(1000).nullable().optional(),
  unit: productUnit.default("item"),
  unitPrice: amount.optional(),
  incomeAccountId: z.string().uuid("Invalid account").nullable().optional(),
});

export const productUpdateSchema = z
  .object({
    code: productCode.optional(),
    name: productName.optional(),
    description: z.string().max(1000).nullable().optional(),
    unit: productUnit.optional(),
    unitPrice: amount.optional(),
    incomeAccountId: z.string().uuid("Invalid account").nullable().optional(),
    isArchived: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "Nothing to update");

/** Quantities, like amounts, stay as written until `toInvoiceLines` parses them. */
const quantity = z.union([z.string(), z.number()]);

export const invoiceLineSchema = z.object({
  // Not UUID-validated: the id is a foreign key we never parse, and imported
  // catalogues can carry ids of their own (same reasoning as funding ids).
  productId: z.string().min(1).nullable().optional(),
  code: z.string().max(24).nullable().optional(),
  name: z.string().min(1, "Every line needs a name").max(200),
  description: z.string().max(1000).nullable().optional(),
  unit: productUnit.default("item"),
  quantity,
  unitPrice: amount,
  incomeAccountId: z.string().uuid("Invalid account").nullable().optional(),
  vatCode: z.string().max(20).nullable().optional(),
});

export const invoiceSchema = z.object({
  contactId: z.string().uuid("Choose a customer"),
  issueDate: dateOnly,
  /** Omitted takes the customer's own terms. */
  paymentTermsDays: paymentTerms.optional(),
  reference: z.string().max(100).nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
  // Tracking dimension: legacy project ids are not UUIDs (see journal lines).
  projectId: z.string().min(1).nullable().optional(),
  lines: z.array(invoiceLineSchema).min(1, "Add at least one line").max(200),
  /** Approve immediately rather than leaving a draft. */
  approve: z.boolean().default(false),
});

export const invoiceSendSchema = z.object({
  /** Defaults to today: "sent on" is when it actually went out. */
  sentAt: dateOnly.optional(),
});

export const invoiceVoidSchema = z.object({
  reason: z.string().min(1, "Say why it is being voided").max(300),
});

export const billLineSchema = z.object({
  // Blank is checked by `validateBill`, which can say which line it is.
  description: z.string().max(500),
  quantity: quantity.default("1"),
  unitPrice: amount,
  /** May be empty on a draft; approval needs one. */
  accountId: z.string().uuid("Invalid account").nullable().optional(),
  vatCode: z.string().max(20).nullable().optional(),
  /** The supplier's VAT on this line, when their rounding differs; blank means "work it out". */
  vatAmount: amount.nullable().optional(),
});

export const billSchema = z.object({
  contactId: z.string().uuid("Choose a supplier"),
  /** The supplier's own invoice number. */
  supplierReference: z.string().max(100).nullable().optional(),
  issueDate: dateOnly,
  /** Omitted takes the bill date plus the supplier's usual terms. */
  dueDate: dateOnly.nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
  // Tracking dimension: legacy project ids are not UUIDs (see journal lines).
  projectId: z.string().min(1).nullable().optional(),
  lines: z.array(billLineSchema).min(1, "Add at least one line").max(200),
  /** Approve immediately rather than leaving a draft. */
  approve: z.boolean().default(false),
});

export const creditNoteSchema = z.object({
  contactId: z.string().uuid("Choose a customer"),
  /** The invoice being corrected; null for credit not tied to one. */
  invoiceId: z.string().uuid("Invalid invoice").nullable().optional(),
  issueDate: dateOnly,
  reference: z.string().max(100).nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
  projectId: z.string().min(1).nullable().optional(),
  lines: z.array(invoiceLineSchema).min(1, "Add at least one line").max(200),
  approve: z.boolean().default(false),
});

export const creditAllocationSchema = z.object({
  invoiceId: z.string().uuid("Choose an invoice"),
  /** Pounds, as written. Omitted applies as much as both documents allow. */
  amount: amount.optional(),
  date: dateOnly.optional(),
});

export const paymentSchema = z.object({
  contactId: z.string().uuid("Choose a customer"),
  date: dateOnly,
  /** Pounds, as written; parsed to pence by the route. */
  amount,
  /** A 12xx bank account; omitted means 1200. */
  bankAccountId: z.string().uuid("Invalid account").nullable().optional(),
  reference: z.string().max(100).nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
  /**
   * Money-in statement line this payment is. The line's own date, amount and
   * bank account are used and the line is reconciled in the same step.
   */
  statementLineId: z.string().uuid("Invalid statement line").nullable().optional(),
  /** Invoices to settle, in order; an omitted amount takes what each still owes. */
  allocations: z
    .array(z.object({ invoiceId: z.string().uuid("Invalid invoice"), amount: amount.optional() }))
    .max(50)
    .default([]),
});

export const supplierPaymentSchema = z.object({
  contactId: z.string().uuid("Choose a supplier"),
  date: dateOnly,
  /** Pounds, as written; parsed to pence by the route. */
  amount,
  /** A 12xx bank account or a 20xx company credit card; omitted means 1200. */
  bankAccountId: z.string().uuid("Invalid account").nullable().optional(),
  reference: z.string().max(100).nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
  /**
   * Money-out statement line this payment is. The line's own date, amount and
   * bank account are used and the line is reconciled in the same step.
   */
  statementLineId: z.string().uuid("Invalid statement line").nullable().optional(),
  /** Bills to settle, in order; an omitted amount takes what each still owes. */
  allocations: z
    .array(z.object({ billId: z.string().uuid("Invalid bill"), amount: amount.optional() }))
    .max(50)
    .default([]),
});

export const billAllocationSchema = z.object({
  billId: z.string().uuid("Choose a bill"),
  /** Pounds, as written. Omitted applies as much as the payment and the bill allow. */
  amount: amount.optional(),
  date: dateOnly.optional(),
});

export const refundSchema = z.object({
  source: z.union([
    z.object({ creditNoteId: z.string().uuid("Invalid credit note") }),
    z.object({ paymentId: z.string().uuid("Invalid payment") }),
  ]),
  date: dateOnly,
  /** Omitted refunds everything the source has left. */
  amount: amount.optional(),
  bankAccountId: z.string().uuid("Invalid account").nullable().optional(),
  reference: z.string().max(100).nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
});

const bankDetails = {
  sortCode: z.string().regex(/^\s*\d{2}-?\d{2}-?\d{2}\s*$/, "A sort code is six digits, e.g. 30-99-50"),
  /** Only a length here: what it must look like depends on the account's currency. */
  accountNumber: z.string().max(60),
  bankName: z.string().trim().min(1, "Say which bank the account is with").max(100),
};
/** Four digits exactly, so a whole card number pasted by mistake is refused, not stored. */
const cardLastFour = z.string().regex(/^\s*\d{4}\s*$/, "Give the last four digits of the card, and only those");
const bankAccountBase = {
  name: z.string().min(1, "Give the account a name").max(100),
  ledgerAccountId: z.string().uuid("Choose the ledger account it books to"),
};

/**
 * A bank account (the default when `kind` is omitted) needs a sort code and
 * account number, or when it is kept in another currency the bank's name and
 * its number there; a company credit card needs its last four digits, and takes
 * none of the others.
 */
export const bankAccountCreateSchema = z
  .object({
    ...bankAccountBase,
    kind: z.enum(["BANK", "CREDIT_CARD"]).default("BANK"),
    currency: z.enum([BASE_CURRENCY, ...FOREIGN_CURRENCIES]).default(BASE_CURRENCY),
    bankName: bankDetails.bankName.optional(),
    sortCode: bankDetails.sortCode.optional(),
    accountNumber: bankDetails.accountNumber.optional(),
    cardLastFour: cardLastFour.optional(),
  })
  .superRefine((v, ctx) => {
    const problem = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
    if (v.kind === "CREDIT_CARD") {
      if (v.cardLastFour === undefined) problem("cardLastFour", "Give the last four digits of the card");
      if (v.sortCode !== undefined) problem("sortCode", "A credit card has no sort code");
      if (v.accountNumber !== undefined) problem("accountNumber", "A credit card has no account number");
      if (v.bankName !== undefined) problem("bankName", "A credit card has no bank name");
      if (v.currency !== BASE_CURRENCY) problem("currency", "A company credit card is kept in sterling");
    } else {
      if (v.currency === BASE_CURRENCY) {
        if (v.sortCode === undefined) problem("sortCode", "A sort code is six digits, e.g. 30-99-50");
        if (v.bankName !== undefined) problem("bankName", "A UK account is identified by its sort code");
      } else {
        if (v.bankName === undefined) problem("bankName", "Say which bank the account is with");
        if (v.sortCode !== undefined) problem("sortCode", "Only a UK sterling account has a sort code");
      }
      const wrong = accountNumberProblem(v.currency, v.accountNumber);
      if (wrong) problem("accountNumber", wrong);
      if (v.cardLastFour !== undefined) problem("cardLastFour", "Card digits belong to a credit card");
    }
  });

export const bankAccountUpdateSchema = z
  .object({
    name: z.string().min(1).max(100).optional(),
    sortCode: bankDetails.sortCode.optional(),
    bankName: bankDetails.bankName.optional(),
    accountNumber: bankDetails.accountNumber.optional(),
    cardLastFour: cardLastFour.optional(),
    isArchived: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "Nothing to update");

/** How to read a statement file; sent with an upload as a JSON form field. */
export const importProfileSchema = z.object({
  // Partial: a profile names only the columns it uses (the Lloyds layout has no
  // single amount column, and profiles saved before cards have no `amount` key).
  // In Zod 4 a plain z.record over an enum demands every key.
  columns: z.partialRecord(
    z.enum(STATEMENT_FIELDS),
    z.string().max(100).nullable()
  ),
  dateFormat: z.enum(DATE_FORMATS),
  numberFormat: z.enum(NUMBER_FORMATS),
  /** With one signed amount column: what a positive number means. */
  amountSign: z.enum(AMOUNT_SIGNS).nullable().optional(),
  /** The balance column is the amount owed (a credit card). */
  balanceOwed: z.boolean().optional(),
  /** The money-out column is written with a minus sign. */
  outNegative: z.boolean().optional(),
  delimiter: z.enum(DELIMITERS).nullable().optional(),
  headingRow: z.number().int().min(0).max(HEADING_SEARCH_ROWS).nullable().optional(),
});

const ids = (label: string) => z.array(z.string().uuid(label)).min(1).max(50);

export const reconcileMatchSchema = z.object({
  statementLineIds: ids("Invalid statement line"),
  journalLineIds: ids("Invalid book entry"),
});

export const reconcileInvoicesSchema = z.object({
  statementLineId: z.string().uuid("Invalid statement line"),
  invoiceIds: ids("Invalid invoice"),
});

export const reconcileBillsSchema = z.object({
  statementLineId: z.string().uuid("Invalid statement line"),
  billIds: ids("Invalid bill"),
});

export const reconcileCreateSchema = z.object({
  statementLineId: z.string().uuid("Invalid statement line"),
  accountId: z.string().uuid("Choose an account"),
  memo: z.string().max(300).nullable().optional(),
  /** Foreign units per £1: needed on an account in another currency, refused on a sterling one. */
  exchangeRate: amount.nullable().optional(),
  rateSource: z.string().trim().max(100).nullable().optional(),
  /** The line names a connected company, and someone has said it is not money with it. */
  notConnected: z.boolean().optional(),
});

/** A statement line that is money with a connected company, and what it was. */
export const reconcileConnectedSchema = z.object({
  statementLineId: z.string().uuid("Invalid statement line"),
  companyId: z.string().uuid("Choose the company"),
  kind: z.enum(MONEY_KINDS),
  /** How much of the loan it is, when that is in another currency than the bank account. */
  loanAmount: amount.nullable().optional(),
  memo: z.string().max(300).nullable().optional(),
  exchangeRate: amount.nullable().optional(),
  rateSource: z.string().trim().max(100).nullable().optional(),
});

export const connectedCompanySchema = z.object({
  name: z.string().trim().min(1, "Give the company's name").max(200),
  country: z.string().trim().min(1, "Give the country it is registered in").max(100),
  registrationNumber: z.string().trim().max(50).nullable().optional(),
  relationship: z.enum(RELATIONSHIPS),
  /** What loans with it are agreed in; sterling when left out. */
  loanCurrency: z.enum([BASE_CURRENCY, ...FOREIGN_CURRENCIES]).optional(),
  /** Up to two decimal places. */
  percentHeld: amount.nullable().optional(),
  connectedFrom: dateOnly.nullable().optional(),
  connectedTo: dateOnly.nullable().optional(),
  contactId: z.string().uuid("Invalid contact").nullable().optional(),
  loanTerms: z.string().max(MAX_LOAN_TERMS).nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
});
export const connectedDocumentKindSchema = z.enum(DOCUMENT_KINDS);
export const connectedCompanyUpdateSchema = partialUpdate(connectedCompanySchema.extend({ isArchived: z.boolean() }));

/** The other side of a transfer: its line on that statement, or its amount in that account's currency. */
export const reconcileTransferSchema = z.object({
  statementLineId: z.string().uuid("Invalid statement line"),
  otherBankAccountId: z.string().uuid("Choose the other account"),
  otherStatementLineId: z.string().uuid("Invalid statement line").nullable().optional(),
  otherAmount: amount.nullable().optional(),
  memo: z.string().max(300).nullable().optional(),
});

export const lockDateSchema = z.object({
  lockDate: dateOnly.nullable(),
  /** Required when unlocking or moving the lock earlier; recorded in the audit log. */
  reason: z.string().max(300).nullable().optional(),
});

export type AccountCreateInput = z.infer<typeof accountCreateSchema>;
export type AccountUpdateInput = z.infer<typeof accountUpdateSchema>;
export type JournalLineInput = z.infer<typeof journalLineSchema>;
export type JournalInput = z.infer<typeof journalSchema>;
export type JournalReverseInput = z.infer<typeof journalReverseSchema>;
export type CompanySettingsInput = z.infer<typeof companySettingsSchema>;
export type ContactCreateInput = z.infer<typeof contactCreateSchema>;
export type ContactUpdateInput = z.infer<typeof contactUpdateSchema>;
export type ProductCreateInput = z.infer<typeof productCreateSchema>;
export type ProductUpdateInput = z.infer<typeof productUpdateSchema>;
export type InvoiceLineRequest = z.infer<typeof invoiceLineSchema>;
export type InvoiceRequest = z.infer<typeof invoiceSchema>;
export type InvoiceSendInput = z.infer<typeof invoiceSendSchema>;
export type InvoiceVoidInput = z.infer<typeof invoiceVoidSchema>;
export type BillLineRequest = z.infer<typeof billLineSchema>;
export type BillRequest = z.infer<typeof billSchema>;
export type CreditNoteRequest = z.infer<typeof creditNoteSchema>;
export type CreditAllocationRequest = z.infer<typeof creditAllocationSchema>;
export type PaymentRequest = z.infer<typeof paymentSchema>;
export type RefundRequest = z.infer<typeof refundSchema>;
export type SupplierPaymentRequest = z.infer<typeof supplierPaymentSchema>;
export type BillAllocationRequest = z.infer<typeof billAllocationSchema>;
export type LockDateInput = z.infer<typeof lockDateSchema>;

const wholeNumber = z.number().int().safe();

/** Marking a VAT return as filed: the period and the boxes the person saw (pence; 6-9 pounds). */
export const vatReturnFileSchema = z.object({
  from: dateOnly,
  to: dateOnly,
  reference: z.string().max(100).nullable().optional(),
  expected: z.object({
    box1: wholeNumber,
    box2: wholeNumber,
    box3: wholeNumber,
    box4: wholeNumber,
    box5: wholeNumber,
    box6: wholeNumber,
    box7: wholeNumber,
    box8: wholeNumber,
    box9: wholeNumber,
  }),
});

/** Accepting a year-end checklist warning (9.1). The check is re-run on the server. */
export const yearEndAcknowledgeSchema = z.object({
  checkKey: z.string().min(1).max(64),
  note: z.string().trim().min(1, "Say why the warning is acceptable").max(2000),
});
