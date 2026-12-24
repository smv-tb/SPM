import { prisma } from "@/lib/prisma";
import { bankAccountNumberContext, maskNumber, openNumber } from "@/lib/accounting/bank-numbers";
import { parseAmount, parseRate } from "@/lib/accounting/input";
import { fromRate } from "@/lib/currency";
import { reconcileConnectedSchema } from "@/schemas/books";
import { MONEY_KINDS } from "@/lib/accounting/connected-company";
import { hermesActor } from "@/lib/hermes-principal";
import {
  reconcileView,
  reconcile,
  reconcileWithInvoices,
  createAndReconcile,
  reconcileTransfer,
  reconcileWithConnectedCompany,
  unreconcile,
  autoReconcile,
} from "@/lib/accounting/reconciliation";
import { tryCatchTool, createToolResponse, defineTool } from "../errors";

export function registerReconciliationTools(
  handlers: Map<string, (args: Record<string, unknown>) => Promise<unknown>>
) {
  handlers.set("reconciliation_view", defineTool(
    "Amounts are integer hundredths of the account's own currency, given as `currency` (pence on a sterling account, kobo on a naira one): never read a foreign amount as pounds. Everything the reconcile screen needs: unreconciled statement lines, auto-suggestions, and loose book entries (entries in the books not yet matched to the statement). Suggestions are learned from earlier reconciliations: a CREATE candidate means lines described like this one were posted straight to that account before (apply it with reconciliation_create_and_reconcile). Returns an object with `lines`, `suggestions` and `bookOnly`.",
    {
      type: "object",
      properties: {
        bankAccountId: { type: "string", description: "Bank account ID" },
      },
      required: ["bankAccountId"],
    },
    async (args) => {
      return tryCatchTool(async () => {
        const bankAccountId = String(args.bankAccountId);
        const view = await reconcileView(prisma, bankAccountId);
        return createToolResponse(view);
      });
    }
  ));

  handlers.set("reconciliation_create", defineTool(
    `Match statement lines to book entries. Both sides must belong to the same bank account, be unreconciled, and come to the same total amount, in the account's own currency. Returns the created BankReconciliation.`,
    {
      type: "object",
      properties: {
        bankAccountId: { type: "string" },
        statementLineIds: { type: "array", items: { type: "string" }, minItems: 1 },
        journalLineIds: { type: "array", items: { type: "string" }, minItems: 1 },
        method: { type: "string", enum: ["MANUAL", "AUTO"] },
      },
      required: ["bankAccountId", "statementLineIds", "journalLineIds"],
    },
    async (args) => {
      return tryCatchTool(async () => {
        const bankAccountId = String(args.bankAccountId);
        const statementLineIds = (args.statementLineIds as string[]).map(String);
        const journalLineIds = (args.journalLineIds as string[]).map(String);
        const method = args.method ? String(args.method) as "MANUAL" | "AUTO" : undefined;
        const result = await prisma.$transaction(async (tx) => {
          return reconcile(
            tx,
            { bankAccountId, statementLineIds, journalLineIds, method },
            hermesActor()
          );
        });
        return createToolResponse(result);
      });
    }
  ));

  handlers.set("reconciliation_with_invoices", defineTool(
    "Record a receipt for an inbound payment on a statement line and reconcile it against one or more open invoices of the same customer. Money in only (positive amount). Returns { reconciliation, paymentId }.",
    {
      type: "object",
      properties: {
        bankAccountId: { type: "string" },
        statementLineId: { type: "string" },
        invoiceIds: { type: "array", items: { type: "string" }, minItems: 1 },
        method: { type: "string", enum: ["MANUAL", "AUTO"] },
      },
      required: ["bankAccountId", "statementLineId", "invoiceIds"],
    },
    async (args) => {
      return tryCatchTool(async () => {
        const bankAccountId = String(args.bankAccountId);
        const statementLineId = String(args.statementLineId);
        const invoiceIds = (args.invoiceIds as string[]).map(String);
        const method = args.method ? String(args.method) as "MANUAL" | "AUTO" : undefined;
        const result = await prisma.$transaction(async (tx) => {
          return reconcileWithInvoices(
            tx,
            { bankAccountId, statementLineId, invoiceIds, method },
            hermesActor()
          );
        });
        return createToolResponse(result);
      });
    }
  ));

  handlers.set("reconciliation_create_and_reconcile", defineTool(
    "A statement line with nothing in the books yet (bank charges, card purchases, HMRC, etc.): posts a journal to the chosen account on the statement date and reconciles it in one step. Money out debits the target account, money in credits it. Trade Debtors and the bank's own account are refused. On an account that is not in GBP, exchangeRate and rateSource are required: ask the person for the rate, never invent one (reconciliation_view lists earlier ones under `rates`). Money moved to or from one of the company's accounts in another currency is refused here: use reconciliation_transfer. A line that names a connected company (its `connectedCompany` in reconciliation_view) is refused with LOOKS_CONNECTED: ask the person what the money was, and use reconciliation_with_connected_company for a loan, shares or a dividend. Returns { reconciliation, journalEntryId }.",
    {
      type: "object",
      properties: {
        bankAccountId: { type: "string", description: "The bank account the statement line sits on" },
        statementLineId: { type: "string" },
        accountId: { type: "string", description: "The ledger account to post the other side to (not the bank account, not Trade Debtors)" },
        memo: { type: "string", description: "Optional memo for the journal entry (defaults to the statement line description)" },
        exchangeRate: { type: "string", description: "Foreign units per £1, e.g. \"2000\". Required on a foreign account, refused on a sterling one" },
        rateSource: { type: "string", description: "Where the rate came from. Required with exchangeRate" },
        notConnected: { type: "boolean", description: "Only when the person has said this line is not a loan, shares or a dividend with the connected company it names" },
      },
      required: ["bankAccountId", "statementLineId", "accountId"],
    },
    async (args) => {
      return tryCatchTool(async () => {
        const bankAccountId = String(args.bankAccountId);
        const statementLineId = String(args.statementLineId);
        const accountId = String(args.accountId);
        const memo = args.memo ? String(args.memo) : undefined;
        const exchangeRate = args.exchangeRate ? parseRate(String(args.exchangeRate)) : null;
        const rateSource = args.rateSource ? String(args.rateSource) : null;
        const result = await prisma.$transaction(async (tx) => {
          return createAndReconcile(
            tx,
            { bankAccountId, statementLineId, accountId, memo, exchangeRate, rateSource, notConnected: args.notConnected === true },
            hermesActor()
          );
        });
        return createToolResponse(result);
      });
    }
  ));

  handlers.set("reconciliation_transfer", defineTool(
    "Record a statement line as money moved between the company's sterling account and one of its accounts in another currency, and match it: posts one journal with what really left one account and reached the other, the exchange rate being worked out from the two. Give the other side as its statement line (otherStatementLineId, from `transferAccounts` in reconciliation_view; it is matched too) or, if that statement is not imported yet, as otherAmount. Returns { reconciliation, otherReconciliation, journalEntryId, exchangeRate }, the rate in foreign units per £1.",
    {
      type: "object",
      properties: {
        bankAccountId: { type: "string", description: "The bank account the statement line sits on" },
        statementLineId: { type: "string" },
        otherBankAccountId: { type: "string", description: "The bank account at the other end, in the other currency" },
        otherStatementLineId: { type: "string", description: "Its line there. Give this or otherAmount, not both" },
        otherAmount: { type: "string", description: "The amount there, in that account's currency, without a sign or symbol, e.g. \"1000000.00\"" },
        memo: { type: "string" },
      },
      required: ["bankAccountId", "statementLineId", "otherBankAccountId"],
    },
    async (args) => {
      return tryCatchTool(async () => {
        const input = {
          bankAccountId: String(args.bankAccountId),
          statementLineId: String(args.statementLineId),
          otherBankAccountId: String(args.otherBankAccountId),
          otherStatementLineId: args.otherStatementLineId ? String(args.otherStatementLineId) : null,
          otherAmount: args.otherAmount ? parseAmount(String(args.otherAmount)) : null,
          memo: args.memo ? String(args.memo) : null,
        };
        const { rate, ...result } = await prisma.$transaction((tx) => reconcileTransfer(tx, input, hermesActor()));
        return createToolResponse({ ...result, exchangeRate: fromRate(rate) });
      });
    }
  ));

  handlers.set("reconciliation_with_connected_company", defineTool(
    "Record a statement line as money with a connected company (a subsidiary, a parent, or one with the same owner) and match it: posts a journal that names the company. The kind must come from the person, never from the description: a loan and shares look the same on a statement. Money out is LOAN_GIVEN (they owe it back), LOAN_REPAID_BY_US (what we owe them) or SHARES_BOUGHT; money in is LOAN_RECEIVED, LOAN_REPAID_TO_US or DIVIDEND. Shares and dividends are only for a company we own, and a repayment cannot be more than the books say is owed. Payment of a bill or invoice is not one of these: match it to the bill or invoice. Companies are listed under `connectedCompanies` in reconciliation_view, each with the `loanCurrency` its loans are agreed in. When that is not GBP and not the bank account's currency, a loan or repayment also needs loanAmount: ask the person how much of the loan it was, never work it out from a rate. An exchange gain or loss on a repayment is posted by itself. On an account that is not in GBP, exchangeRate and rateSource are required. Returns { reconciliation, journalEntryId }.",
    {
      type: "object",
      properties: {
        bankAccountId: { type: "string", description: "The bank account the statement line sits on" },
        statementLineId: { type: "string" },
        companyId: { type: "string", description: "The connected company" },
        kind: { type: "string", enum: [...MONEY_KINDS] },
        memo: { type: "string" },
        loanAmount: { type: "string", description: "How much of the loan this was, in the company's loanCurrency, e.g. \"1000000.00\". Only for a loan or repayment in a currency the bank account is not in" },
        exchangeRate: { type: "string", description: "Foreign units per £1. Required on a foreign account, refused on a sterling one" },
        rateSource: { type: "string", description: "Where the rate came from. Required with exchangeRate" },
      },
      required: ["bankAccountId", "statementLineId", "companyId", "kind"],
    },
    async (args) => {
      return tryCatchTool(async () => {
        const validation = reconcileConnectedSchema.safeParse(args);
        if (!validation.success) return createToolResponse({ error: "Invalid request data", details: validation.error.flatten() });
        const { exchangeRate, loanAmount, ...data } = validation.data;
        const input = {
          bankAccountId: String(args.bankAccountId),
          ...data,
          exchangeRate: exchangeRate ? parseRate(exchangeRate) : null,
          loanAmount: loanAmount ? parseAmount(loanAmount, "Loan amount") : null,
        };
        const { reconciliation, journalEntryId } = await prisma.$transaction((tx) =>
          reconcileWithConnectedCompany(tx, input, hermesActor())
        );
        return createToolResponse({ reconciliation, journalEntryId });
      });
    }
  ));

  handlers.set("reconciliation_unreconcile", defineTool(
    "Undo a reconciliation match. The journal or payment that matching created stays in the books — only the link to the statement is removed. Reports the removed reconciliation in the audit trail.",
    {
      type: "object",
      properties: {
        reconciliationId: { type: "string", description: "The BankReconciliation ID (returned by reconciliation_create / reconciliation_with_invoices / reconciliation_create_and_reconcile)" },
      },
      required: ["reconciliationId"],
    },
    async (args) => {
      return tryCatchTool(async () => {
        const reconciliationId = String(args.reconciliationId);
        await prisma.$transaction(async (tx) => {
          await unreconcile(tx, reconciliationId, hermesActor());
        });
        return createToolResponse({ ok: true });
      });
    }
  ));

  handlers.set("reconciliation_auto", defineTool(
    "Apply every safe auto-reconciliation suggestion: HIGH-confidence matches that no other line competes for, including lines posted to the account that lines like them always went to before. Returns { matched, paymentsRecorded, journalsPosted, left } (how many lines were matched, how many payments were recorded, how many journals were posted from learned habits, and how many unreconciled lines remain for manual review).",
    {
      type: "object",
      properties: {
        bankAccountId: { type: "string" },
      },
      required: ["bankAccountId"],
    },
    async (args) => {
      return tryCatchTool(async () => {
        const bankAccountId = String(args.bankAccountId);
        const result = await prisma.$transaction(async (tx) => {
          return autoReconcile(tx, bankAccountId, hermesActor());
        });
        return createToolResponse(result);
      });
    }
  ));

  handlers.set("reconciliation_bank_accounts", defineTool(
    "List all bank accounts and company credit cards (kind BANK or CREDIT_CARD) with their ledger account details, statement line counts (total and unreconciled), and latest balance. latestBalance is in whole units of the account's own `currency` (125.5 is 125.50, not pence): never add accounts in different currencies together. A card's balance is negative while money is owed on it.",
    {
      type: "object",
      properties: {},
    },
    async () => {
      return tryCatchTool(async () => {
        const accounts = await prisma.bankAccount.findMany({
          where: { isArchived: false },
          include: {
            ledgerAccount: { select: { id: true, code: true, name: true } },
            _count: { select: { lines: true } },
          },
          orderBy: { name: "asc" },
        });
        const enriched = await Promise.all(
          accounts.map(async (a) => {
            const unreconciled = await prisma.statementLine.count({
              where: { bankAccountId: a.id, reconciledAt: null },
            });
            const lastLine = await prisma.statementLine.findFirst({
              where: { bankAccountId: a.id, balance: { not: null } },
              orderBy: [{ date: "desc" }, { sequence: "desc" }],
            });
            return {
              id: a.id,
              name: a.name,
              kind: a.kind,
              currency: a.currency,
              bankName: a.bankName,
              sortCode: a.sortCode,
              accountNumberMasked:
                a.accountNumber === null ? null : maskNumber(openNumber(a.accountNumber, bankAccountNumberContext(a.id))),
              cardLastFour: a.cardLastFour,
              ledgerAccount: a.ledgerAccount,
              totalLines: a._count.lines,
              unreconciledLines: unreconciled,
              latestBalance: lastLine?.balance ? Number(lastLine.balance) : null,
            };
          })
        );
        return createToolResponse(enriched);
      });
    }
  ));
}