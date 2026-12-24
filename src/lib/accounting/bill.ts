/**
 * Bill rules as pure functions: pricing, which accounts a line may debit, the
 * posting split and which status change is allowed. The service runs these
 * before writing, and the `_add_bills` migration repeats the essential ones
 * (line amount, account eligibility, immutability after approval) as a
 * backstop. Prisma-free so the bill form prices exactly as the server posts.
 */

import { sumPence, type Pence } from "@/lib/money";
import { AccountingError, type RuleProblem } from "./errors";
import { SYSTEM_ACCOUNT_CODES } from "./chart";
import { lineAmountPence, type Milli } from "./sales";
import { lineVatPence, supplierVatProblem, vatCodeProblem, vatRegistrationProblems } from "./vat-codes";
import type { DocumentPostingLine } from "./invoice";

export const BILL_STATUSES = ["DRAFT", "APPROVED", "PART_PAID", "PAID", "VOID"] as const;

export type BillStatus = (typeof BILL_STATUSES)[number];

export const BILL_STATUS_LABEL: Record<BillStatus, string> = {
  DRAFT: "Draft",
  APPROVED: "Approved",
  PART_PAID: "Part paid",
  PAID: "Paid",
  VOID: "Void",
};

/** Bills we still owe something on. */
export const OPEN_BILL_STATUSES: readonly BillStatus[] = ["APPROVED", "PART_PAID"];

export function isEditable(status: BillStatus): boolean {
  return status === "DRAFT";
}

/**
 * Where a status can go next. Drafts are deleted rather than voided — they
 * never reached the books. Payment moves arrive with supplier payments (5.2);
 * they are listed here so the rule lives in one place.
 */
const NEXT_STATUS: Record<BillStatus, readonly BillStatus[]> = {
  DRAFT: ["APPROVED"],
  APPROVED: ["PART_PAID", "PAID", "VOID"],
  PART_PAID: ["APPROVED", "PAID", "VOID"],
  PAID: ["APPROVED", "PART_PAID"],
  VOID: [],
};

export function canTransition(from: BillStatus, to: BillStatus): boolean {
  return NEXT_STATUS[from].includes(to);
}

export function assertTransition(from: BillStatus, to: BillStatus): void {
  if (canTransition(from, to)) return;
  if (from === "DRAFT" && to === "VOID") {
    throw new AccountingError("INVALID_STATUS", "A draft bill is deleted, not voided", 409);
  }
  const done = NEXT_STATUS[from].length === 0;
  throw new AccountingError(
    "INVALID_STATUS",
    done
      ? `A ${BILL_STATUS_LABEL[from].toLowerCase()} bill is final`
      : `A ${BILL_STATUS_LABEL[from].toLowerCase()} bill cannot become ${BILL_STATUS_LABEL[to].toLowerCase()}`,
    409
  );
}

/**
 * What a bill line may debit: any expense, or an asset bought on credit —
 * fixed assets, prepayments, other debtors. Never trade debtors (customers
 * go through invoices), a 12xx bank account (money moving is a payment, not a
 * bill) or an account kept for connected companies (loans and shares). The `bill_lines_account_guard` trigger applies the same test.
 */
export function isBillAccount(account: { code: string; type: string; connectedRole?: string | null }): boolean {
  if (account.connectedRole) return false;
  if (account.type === "EXPENSE") return true;
  if (account.type !== "ASSET") return false;
  return account.code !== SYSTEM_ACCOUNT_CODES.TRADE_DEBTORS && !account.code.startsWith("12");
}

export interface BillLineInput {
  description: string;
  quantity: Milli;
  unitPrice: Pence;
  accountId?: string | null;
  vatCode?: string | null;
  /**
   * The VAT the supplier charged on this line, when it differs from ours by
   * their rounding (`supplierVatProblem`). Omitted means "work it out".
   */
  vatAmount?: Pence | null;
}

export interface BillLineAmounts extends BillLineInput {
  /** Net: quantity × price. */
  amount: Pence;
  vatAmount: Pence;
}

/**
 * Prices every line and takes its VAT — the supplier's figure when given,
 * otherwise worked out at line level — then totals them: the total is net
 * plus VAT, and is what we owe.
 */
export function priceBill(lines: BillLineInput[]): {
  lines: BillLineAmounts[];
  subtotal: Pence;
  vatTotal: Pence;
  total: Pence;
} {
  const priced = lines.map((line) => {
    const amount = lineAmountPence(line.quantity, line.unitPrice);
    return { ...line, amount, vatAmount: line.vatAmount ?? lineVatPence(amount, line.vatCode) };
  });
  const subtotal = sumPence(priced.map((l) => l.amount));
  const vatTotal = sumPence(priced.map((l) => l.vatAmount));
  return { lines: priced, subtotal, vatTotal, total: subtotal + vatTotal };
}

/**
 * Checks a bill before it is written. A draft is work in progress, so only
 * what would corrupt it is refused; approval also needs a line, something to
 * pay and an account on every line.
 */
export function validateBill(
  bill: { lines: BillLineInput[]; issueDate?: Date; dueDate?: Date },
  mode: "draft" | "approve",
  /** From company settings: decides whether lines may, or must, carry a VAT code. */
  vatRegistered: boolean
): RuleProblem[] {
  const problems: RuleProblem[] = [];

  if (bill.issueDate && bill.dueDate && bill.dueDate.getTime() < bill.issueDate.getTime()) {
    problems.push({ code: "DUE_BEFORE_ISSUE", message: "The due date cannot be before the bill date" });
  }

  bill.lines.forEach((line, i) => {
    const at = i + 1;
    if (line.description.trim().length === 0) {
      problems.push({ code: "LINE_DESCRIPTION", message: "Every line needs a description", line: at });
    }
    if (line.unitPrice < 0) {
      problems.push({ code: "LINE_PRICE", message: "A price cannot be negative", line: at });
    }
    if (line.quantity <= 0) {
      problems.push({ code: "LINE_QUANTITY", message: "A quantity must be more than zero", line: at });
    }
    if (mode === "approve" && !line.accountId) {
      problems.push({ code: "LINE_ACCOUNT", message: "Choose the account this line is booked to", line: at });
    }
    const vat = vatCodeProblem(line.vatCode, "purchases");
    if (vat) problems.push({ code: "LINE_VAT_CODE", message: vat, line: at });
    if (!vat && line.vatAmount != null) {
      const amount = lineAmountPence(Math.max(0, line.quantity), Math.max(0, line.unitPrice));
      const wrong = supplierVatProblem(amount, line.vatCode, line.vatAmount);
      if (wrong) problems.push({ code: "LINE_VAT_AMOUNT", message: wrong, line: at });
    }
  });
  problems.push(...vatRegistrationProblems(bill.lines, mode, vatRegistered));

  if (mode === "approve") {
    if (bill.lines.length === 0) {
      problems.push({ code: "NO_LINES", message: "A bill needs at least one line" });
    }
    if (priceBill(bill.lines).total <= 0) {
      problems.push({ code: "ZERO_TOTAL", message: "A bill must come to more than nothing" });
    }
  }

  return problems;
}

/**
 * The journal an approved bill posts: each line's account is debited with the
 * net, the VAT account with the VAT we can reclaim, and trade creditors is
 * owed the total. Lines sharing an account and VAT code are summed so the
 * journal reads like a purchase, not like a copy of the bill; the code stays
 * on each line so the return can be worked from the ledger.
 */
export function billPostingLines(
  lines: { amount: Pence; vatAmount: Pence; vatCode: string | null; accountId: string }[],
  accounts: { creditors: string; vat: string }
): DocumentPostingLine[] {
  const net = new Map<string, { accountId: string; vatCode: string | null; amount: Pence }>();
  const vat = new Map<string, Pence>();
  for (const line of lines) {
    const key = `${line.accountId}\u0000${line.vatCode ?? ""}`;
    const sum = net.get(key) ?? { accountId: line.accountId, vatCode: line.vatCode, amount: 0 };
    sum.amount += line.amount;
    net.set(key, sum);
    if (line.vatAmount !== 0 && line.vatCode) {
      vat.set(line.vatCode, (vat.get(line.vatCode) ?? 0) + line.vatAmount);
    }
  }

  const debits: DocumentPostingLine[] = [
    ...[...net.values()].map((n) => ({ accountId: n.accountId, debit: n.amount, credit: 0, vatCode: n.vatCode })),
    ...[...vat.entries()].map(([vatCode, amount]) => ({ accountId: accounts.vat, debit: amount, credit: 0, vatCode })),
  ];
  const total = sumPence(debits.map((d) => d.debit));
  return [...debits, { accountId: accounts.creditors, debit: 0, credit: total, vatCode: null }];
}

/**
 * The status a bill's payments imply: paid in full is PAID, partly is
 * PART_PAID, and nothing paid (a payment voided) returns it to APPROVED.
 * Drafts and voids are not moved by payments.
 */
export function billSettledStatus(current: BillStatus, total: Pence, paid: Pence): BillStatus {
  if (current === "DRAFT" || current === "VOID") return current;
  if (paid >= total) return "PAID";
  if (paid > 0) return "PART_PAID";
  return "APPROVED";
}

/** "Bill INV-4471 — Acme Ltd", or without a reference "Bill — Acme Ltd". */
export function billLabel(bill: { supplierReference: string | null; supplierName: string }): string {
  return bill.supplierReference
    ? `Bill ${bill.supplierReference} — ${bill.supplierName}`
    : `Bill — ${bill.supplierName}`;
}
