import type { Prisma } from "@prisma/client";
import type { AuditActor } from "@/lib/audit";
import { toSterling, type RateMicros } from "@/lib/currency";
import type { Pence } from "@/lib/money";
import { isBillAccount } from "./bill";
import { SYSTEM_ACCOUNT_CODES } from "./chart";
import { AccountingError } from "./errors";
import { rememberRate } from "./exchange-rates";
import type { ForeignAmount, JournalLineDraft } from "./journal";
import { postNewJournal } from "./posting";

/**
 * A company cost a director paid with their own money. It is the company's
 * cost, and the company owes them for it: Dr the cost, Cr 2400 Director's loan
 * account. Their own bank account never enters the books.
 *
 * The debt is held in sterling, fixed at the rate on the day, so only the cost
 * line carries the foreign amount.
 */

type Tx = Prisma.TransactionClient;

export interface PersonalCostInput {
  date: Date;
  accountId: string;
  /** Integer minor units: pence, or the foreign currency's own. */
  amount: number;
  /** Null when it was paid in sterling. */
  foreign: { currency: string; rate: RateMicros; source: string } | null;
  description: string;
  reference?: string | null;
}

export function personalCostLines(
  input: Pick<PersonalCostInput, "accountId" | "amount" | "foreign" | "description">,
  loanAccountId: string
): JournalLineDraft[] {
  if (!Number.isSafeInteger(input.amount) || input.amount <= 0) {
    throw new AccountingError("INVALID_AMOUNT", "The amount must be more than zero", 422);
  }
  const sterling: Pence = input.foreign ? toSterling(input.amount, input.foreign.rate) : input.amount;
  if (sterling === 0) {
    throw new AccountingError("INVALID_AMOUNT", "At that rate this comes to less than a penny: check the amount and the rate", 422);
  }
  const foreign: ForeignAmount | null = input.foreign
    ? { currency: input.foreign.currency, amount: input.amount, rate: input.foreign.rate }
    : null;
  return [
    { accountId: input.accountId, debit: sterling, credit: 0, description: input.description, foreign },
    { accountId: loanAccountId, debit: 0, credit: sterling, description: input.description },
  ];
}

export async function postPersonalCost(tx: Tx, input: PersonalCostInput, actor: AuditActor) {
  const [cost, loan] = await Promise.all([
    tx.ledgerAccount.findUnique({ where: { id: input.accountId } }),
    tx.ledgerAccount.findUnique({ where: { code: SYSTEM_ACCOUNT_CODES.DIRECTORS_LOAN } }),
  ]);
  if (!loan) throw new AccountingError("NO_LOAN_ACCOUNT", "The chart has no 2400 Director's loan account", 422);
  if (!cost || cost.isArchived || !isBillAccount(cost)) {
    throw new AccountingError("NOT_A_COST", "Choose a live expense account, or an asset that was bought", 422);
  }

  const journal = await postNewJournal(
    tx,
    {
      date: input.date,
      memo: input.description,
      reference: input.reference ?? null,
      lines: personalCostLines(input, loan.id),
    },
    actor
  );
  if (input.foreign) await rememberRate(tx, { ...input.foreign, date: input.date }, actor);
  return journal;
}
