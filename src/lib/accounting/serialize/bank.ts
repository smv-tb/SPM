import type { BankPosition } from "../statements";
import { bankAccountNumberContext, maskedNumberOrUnreadable } from "../bank-numbers";

interface BankAccountRow {
  id: string;
  name: string;
  kind: "BANK" | "CREDIT_CARD";
  ledgerAccountId: string;
  currency: string;
  bankName: string | null;
  sortCode: string | null;
  accountNumber: string | null;
  cardLastFour: string | null;
  isArchived: boolean;
  ledgerAccount?: { code: string; name: string } | null;
}

/**
 * The account number goes out masked to its last four digits; the full
 * number is only needed to check a file, which happens on the server. A
 * credit card only ever has its last four. `details` is the one line that
 * identifies either kind on a screen.
 */
export function serializeBankAccount(
  account: BankAccountRow,
  position?: BankPosition
) {
  const sortCode =
    account.sortCode === null
      ? null
      : `${account.sortCode.slice(0, 2)}-${account.sortCode.slice(2, 4)}-${account.sortCode.slice(4)}`;
  const accountNumberMasked =
    account.accountNumber === null
      ? null
      : maskedNumberOrUnreadable(account.accountNumber, bankAccountNumberContext(account.id));
  return {
    id: account.id,
    name: account.name,
    kind: account.kind,
    ledgerAccountId: account.ledgerAccountId,
    ledgerAccountCode: account.ledgerAccount?.code ?? null,
    ledgerAccountName: account.ledgerAccount?.name ?? null,
    /** What its statement, balances and matches are in. */
    currency: account.currency,
    bankName: account.bankName,
    sortCode,
    accountNumberMasked,
    cardLastFour: account.cardLastFour,
    details:
      account.kind === "CREDIT_CARD"
        ? `Credit card ending ${account.cardLastFour ?? "????"}`
        : `${account.bankName ?? sortCode} · ${accountNumberMasked}`,
    isArchived: account.isArchived,
    ...(position ?? {}),
  };
}

export type SerializedBankAccount = ReturnType<typeof serializeBankAccount>;
