import { Prisma } from "@prisma/client";
import { MoneyError, formatPence, fromPence, sumPence, toPence, type Pence } from "@/lib/money";
import { BASE_CURRENCY, formatMoney, rateBetween, toSterling, type RateMicros } from "@/lib/currency";
import { recordAudit, type AuditActor } from "@/lib/audit";
import { SYSTEM_ACCOUNT_CODES } from "./chart";
import { KIND_RULES, companyNamedIn, isLoanKind, releasedSterling, type MoneyKind, type Relationship } from "./connected-company";
import { companiesByName, companyBalances, lockConnectedCompany } from "./connected-companies";
import { isOnOrBeforeLockDate, ledgerDateKey } from "./dates";
import { AccountingError } from "./errors";
import { offeredRates, rememberRate, type RateOffer } from "./exchange-rates";
import { amountIn } from "./foreign";
import { userId } from "./invoices";
import { recordReceipt } from "./payments";
import type { ForeignAmount, JournalLineDraft } from "./journal";
import { COMPANY_SETTINGS_ID, postNewJournal } from "./posting";
import {
  suggestMatches,
  type BookLineIn,
  type Candidate,
  type Learning,
  type OpenBillIn,
  type OpenInvoiceIn,
  type PastMatch,
  type StatementLineIn,
  type Suggestion,
} from "./reconcile-match";
import { exchangeAccount } from "./revaluations";
import { settledByInvoice } from "./settlement";
import { recordSupplierPayment, settledByBill } from "./supplier-payments";

/**
 * The only code that reconciles: links bank (or company credit card)
 * statement lines to the posted journal lines on that account's ledger
 * account that are the same money. A card works as a bank account does, with
 * two differences: no customer receipts, and its ledger account is a 20xx
 * liability — a purchase credits it, a repayment from the bank debits it, and
 * that repayment is one journal that both statements match. A
 * reconciliation changes nothing in the ledger — but matching a line to an
 * open invoice (or money out to an open bill) records the payment first, and
 * "create" posts the journal the line needs, so those go through the posting
 * and payment services in the same transaction.
 *
 * An account kept in another currency is matched in that currency: its
 * statement line is compared with the foreign amount on the ledger line, never
 * the sterling. Three things follow. Posting a line needs an exchange rate,
 * which a person gives, so nothing is posted automatically. Invoices and bills
 * are not offered, being in sterling. And money moved to or from a sterling
 * account is a transfer (`reconcileTransfer`), whose two real amounts give the
 * rate.
 */

type Tx = Prisma.TransactionClient;
type Reader = Pick<
  Tx,
  | "bankAccount"
  | "statementLine"
  | "journalLine"
  | "ledgerAccount"
  | "invoice"
  | "creditAllocation"
  | "paymentAllocation"
  | "bill"
  | "billPaymentAllocation"
  | "exchangeRate"
  | "connectedCompany"
>;

async function loadAccount(db: Pick<Tx, "bankAccount">, bankAccountId: string) {
  const account = await db.bankAccount.findUnique({
    where: { id: bankAccountId },
    include: { ledgerAccount: true },
  });
  if (!account) throw new AccountingError("NOT_FOUND", "Bank account not found", 404);
  return account;
}

/**
 * Our own accounts that a line on one kept in `currency` cannot simply be
 * posted to, because the money changed currency on the way: that is a transfer.
 */
export const acrossCurrencies = (currency: string) =>
  ({
    bankAccount: currency === BASE_CURRENCY ? { currency: { not: BASE_CURRENCY } } : { isNot: null },
  }) satisfies Prisma.LedgerAccountWhereInput;

/**
 * Posted lines on the bank's ledger account not yet matched to the statement.
 * A journal and its reversal cancel out (a voided payment), so neither is
 * offered: the bank never saw that money move. Nor is a revaluation of a
 * foreign account, which changes its sterling value and moves nothing.
 */
export async function unreconciledBookLines(
  db: Pick<Tx, "journalLine">,
  ledgerAccountId: string,
  currency: string = BASE_CURRENCY
) {
  return db.journalLine.findMany({
    where: {
      accountId: ledgerAccountId,
      reconciled: null,
      ...(currency === BASE_CURRENCY ? {} : { currencyAmount: { not: 0 } }),
      entry: { status: "POSTED", reversesId: null, reversedBy: null },
    },
    include: { entry: { select: { id: true, number: true, date: true, memo: true, reference: true } } },
    orderBy: [{ entry: { date: "asc" } }, { entry: { number: "asc" } }],
  });
}

/** How far back the engine looks for lines like the ones in front of it. */
const LEARN_FROM_LINES = 2000;

/**
 * What earlier reconciliations teach, read from the reconciliations
 * themselves (on any bank account): a line matched one-to-one with a
 * customer's receipt or a supplier's payment was that contact; one matched to
 * a plain two-line journal was posted to the journal's other account. Nothing
 * is stored, so an unmatched line stops counting the moment it is unmatched.
 */
export async function loadLearning(
  db: Pick<Tx, "statementLine" | "ledgerAccount">,
  ledgerAccountId: string,
  currency: string = BASE_CURRENCY
): Promise<Learning> {
  const [history, accounts] = await Promise.all([
    db.statementLine.findMany({
      where: { reconciliationId: { not: null } },
      orderBy: [{ reconciledAt: "desc" }, { sequence: "desc" }],
      take: LEARN_FROM_LINES,
      select: {
        description: true,
        amount: true,
        reconciliation: {
          select: {
            _count: { select: { statementLines: true } },
            journalLines: {
              select: {
                journalLine: {
                  select: {
                    accountId: true,
                    entry: {
                      select: {
                        lines: { select: { accountId: true } },
                        customerPayment: { select: { contactId: true, kind: true } },
                        supplierPayment: { select: { contactId: true } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    }),
    // Where createAndReconcile will post: live, not this bank, not the
    // control accounts that go through invoices and bills, and not an account
    // in another currency, which needs a transfer with both amounts.
    db.ledgerAccount.findMany({
      where: {
        isArchived: false,
        // Kept company by company: posting there needs to say what the money was.
        connectedRole: null,
        id: { not: ledgerAccountId },
        code: { notIn: [SYSTEM_ACCOUNT_CODES.TRADE_DEBTORS, SYSTEM_ACCOUNT_CODES.TRADE_CREDITORS] },
        NOT: acrossCurrencies(currency),
      },
      select: { id: true, code: true, name: true },
    }),
  ]);

  const past: PastMatch[] = [];
  for (const line of history) {
    const rec = line.reconciliation;
    // Several lines against several entries say nothing about any one of them.
    if (!rec || rec._count.statementLines !== 1 || rec.journalLines.length !== 1) continue;
    const { accountId, entry } = rec.journalLines[0].journalLine;
    const amount = toPence(line.amount);
    const base = { description: line.description, amount };
    if (entry.customerPayment) {
      if (entry.customerPayment.kind === "RECEIPT") past.push({ ...base, kind: "CONTACT", contactId: entry.customerPayment.contactId });
    } else if (entry.supplierPayment) {
      past.push({ ...base, kind: "CONTACT", contactId: entry.supplierPayment.contactId });
    } else if (entry.lines.length === 2) {
      const other = entry.lines.find((l) => l.accountId !== accountId);
      if (other) past.push({ ...base, kind: "ACCOUNT", accountId: other.accountId });
    }
  }
  return { past, accounts: accounts.map((a) => ({ id: a.id, label: `${a.code} ${a.name}` })) };
}

/** One of our accounts in the other currency, and what on its statement could be the other half of a transfer. */
export interface TransferAccount {
  bankAccountId: string;
  name: string;
  currency: string;
  /** Unreconciled, newest first. */
  lines: { id: string; date: string; amount: Pence; description: string }[];
}

export interface ReconcileView {
  /** What every amount below is in, but for `transferAccounts`, which say their own. */
  currency: string;
  /** On a foreign account, the rates used before, newest first, to offer when posting. */
  rates: RateOffer[];
  transferAccounts: TransferAccount[];
  /** Companies connected to ours, for a line that is money with one of them. */
  connectedCompanies: { id: string; name: string; relationship: Relationship; loanCurrency: string }[];
  lines: (StatementLineIn & {
    type: string | null;
    balance: Pence | null;
    /** A connected company its description seems to name. */
    connectedCompany: { id: string; name: string } | null;
  })[];
  suggestions: Suggestion[];
  /** Invoices still owed, so money in can be tagged to them by hand. Oldest first. */
  openInvoices: { id: string; number: string; contactId: string; contactName: string; amountDue: Pence; issueDate: string }[];
  /** Bills still owed, so money out can be tagged to them by hand. Oldest first. */
  openBills: OpenBillIn[];
  /** In the books on this account but not (yet) on the statement. */
  bookOnly: { journalLineId: string; entryId: string; journalNumber: number | null; date: string; amount: Pence; label: string }[];
}

/** Everything the reconcile screen needs: lines, suggestions and loose book entries. */
export async function reconcileView(db: Reader, bankAccountId: string): Promise<ReconcileView> {
  const account = await loadAccount(db, bankAccountId);
  const { currency } = account;
  const foreign = currency !== BASE_CURRENCY;
  const [statement, book, invoices, bills, learning, rates, transferAccounts, companies] = await Promise.all([
    db.statementLine.findMany({
      where: { bankAccountId, reconciledAt: null },
      orderBy: [{ date: "asc" }, { sequence: "asc" }],
    }),
    unreconciledBookLines(db, account.ledgerAccountId, currency),
    // Customers pay into a bank account: money in on a card is a refund or a
    // repayment, never an invoice being settled, so none are offered there.
    // Nor on a foreign account: what is owed is in pounds, the line is not.
    account.kind === "CREDIT_CARD" || foreign
      ? []
      : db.invoice.findMany({
          where: { status: { in: ["APPROVED", "SENT", "PART_PAID"] }, number: { not: null } },
          include: { contact: { select: { name: true } } },
        }),
    foreign
      ? []
      : db.bill.findMany({
          where: { status: { in: ["APPROVED", "PART_PAID"] } },
          include: { contact: { select: { name: true } } },
        }),
    loadLearning(db, account.ledgerAccountId, currency),
    foreign ? offeredRates(db, currency) : [],
    account.kind === "CREDIT_CARD"
      ? []
      : db.bankAccount.findMany({
          where: { isArchived: false, kind: "BANK", currency: foreign ? BASE_CURRENCY : { not: BASE_CURRENCY } },
          orderBy: { name: "asc" },
          include: {
            lines: { where: { reconciledAt: null }, orderBy: [{ date: "desc" }, { sequence: "desc" }], take: 200 },
          },
        }),
    companiesByName(db),
  ]);
  const settled = (await settledByInvoice(db, invoices.map((i) => i.id))).settled;
  const paidBills = await settledByBill(db, bills.map((b) => b.id));

  const lines = statement.map((l) => {
    const named = companyNamedIn(l.description, companies);
    return {
      id: l.id,
      date: ledgerDateKey(l.date),
      amount: toPence(l.amount),
      description: l.description,
      type: l.type,
      balance: l.balance === null ? null : toPence(l.balance),
      connectedCompany: named && { id: named.id, name: named.name },
    };
  });
  const books: BookLineIn[] = book.map((l) => ({
    journalLineId: l.id,
    date: ledgerDateKey(l.entry.date),
    amount: amountIn(l, currency),
    text: [l.entry.memo, l.entry.reference, l.description].filter(Boolean).join(" "),
    label: l.entry.memo,
  }));
  const open: OpenInvoiceIn[] = invoices
    .map((i) => ({
      id: i.id,
      number: i.number!,
      contactId: i.contactId,
      contactName: i.contact.name,
      amountDue: toPence(i.total) - (settled.get(i.id) ?? 0),
      issueDate: ledgerDateKey(i.issueDate),
    }))
    .filter((i) => i.amountDue > 0);
  const owed: OpenBillIn[] = bills
    .map((b) => ({
      id: b.id,
      reference: b.supplierReference,
      contactId: b.contactId,
      contactName: b.contact.name,
      amountDue: toPence(b.total) - (paidBills.get(b.id) ?? 0),
      issueDate: ledgerDateKey(b.issueDate),
    }))
    .filter((b) => b.amountDue > 0)
    .sort((a, b) => a.issueDate.localeCompare(b.issueDate) || a.contactName.localeCompare(b.contactName));

  const connected = new Set(lines.filter((l) => l.connectedCompany).map((l) => l.id));
  const suggestions = suggestMatches(lines, books, open, owed, learning).map((s) =>
    // Posting needs a rate, and the rate is a person's to give: a habit fills
    // in the account on a foreign line but is never applied on its own. Nor on
    // a line naming a connected company, which may be a loan and not a cost.
    (foreign || connected.has(s.statementLineId)) && s.auto?.kind === "CREATE" ? { ...s, auto: null } : s
  );
  return {
    currency,
    rates,
    connectedCompanies: companies.map(({ id, name, relationship, loanCurrency }) => ({ id, name, relationship, loanCurrency })),
    transferAccounts: transferAccounts.map((a) => ({
      bankAccountId: a.id,
      name: a.name,
      currency: a.currency,
      lines: a.lines.map((l) => ({
        id: l.id,
        date: ledgerDateKey(l.date),
        amount: toPence(l.amount),
        description: l.description,
      })),
    })),
    lines,
    suggestions,
    openInvoices: open
      .map((i) => ({ ...i }))
      .sort((a, b) => a.issueDate.localeCompare(b.issueDate) || a.number.localeCompare(b.number)),
    openBills: owed,
    bookOnly: book.map((l) => ({
      journalLineId: l.id,
      entryId: l.entry.id,
      journalNumber: l.entry.number,
      date: ledgerDateKey(l.entry.date),
      amount: amountIn(l, currency),
      label: l.entry.memo,
    })),
  };
}

async function lockAccount(tx: Tx, bankAccountId: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM "bank_accounts" WHERE "id" = ${bankAccountId} FOR UPDATE`;
}

/**
 * Matches statement lines to book entries. Both sides must belong to this
 * account, be unreconciled, and come to the same amount to the penny, in the
 * account's own currency — the database checks the last part again at commit.
 */
export async function reconcile(
  tx: Tx,
  input: { bankAccountId: string; statementLineIds: string[]; journalLineIds: string[]; method?: "MANUAL" | "AUTO" },
  actor: AuditActor
) {
  if (input.statementLineIds.length === 0 || input.journalLineIds.length === 0) {
    throw new AccountingError("NOTHING_TO_MATCH", "Choose statement lines and the book entries they match", 422);
  }
  await lockAccount(tx, input.bankAccountId);
  const account = await loadAccount(tx, input.bankAccountId);

  const [statement, book] = await Promise.all([
    tx.statementLine.findMany({ where: { id: { in: input.statementLineIds } } }),
    tx.journalLine.findMany({
      where: { id: { in: input.journalLineIds } },
      include: { entry: { select: { status: true } }, reconciled: true },
    }),
  ]);
  if (statement.length !== new Set(input.statementLineIds).size || book.length !== new Set(input.journalLineIds).size) {
    throw new AccountingError("NOT_FOUND", "Some of those lines no longer exist", 404);
  }
  if (statement.some((l) => l.bankAccountId !== account.id)) {
    throw new AccountingError("WRONG_ACCOUNT", "Those statement lines are on another bank account", 422);
  }
  if (statement.some((l) => l.reconciledAt !== null)) {
    throw new AccountingError("ALREADY_RECONCILED", "A statement line is already reconciled; unmatch it first", 409);
  }
  if (book.some((l) => l.accountId !== account.ledgerAccountId || l.entry.status !== "POSTED")) {
    throw new AccountingError("WRONG_ACCOUNT", `Only posted entries on ${account.ledgerAccount.code} can be matched`, 422);
  }
  if (book.some((l) => l.reconciled !== null)) {
    throw new AccountingError("ALREADY_RECONCILED", "A book entry is already matched to the statement", 409);
  }

  const bankSide = sumPence(statement.map((l) => toPence(l.amount)));
  const amounts = book.map((l) => amountIn(l, account.currency));
  if (account.currency !== BASE_CURRENCY && amounts.includes(0)) {
    throw new AccountingError("NO_MONEY_MOVED", "A revaluation moves no money, so it is on no statement", 422);
  }
  const bookSide = sumPence(amounts);
  if (bankSide !== bookSide) {
    throw new AccountingError(
      "NOT_BALANCED",
      `The statement says ${formatMoney(bankSide, account.currency)} and the books ${formatMoney(bookSide, account.currency)}: they must agree to be matched`,
      422
    );
  }

  const reconciliation = await tx.bankReconciliation.create({
    data: { bankAccountId: account.id, method: input.method ?? "MANUAL", createdById: userId(actor) },
  });
  await tx.reconciledJournalLine.createMany({
    data: book.map((l) => ({ journalLineId: l.id, reconciliationId: reconciliation.id })),
  });
  await tx.statementLine.updateMany({
    where: { id: { in: statement.map((l) => l.id) } },
    data: { reconciliationId: reconciliation.id, reconciledAt: new Date() },
  });

  await recordAudit(tx, {
    actor,
    action: "bank.reconcile",
    entityType: "BankReconciliation",
    entityId: reconciliation.id,
    after: {
      ...reconciliation,
      statementLineIds: statement.map((l) => l.id),
      journalLineIds: book.map((l) => l.id),
      amount: fromPence(bankSide),
      currency: account.currency,
    },
  });
  return reconciliation;
}

/**
 * Money in that pays open invoices: records the payment (dated on the
 * statement day, into this bank account, settling the invoices in order) and
 * reconciles the line against it, all at once.
 */
export async function reconcileWithInvoices(
  tx: Tx,
  input: { bankAccountId: string; statementLineId: string; invoiceIds: string[]; method?: "MANUAL" | "AUTO" },
  actor: AuditActor
) {
  if (input.invoiceIds.length === 0) throw new AccountingError("NOTHING_TO_MATCH", "Choose the invoices it pays", 422);
  const invoices = await tx.invoice.findMany({ where: { id: { in: input.invoiceIds } } });
  const contacts = new Set(invoices.map((i) => i.contactId));
  if (invoices.length !== input.invoiceIds.length || contacts.size !== 1) {
    throw new AccountingError("WRONG_CUSTOMER", "One payment pays invoices of one customer", 422);
  }
  return reconcileWithReceipt(
    tx,
    {
      bankAccountId: input.bankAccountId,
      statementLineId: input.statementLineId,
      contactId: [...contacts][0],
      // In the order chosen; anything beyond what they owe stays as credit.
      allocations: input.invoiceIds.map((invoiceId) => ({ invoiceId })),
      method: input.method,
    },
    actor
  );
}

/**
 * Records a customer's receipt from an unreconciled money-in statement line —
 * date, amount and bank account are the line's, never retyped — and reconciles
 * the line against it. With no allocations the money is held on account.
 * `bankAccountId` may be omitted when the line is looked up by its own id.
 */
export async function reconcileWithReceipt(
  tx: Tx,
  input: {
    bankAccountId?: string;
    statementLineId: string;
    contactId: string;
    allocations?: { invoiceId: string; amount?: number }[];
    reference?: string | null;
    notes?: string | null;
    method?: "MANUAL" | "AUTO";
  },
  actor: AuditActor
) {
  let bankAccountId = input.bankAccountId;
  if (!bankAccountId) {
    const found = await tx.statementLine.findUnique({
      where: { id: input.statementLineId },
      select: { bankAccountId: true },
    });
    if (!found) throw new AccountingError("NOT_FOUND", "Statement line not found", 404);
    bankAccountId = found.bankAccountId;
  }
  await lockAccount(tx, bankAccountId);
  const account = await loadAccount(tx, bankAccountId);
  const line = await tx.statementLine.findUnique({ where: { id: input.statementLineId } });
  if (!line || line.bankAccountId !== account.id) throw new AccountingError("NOT_FOUND", "Statement line not found", 404);
  if (line.reconciledAt) throw new AccountingError("ALREADY_RECONCILED", "That line is already reconciled", 409);
  if (account.kind === "CREDIT_CARD") {
    throw new AccountingError(
      "NOT_A_BANK_ACCOUNT",
      "A customer's payment arrives in a bank account, not on a credit card. Use Receive money for a refund or a repayment on the card",
      422
    );
  }
  const amount = toPence(line.amount);
  if (amount <= 0) throw new AccountingError("NOT_MONEY_IN", "Only money in can pay an invoice", 422);

  const receipt = await recordReceipt(
    tx,
    {
      contactId: input.contactId,
      date: line.date,
      amount,
      bankAccountId: account.ledgerAccountId,
      reference: input.reference?.trim() || line.description.slice(0, 100),
      notes: input.notes?.trim() || "Recorded from the bank statement",
      allocations: input.allocations,
    },
    actor
  );
  const bankLine = await tx.journalLine.findFirstOrThrow({
    where: { entryId: receipt.journalEntryId, accountId: account.ledgerAccountId },
  });
  const reconciliation = await reconcile(
    tx,
    {
      bankAccountId: account.id,
      statementLineIds: [line.id],
      journalLineIds: [bankLine.id],
      method: input.method,
    },
    actor
  );
  return { reconciliation, paymentId: receipt.id };
}

/**
 * Money out that pays open bills: records the supplier payment (dated on the
 * statement day, from this bank account, settling the bills in order) and
 * reconciles the line against it, all at once.
 */
export async function reconcileWithBills(
  tx: Tx,
  input: { bankAccountId: string; statementLineId: string; billIds: string[]; method?: "MANUAL" | "AUTO" },
  actor: AuditActor
) {
  if (input.billIds.length === 0) throw new AccountingError("NOTHING_TO_MATCH", "Choose the bills it pays", 422);
  const bills = await tx.bill.findMany({ where: { id: { in: input.billIds } } });
  const contacts = new Set(bills.map((b) => b.contactId));
  if (bills.length !== input.billIds.length || contacts.size !== 1) {
    throw new AccountingError("WRONG_SUPPLIER", "One payment pays bills of one supplier", 422);
  }
  return reconcileWithSupplierPayment(
    tx,
    {
      bankAccountId: input.bankAccountId,
      statementLineId: input.statementLineId,
      contactId: [...contacts][0],
      // In the order chosen; anything beyond what they owe is paid on account.
      allocations: input.billIds.map((billId) => ({ billId })),
      method: input.method,
    },
    actor
  );
}

/**
 * Records a payment to a supplier from an unreconciled money-out statement
 * line — date, amount and bank account are the line's — and reconciles the
 * line against it. With no allocations the money is paid on account.
 */
export async function reconcileWithSupplierPayment(
  tx: Tx,
  input: {
    bankAccountId?: string;
    statementLineId: string;
    contactId: string;
    allocations?: { billId: string; amount?: number }[];
    reference?: string | null;
    notes?: string | null;
    method?: "MANUAL" | "AUTO";
  },
  actor: AuditActor
) {
  let bankAccountId = input.bankAccountId;
  if (!bankAccountId) {
    const found = await tx.statementLine.findUnique({
      where: { id: input.statementLineId },
      select: { bankAccountId: true },
    });
    if (!found) throw new AccountingError("NOT_FOUND", "Statement line not found", 404);
    bankAccountId = found.bankAccountId;
  }
  await lockAccount(tx, bankAccountId);
  const account = await loadAccount(tx, bankAccountId);
  const line = await tx.statementLine.findUnique({ where: { id: input.statementLineId } });
  if (!line || line.bankAccountId !== account.id) throw new AccountingError("NOT_FOUND", "Statement line not found", 404);
  if (line.reconciledAt) throw new AccountingError("ALREADY_RECONCILED", "That line is already reconciled", 409);
  const amount = -toPence(line.amount);
  if (amount <= 0) throw new AccountingError("NOT_MONEY_OUT", "Only money out can pay a bill", 422);

  const payment = await recordSupplierPayment(
    tx,
    {
      contactId: input.contactId,
      date: line.date,
      amount,
      bankAccountId: account.ledgerAccountId,
      reference: input.reference?.trim() || line.description.slice(0, 100),
      notes: input.notes?.trim() || "Recorded from the bank statement",
      allocations: input.allocations,
    },
    actor
  );
  const bankLine = await tx.journalLine.findFirstOrThrow({
    where: { entryId: payment.journalEntryId, accountId: account.ledgerAccountId },
  });
  const reconciliation = await reconcile(
    tx,
    { bankAccountId: account.id, statementLineIds: [line.id], journalLineIds: [bankLine.id], method: input.method },
    actor
  );
  return { reconciliation, supplierPaymentId: payment.id };
}

/**
 * The source id for a journal made from statement lines. One live journal per
 * line: an earlier one blocks a second, or the money would be booked twice —
 * unless it has been reversed, when the line is open again and needs a fresh one.
 */
async function statementSourceId(tx: Tx, lineIds: string[]): Promise<string> {
  const earlier = await tx.journalEntry.findMany({
    where: {
      sourceType: "SYSTEM",
      sourceId: { startsWith: "statement:" },
      // A transfer names both its lines, so look for each anywhere in it.
      OR: lineIds.map((id) => ({ sourceId: { contains: id } })),
    },
    select: { reversedBy: { select: { id: true } } },
  });
  if (earlier.some((e) => !e.reversedBy)) throw alreadyPosted();
  const base = `statement:${lineIds.join("+")}`;
  return earlier.length === 0 ? base : `${base}:${earlier.length}`;
}

const alreadyPosted = () =>
  new AccountingError(
    "ALREADY_POSTED",
    "A journal was already posted for this line (it was unmatched later): match that journal instead",
    409
  );

async function postFromStatement(tx: Tx, input: Parameters<typeof postNewJournal>[1], actor: AuditActor) {
  try {
    return await postNewJournal(tx, input, actor);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw alreadyPosted();
    throw error;
  }
}

/**
 * A statement line with nothing in the books yet — bank charges, a card
 * purchase, HMRC: posts it to the chosen account on the statement date and
 * reconciles it. Money out debits the account, money in credits it. Trade
 * debtors and trade creditors are refused (use an invoice or a bill and its
 * payment, so the customer's or supplier's account stays right), and so is
 * the bank's own account. So are the accounts kept for connected companies, and
 * a line that names one until someone says it is something else
 * (`reconcileWithConnectedCompany` records those).
 *
 * On a foreign account the line is converted at `exchangeRate`, which must be
 * given, and both sides keep the foreign amount beside the sterling.
 */
export async function createAndReconcile(
  tx: Tx,
  input: {
    bankAccountId: string;
    statementLineId: string;
    accountId: string;
    memo?: string | null;
    /** Foreign units per £1, and where it came from. Only for a foreign account, which cannot do without. */
    exchangeRate?: RateMicros | null;
    rateSource?: string | null;
    method?: "MANUAL" | "AUTO";
    /** Someone has said this is not money with the connected company the line names. */
    notConnected?: boolean;
  },
  actor: AuditActor
) {
  await lockAccount(tx, input.bankAccountId);
  const account = await loadAccount(tx, input.bankAccountId);
  const line = await openLine(tx, account.id, input.statementLineId);

  const target = await tx.ledgerAccount.findUnique({
    where: { id: input.accountId },
    include: { bankAccount: { select: { currency: true } } },
  });
  if (!target || target.isArchived) throw new AccountingError("UNKNOWN_ACCOUNT", "Choose a live account", 422);
  if (target.id === account.ledgerAccountId) {
    throw new AccountingError("SAME_ACCOUNT", "A line cannot be posted to its own bank account", 422);
  }
  if (target.code === SYSTEM_ACCOUNT_CODES.TRADE_DEBTORS) {
    throw new AccountingError(
      "USE_INVOICES",
      "Money from customers goes through their invoices: match it to an invoice or record a payment",
      422
    );
  }
  if (target.code === SYSTEM_ACCOUNT_CODES.TRADE_CREDITORS) {
    throw new AccountingError(
      "USE_BILLS",
      "Money to suppliers goes through their bills: match it to a bill or record a supplier payment",
      422
    );
  }

  if (target.connectedRole) {
    throw new AccountingError(
      "USE_CONNECTED",
      `${target.code} ${target.name} is kept company by company: record this as money with a connected company`,
      422
    );
  }
  if (!input.notConnected) {
    const named = companyNamedIn(line.description, await companiesByName(tx));
    if (named) {
      throw new AccountingError(
        "LOOKS_CONNECTED",
        `This looks like money with ${named.name}, a connected company. Record it as a loan or shares, or say it is something else`,
        409
      );
    }
  }

  if (target.bankAccount && (account.currency !== BASE_CURRENCY || target.bankAccount.currency !== BASE_CURRENCY)) {
    throw new AccountingError(
      "USE_TRANSFER",
      `${target.code} ${target.name} is another of your accounts, in a different currency: record this as a transfer, with the amount on each side`,
      422
    );
  }

  return postLine(tx, account, line, target.id, null, input, actor);
}

/**
 * Records a statement line as money with a connected company, for what it was:
 * a loan either way, one being repaid, shares, or a dividend. The other side
 * goes to that company on the account the kind belongs to, so its balance is
 * right the moment this is posted. A repayment cannot be more than is owed.
 *
 * A loan agreed in another currency is recorded in it: the line's own amount
 * when the bank account is in that currency too, or `loanAmount` when it is
 * not. A repayment takes the loan down by the pounds it is held at, and what
 * the money is worth beyond or short of that is an exchange gain or loss.
 */
export async function reconcileWithConnectedCompany(
  tx: Tx,
  input: {
    bankAccountId: string;
    statementLineId: string;
    companyId: string;
    kind: MoneyKind;
    memo?: string | null;
    /** How much of the loan this is, in its own currency. Only when the bank account is in a different one. */
    loanAmount?: number | null;
    exchangeRate?: RateMicros | null;
    rateSource?: string | null;
  },
  actor: AuditActor
) {
  await lockAccount(tx, input.bankAccountId);
  const account = await loadAccount(tx, input.bankAccountId);
  if (account.kind !== "BANK") {
    throw new AccountingError("NOT_A_BANK", "Loans and shares are recorded from a bank account, not a card", 422);
  }
  const line = await openLine(tx, account.id, input.statementLineId);
  const company = await lockConnectedCompany(tx, input.companyId);
  if (company.isArchived) throw new AccountingError("ARCHIVED", `${company.name} is archived`, 409);

  const rule = KIND_RULES[input.kind];
  if ((toPence(line.amount) < 0 ? "OUT" : "IN") !== rule.direction) {
    throw new AccountingError(
      "WRONG_DIRECTION",
      `"${rule.label}" is money ${rule.direction === "OUT" ? "going out" : "coming in"}, and this line is not`,
      422
    );
  }
  if (rule.ownedOnly && company.relationship !== "SUBSIDIARY") {
    throw new AccountingError("NOT_OWNED", `We do not own ${company.name}, so this cannot be shares or a dividend`, 422);
  }

  const target = await tx.ledgerAccount.findUnique({
    where: rule.role ? { connectedRole: rule.role } : { code: DIVIDEND_ACCOUNT },
  });
  if (!target || target.isArchived || (!rule.role && target.type !== "INCOME")) {
    throw new AccountingError(
      "UNKNOWN_ACCOUNT",
      rule.role ? "The accounts for connected companies are missing" : `A dividend goes to ${DIVIDEND_ACCOUNT}, which must be a live income account`,
      422
    );
  }

  const currency = isLoanKind(input.kind) ? company.loanCurrency : BASE_CURRENCY;
  const asked = currency !== BASE_CURRENCY && currency !== account.currency;
  if (!asked && input.loanAmount != null) {
    throw new AccountingError("LOAN_AMOUNT_NOT_NEEDED", "The amount is the statement line's own: leave the loan amount out", 422);
  }
  if (asked && !(input.loanAmount && input.loanAmount > 0)) {
    throw new AccountingError(
      "LOAN_AMOUNT_NEEDED",
      `Loans with ${company.name} are in ${currency}: say how much this was in ${currency}`,
      422
    );
  }

  const owed = rule.repays ? await companyBalances(tx, company.id) : null;
  if (currency !== BASE_CURRENCY) {
    const units = asked ? input.loanAmount! : Math.abs(toPence(line.amount));
    let released: Pence | null = null;
    if (owed) {
      const key = rule.role === "OWED_BY" ? "owedToUs" : "owedByUs";
      const before = { foreign: owed.foreign![key], sterling: owed[key] };
      if (units > before.foreign) {
        throw moreThanOwed(rule.role, company.name, formatMoney(Math.max(before.foreign, 0), currency), formatMoney(units, currency));
      }
      released = releasedSterling(before, units);
      if (released <= 0) {
        throw new AccountingError("INVALID_AMOUNT", "The books hold that much of the loan at less than a penny: post this as a journal instead", 422);
      }
    }
    return postLine(tx, account, line, target.id, company.id, input, actor, { currency, units, released });
  }

  const result = await postLine(tx, account, line, target.id, company.id, input, actor);
  if (owed) {
    const before = rule.role === "OWED_BY" ? owed.owedToUs : owed.owedByUs;
    if (result.sterling > before) {
      throw moreThanOwed(rule.role, company.name, formatPence(Math.max(before, 0)), formatPence(result.sterling));
    }
  }
  return result;
}

const DIVIDEND_ACCOUNT = "4100";

const moreThanOwed = (role: string | null, name: string, owed: string, paid: string) =>
  new AccountingError(
    "MORE_THAN_OWED",
    `The books say ${role === "OWED_BY" ? `${name} owes us` : `we owe ${name}`} ${owed}, less than this ${paid}. ` +
      "If some of it is interest or something else, post it as a journal and match that",
    422
  );

/** Posts a statement line against one account, on the statement date and at a rate if foreign, and matches it. */
async function postLine(
  tx: Tx,
  account: Awaited<ReturnType<typeof loadAccount>>,
  line: Awaited<ReturnType<typeof openLine>>,
  targetId: string,
  connectedCompanyId: string | null,
  input: { memo?: string | null; exchangeRate?: RateMicros | null; rateSource?: string | null; method?: "MANUAL" | "AUTO" },
  actor: AuditActor,
  /** The other side is a loan in this currency; `released` is the pounds a repayment takes off it. */
  loan: { currency: string; units: number; released: Pence | null } | null = null
) {
  const amount = toPence(line.amount);
  const size = Math.abs(amount);
  let sterling: Pence = size;
  let foreign: ForeignAmount | null = null;
  if (account.currency !== BASE_CURRENCY) {
    if (!input.exchangeRate) {
      throw new AccountingError("RATE_NEEDED", `Give the exchange rate: how many ${account.currency} to £1`, 422);
    }
    if (!input.rateSource?.trim()) {
      throw new AccountingError("RATE_NEEDED", "Say where the exchange rate came from", 422);
    }
    sterling = toSterling(size, input.exchangeRate);
    if (sterling === 0) {
      throw new AccountingError("INVALID_AMOUNT", "At that rate this comes to less than a penny: check the rate", 422);
    }
    foreign = { currency: account.currency, amount: size, rate: input.exchangeRate };
  } else if (input.exchangeRate) {
    throw new AccountingError("NOT_FOREIGN", `${account.name} is in sterling, so there is no exchange rate to give`, 422);
  }

  const out = amount < 0;
  const bankSide = {
    accountId: account.ledgerAccountId,
    debit: out ? 0 : sterling,
    credit: out ? sterling : 0,
    description: line.description,
    foreign: foreign && { ...foreign, amount: out ? -size : size },
  };
  const held = loan?.released ?? sterling;
  const otherSide = {
    accountId: targetId,
    debit: out ? held : 0,
    credit: out ? 0 : held,
    description: line.description,
    foreign: loan ? loanSide(loan, held, out) : foreign && { ...foreign, amount: out ? size : -size },
    // On the line that is with the company, not the one that is our bank.
    connectedCompanyId,
  };
  const lines: JournalLineDraft[] = out ? [otherSide, bankSide] : [bankSide, otherSide];
  if (held !== sterling) {
    // Paying off more pounds of debt than it cost, or getting back more than was held, is a gain.
    const gain = out ? held - sterling : sterling - held;
    lines.push({
      accountId: (await exchangeAccount(tx)).id,
      debit: Math.max(-gain, 0),
      credit: Math.max(gain, 0),
      description: `Exchange difference on a loan in ${loan!.currency}`,
    });
  }
  const journal = await postFromStatement(
    tx,
    {
      date: line.date,
      memo: (input.memo?.trim() || line.description).slice(0, 300),
      reference: line.type,
      sourceType: "SYSTEM",
      sourceId: await statementSourceId(tx, [line.id]),
      lines,
    },
    actor
  );
  if (foreign) {
    await rememberRate(
      tx,
      { currency: foreign.currency, date: line.date, rate: foreign.rate, source: input.rateSource!.trim().slice(0, 100) },
      actor
    );
  }

  const bankLine = await tx.journalLine.findFirstOrThrow({
    where: { entryId: journal.id, accountId: account.ledgerAccountId },
  });
  const reconciliation = await reconcile(
    tx,
    { bankAccountId: account.id, statementLineIds: [line.id], journalLineIds: [bankLine.id], method: input.method },
    actor
  );
  return { reconciliation, journalEntryId: journal.id, sterling };
}

/** A loan's own amount, at the rate that makes the pounds it is recorded at. */
function loanSide(loan: { currency: string; units: number }, held: Pence, out: boolean): ForeignAmount {
  try {
    return { currency: loan.currency, amount: out ? loan.units : -loan.units, rate: rateBetween(loan.units, held) };
  } catch (error) {
    if (error instanceof MoneyError) throw new AccountingError("INVALID_RATE", error.message, 422);
    throw error;
  }
}

async function openLine(tx: Tx, bankAccountId: string, id: string) {
  const line = await tx.statementLine.findUnique({ where: { id } });
  if (!line || line.bankAccountId !== bankAccountId) throw new AccountingError("NOT_FOUND", "Statement line not found", 404);
  if (line.reconciledAt) throw new AccountingError("ALREADY_RECONCILED", "That line is already reconciled", 409);
  return line;
}

/**
 * Money moved between a sterling account and one in another currency, starting
 * from its line on either statement. One journal, holding what really left one
 * account and what really reached the other; the rate is worked out from the
 * two, never typed.
 *
 * The other side is its own statement line, matched at the same time, or — when
 * that statement has not been imported yet — the amount, which the line will
 * match when it is.
 */
export async function reconcileTransfer(
  tx: Tx,
  input: {
    bankAccountId: string;
    statementLineId: string;
    otherBankAccountId: string;
    otherStatementLineId?: string | null;
    /** In the other account's currency, without a sign. */
    otherAmount?: Pence | null;
    memo?: string | null;
  },
  actor: AuditActor
) {
  if (input.bankAccountId === input.otherBankAccountId) {
    throw new AccountingError("SAME_ACCOUNT", "A transfer is between two accounts", 422);
  }
  if (input.otherAmount != null && input.otherAmount <= 0) {
    throw new AccountingError("INVALID_AMOUNT", "The amount on the other side must be more than zero", 422);
  }
  if (Boolean(input.otherStatementLineId) === (input.otherAmount != null)) {
    throw new AccountingError("NOTHING_TO_MATCH", "Choose the line on the other statement, or give its amount", 422);
  }
  // Always in the same order, so two transfers started from opposite ends queue.
  for (const id of [input.bankAccountId, input.otherBankAccountId].sort()) await lockAccount(tx, id);
  const account = await loadAccount(tx, input.bankAccountId);
  const other = await loadAccount(tx, input.otherBankAccountId);
  if (account.kind !== "BANK" || other.kind !== "BANK") {
    throw new AccountingError("NOT_A_BANK_ACCOUNT", "A transfer is between two bank accounts", 422);
  }
  if (other.isArchived) throw new AccountingError("ARCHIVED", `${other.name} is archived`, 409);
  if ((account.currency === BASE_CURRENCY) === (other.currency === BASE_CURRENCY)) {
    throw new AccountingError(
      "NOT_A_CURRENCY_TRANSFER",
      account.currency === BASE_CURRENCY
        ? "Both accounts are in sterling: post the line to the other bank's account instead"
        : "One side of a transfer has to be in sterling",
      422
    );
  }

  const line = await openLine(tx, account.id, input.statementLineId);
  const otherLine = input.otherStatementLineId ? await openLine(tx, other.id, input.otherStatementLineId) : null;
  const amount = toPence(line.amount);
  const otherAmount = otherLine ? toPence(otherLine.amount) : -Math.sign(amount) * input.otherAmount!;
  if (amount === 0 || Math.sign(amount) !== -Math.sign(otherAmount)) {
    throw new AccountingError(
      "NOT_A_TRANSFER",
      "In a transfer the money leaves one account and reaches the other: one line out, one line in",
      422
    );
  }

  const [pounds, units] =
    account.currency === BASE_CURRENCY ? [Math.abs(amount), Math.abs(otherAmount)] : [Math.abs(otherAmount), Math.abs(amount)];
  const abroad = account.currency === BASE_CURRENCY ? other : account;
  let rate: RateMicros;
  try {
    rate = rateBetween(units, pounds);
  } catch (error) {
    if (error instanceof MoneyError) throw new AccountingError("INVALID_RATE", error.message, 422);
    throw error;
  }

  const side = (bank: typeof account, signed: Pence, description: string) => ({
    accountId: bank.ledgerAccountId,
    debit: signed > 0 ? pounds : 0,
    credit: signed > 0 ? 0 : pounds,
    description,
    foreign: bank === abroad ? { currency: abroad.currency, amount: Math.sign(signed) * units, rate } : null,
  });
  const here = side(account, amount, line.description);
  const there = side(other, otherAmount, otherLine?.description ?? line.description);
  const [from, to] = amount < 0 ? [account, other] : [other, account];
  // It is one event, on the day the money left; the other bank may show it later.
  const date = amount < 0 || !otherLine ? line.date : otherLine.date;
  const journal = await postFromStatement(
    tx,
    {
      date,
      memo: (input.memo?.trim() || `Transfer from ${from.name} to ${to.name}`).slice(0, 300),
      reference: line.type,
      sourceType: "SYSTEM",
      sourceId: await statementSourceId(tx, otherLine ? [line.id, otherLine.id] : [line.id]),
      lines: amount < 0 ? [there, here] : [here, there],
    },
    actor
  );
  // What the money actually cost is the best rate there is for spending it.
  await rememberRate(tx, { currency: abroad.currency, date, rate, source: `Transfer, journal #${journal.number}` }, actor);

  const match = async (bank: typeof account, statementLineId: string) => {
    const bankLine = await tx.journalLine.findFirstOrThrow({
      where: { entryId: journal.id, accountId: bank.ledgerAccountId },
    });
    return reconcile(tx, { bankAccountId: bank.id, statementLineIds: [statementLineId], journalLineIds: [bankLine.id] }, actor);
  };
  const reconciliation = await match(account, line.id);
  const otherReconciliation = otherLine ? await match(other, otherLine.id) : null;
  return { reconciliation, otherReconciliation, journalEntryId: journal.id, rate };
}

/**
 * Undoes a match. Only the link goes: a payment or journal that matching
 * created stays in the books, ready to be matched again or voided.
 */
export async function unreconcile(tx: Tx, reconciliationId: string, actor: AuditActor) {
  const existing = await tx.bankReconciliation.findUnique({
    where: { id: reconciliationId },
    include: {
      statementLines: { select: { id: true, date: true } },
      journalLines: { include: { journalLine: { select: { entry: { select: { date: true } } } } } },
    },
  });
  if (!existing) throw new AccountingError("NOT_FOUND", "That match no longer exists", 404);
  await lockAccount(tx, existing.bankAccountId);

  // A match inside the closed period is part of that period's reconciliation
  // (the database refuses it too). One with a side after the lock date is not.
  const settings = await tx.companySettings.findUnique({
    where: { id: COMPANY_SETTINGS_ID },
    select: { lockDate: true },
  });
  const locked = (date: Date) => isOnOrBeforeLockDate(date, settings?.lockDate ?? null);
  if (
    existing.statementLines.some((l) => locked(l.date)) &&
    existing.journalLines.some((l) => locked(l.journalLine.entry.date))
  ) {
    throw new AccountingError(
      "LOCKED_PERIOD",
      `The books are closed to ${ledgerDateKey(settings!.lockDate!)}: a match inside that period cannot be undone`,
      409
    );
  }

  await tx.statementLine.updateMany({
    where: { reconciliationId },
    data: { reconciliationId: null, reconciledAt: null },
  });
  await tx.bankReconciliation.delete({ where: { id: reconciliationId } });
  await recordAudit(tx, {
    actor,
    action: "bank.unreconcile",
    entityType: "BankReconciliation",
    entityId: reconciliationId,
    before: {
      ...existing,
      statementLines: existing.statementLines.map(({ id }) => ({ id })),
      journalLines: existing.journalLines.map(({ journalLineId, reconciliationId: id }) => ({ journalLineId, reconciliationId: id })),
    },
  });
}

/**
 * Applies every suggestion that is safe without a person: HIGH confidence,
 * the line's only HIGH candidate, and nothing else claiming the same entry or
 * invoice. That includes a learned posting: a line described like ones always
 * posted to the same account before, with nothing in the books or among the
 * open invoices and bills that it could be instead. Everything else is left
 * for the reconcile screen.
 */
export async function autoReconcile(tx: Tx, bankAccountId: string, actor: AuditActor) {
  const view = await reconcileView(tx, bankAccountId);
  let matched = 0;
  let paymentsRecorded = 0;
  let journalsPosted = 0;
  for (const suggestion of view.suggestions) {
    const pick: Candidate | null = suggestion.auto;
    if (!pick) continue;
    if (pick.kind === "CREATE") {
      try {
        await createAndReconcile(
          tx,
          { bankAccountId, statementLineId: suggestion.statementLineId, accountId: pick.accountId, method: "AUTO" },
          actor
        );
      } catch (error) {
        // A journal posted for this line earlier is still in the books
        // (matched elsewhere, or dated outside the window): that needs a
        // person. Refused before anything was written, so the rest goes on.
        if (error instanceof AccountingError && error.code === "ALREADY_POSTED") continue;
        throw error;
      }
      journalsPosted++;
    } else if (pick.kind === "BOOK") {
      await reconcile(
        tx,
        { bankAccountId, statementLineIds: [suggestion.statementLineId], journalLineIds: pick.journalLineIds, method: "AUTO" },
        actor
      );
    } else if (pick.kind === "BILL") {
      await reconcileWithBills(
        tx,
        { bankAccountId, statementLineId: suggestion.statementLineId, billIds: pick.billIds, method: "AUTO" },
        actor
      );
      paymentsRecorded++;
    } else {
      await reconcileWithInvoices(
        tx,
        { bankAccountId, statementLineId: suggestion.statementLineId, invoiceIds: pick.invoiceIds, method: "AUTO" },
        actor
      );
      paymentsRecorded++;
    }
    matched++;
  }
  return { matched, paymentsRecorded, journalsPosted, left: view.lines.length - matched };
}
