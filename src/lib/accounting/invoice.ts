/**
 * Invoice rules as pure functions: numbering, totals and which status change
 * is allowed. The service runs these before writing, and the migration
 * repeats the essential ones (line amount, immutability after approval,
 * number/status coupling) as a backstop.
 */

import { sumPence, type Pence } from "@/lib/money";
import { AccountingError } from "./errors";
import { lineAmountPence, type Milli } from "./sales";
import { lineVatPence, vatCodeProblem, vatRegistrationProblems } from "./vat-codes";

export const INVOICE_STATUSES = [
  "DRAFT",
  "APPROVED",
  "SENT",
  "PART_PAID",
  "PAID",
  "VOID",
] as const;

export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

export const INVOICE_STATUS_LABEL: Record<InvoiceStatus, string> = {
  DRAFT: "Draft",
  APPROVED: "Approved",
  SENT: "Sent",
  PART_PAID: "Part paid",
  PAID: "Paid",
  VOID: "Void",
};

/** Statuses whose document is fixed: corrections are credit notes, not edits. */
export function isEditable(status: InvoiceStatus): boolean {
  return status === "DRAFT";
}

/**
 * Where a status can go next. Payment moves (to PART_PAID/PAID) arrive with
 * allocation in 4.5; they are listed here so the rule lives in one place.
 */
const NEXT_STATUS: Record<InvoiceStatus, readonly InvoiceStatus[]> = {
  DRAFT: ["APPROVED", "VOID"],
  APPROVED: ["SENT", "PART_PAID", "PAID", "VOID"],
  SENT: ["PART_PAID", "PAID", "VOID"],
  PART_PAID: ["PAID", "VOID"],
  PAID: [],
  VOID: [],
};

export function canTransition(from: InvoiceStatus, to: InvoiceStatus): boolean {
  return NEXT_STATUS[from].includes(to);
}

export function assertTransition(from: InvoiceStatus, to: InvoiceStatus): void {
  if (canTransition(from, to)) return;
  const done = NEXT_STATUS[from].length === 0;
  throw new AccountingError(
    "INVALID_STATUS",
    done
      ? `A ${INVOICE_STATUS_LABEL[from].toLowerCase()} invoice is final`
      : `A ${INVOICE_STATUS_LABEL[from].toLowerCase()} invoice cannot become ${INVOICE_STATUS_LABEL[to].toLowerCase()}`,
    409
  );
}

/**
 * "INV001". The padding is a minimum, not a limit: number 1000 prints as
 * INV1000 rather than wrapping or truncating.
 */
export function formatInvoiceNumber(prefix: string, sequence: number, pad: number): string {
  if (!Number.isInteger(sequence) || sequence < 1) {
    throw new AccountingError("INVALID_NUMBER", "Invoice numbers start at 1", 422);
  }
  return `${prefix}${String(sequence).padStart(Math.max(1, pad), "0")}`;
}

export interface InvoiceLineInput {
  name: string;
  description?: string | null;
  code?: string | null;
  unit: string;
  quantity: Milli;
  unitPrice: Pence;
  productId?: string | null;
  incomeAccountId?: string | null;
  vatCode?: string | null;
}

export interface InvoiceLineAmounts extends InvoiceLineInput {
  /** Net: quantity × price. */
  amount: Pence;
  /** VAT the line charges (none under the reverse charge or with no code). */
  vatAmount: Pence;
}

/**
 * Prices every line, works out its VAT at line level, then totals them: the
 * total is net plus VAT, and is what the customer owes.
 */
export function priceInvoice(lines: InvoiceLineInput[]): {
  lines: InvoiceLineAmounts[];
  subtotal: Pence;
  vatTotal: Pence;
  total: Pence;
} {
  const priced = lines.map((line) => {
    const amount = lineAmountPence(line.quantity, line.unitPrice);
    return { ...line, amount, vatAmount: lineVatPence(amount, line.vatCode) };
  });
  const subtotal = sumPence(priced.map((l) => l.amount));
  const vatTotal = sumPence(priced.map((l) => l.vatAmount));
  return { lines: priced, subtotal, vatTotal, total: subtotal + vatTotal };
}

export interface InvoiceProblem {
  code: string;
  message: string;
  /** 1-based line number, when the problem belongs to one line. */
  line?: number;
}

/**
 * Checks an invoice before it is written. Drafts are work in progress, so
 * only what would corrupt the document is refused; approval additionally
 * needs at least one line and something to charge for.
 */
export function validateInvoice(
  invoice: { lines: InvoiceLineInput[] },
  mode: "draft" | "approve",
  /** Credit notes are priced and checked by the same rules. */
  document: "invoice" | "credit note",
  /** From company settings: decides whether lines may, or must, carry a VAT code. */
  vatRegistered: boolean
): InvoiceProblem[] {
  const problems: InvoiceProblem[] = [];
  const noun = document === "invoice" ? "An invoice" : "A credit note";

  invoice.lines.forEach((line, i) => {
    const at = i + 1;
    if (line.name.trim().length === 0) {
      problems.push({ code: "LINE_NAME", message: "Every line needs a name", line: at });
    }
    if (line.unit.trim().length === 0) {
      problems.push({ code: "LINE_UNIT", message: "Every line needs a unit", line: at });
    }
    if (line.unitPrice < 0) {
      problems.push({ code: "LINE_PRICE", message: "A price cannot be negative", line: at });
    }
    if (line.quantity <= 0) {
      problems.push({
        code: "LINE_QUANTITY",
        message:
          document === "invoice"
            ? "A quantity must be more than zero; credit a customer with a credit note"
            : "A quantity must be more than zero",
        line: at,
      });
    }
    const vat = vatCodeProblem(line.vatCode, "sales");
    if (vat) problems.push({ code: "LINE_VAT_CODE", message: vat, line: at });
  });
  problems.push(...vatRegistrationProblems(invoice.lines, mode, vatRegistered));

  if (mode === "approve") {
    if (invoice.lines.length === 0) {
      problems.push({ code: "NO_LINES", message: `${noun} needs at least one line` });
    }
    const { total } = priceInvoice(invoice.lines);
    if (total <= 0) {
      problems.push({ code: "ZERO_TOTAL", message: `${noun} must come to more than nothing` });
    }
  }

  return problems;
}

/** One posting line; `vatCode` lets the VAT return read the journal. */
export interface DocumentPostingLine {
  accountId: string;
  debit: Pence;
  credit: Pence;
  vatCode: string | null;
}

/**
 * The journal an approved invoice posts: debtors owe the total, each line's
 * income account is credited with the net, and the VAT goes to the VAT
 * account. Lines sharing an account and VAT code are summed so the journal
 * reads like a sale, not like a copy of the invoice; the code stays on each
 * line so the return can be worked from the ledger.
 */
export function invoicePostingLines(
  lines: { amount: Pence; vatAmount: Pence; vatCode: string | null; incomeAccountId: string | null }[],
  accounts: { debtors: string; defaultIncome: string; vat: string }
): DocumentPostingLine[] {
  const net = new Map<string, { accountId: string; vatCode: string | null; amount: Pence }>();
  const vat = new Map<string, Pence>();
  for (const line of lines) {
    const accountId = line.incomeAccountId ?? accounts.defaultIncome;
    const key = `${accountId}\u0000${line.vatCode ?? ""}`;
    const sum = net.get(key) ?? { accountId, vatCode: line.vatCode, amount: 0 };
    sum.amount += line.amount;
    net.set(key, sum);
    if (line.vatAmount !== 0 && line.vatCode) {
      vat.set(line.vatCode, (vat.get(line.vatCode) ?? 0) + line.vatAmount);
    }
  }

  const credits: DocumentPostingLine[] = [
    ...[...net.values()].map((n) => ({ accountId: n.accountId, debit: 0, credit: n.amount, vatCode: n.vatCode })),
    ...[...vat.entries()].map(([vatCode, amount]) => ({ accountId: accounts.vat, debit: 0, credit: amount, vatCode })),
  ];
  const total = sumPence(credits.map((c) => c.credit));
  return [{ accountId: accounts.debtors, debit: total, credit: 0, vatCode: null }, ...credits];
}
