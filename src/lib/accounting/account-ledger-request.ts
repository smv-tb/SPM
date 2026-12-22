import type { Prisma } from "@prisma/client";
import { NORMAL_BALANCE } from "./chart";
import { toLedgerDate } from "./dates";
import { AccountingError } from "./errors";
import type { LedgerExportAccount, LedgerExportWindow } from "./account-ledger-export";

/**
 * The account and window a ledger download is asked for: `accountId`
 * (required), optional `from` / `to`. Bad or back-to-front dates are an
 * error, not a quiet fallback.
 */
export async function ledgerExportRequest(
  db: Pick<Prisma.TransactionClient, "ledgerAccount">,
  params: URLSearchParams
): Promise<{ accountId: string; account: LedgerExportAccount; window: LedgerExportWindow }> {
  const accountId = params.get("accountId");
  if (!accountId) throw new AccountingError("ACCOUNT_REQUIRED", "accountId is required", 400);
  const from = params.get("from") ? toLedgerDate(params.get("from")!) : null;
  const to = params.get("to") ? toLedgerDate(params.get("to")!) : null;
  if (from && to && from > to) throw new AccountingError("INVALID_PERIOD", "The period starts after it ends", 400);

  const found = await db.ledgerAccount.findUnique({ where: { id: accountId } });
  if (!found) throw new AccountingError("ACCOUNT_NOT_FOUND", "Account not found", 404);
  return {
    accountId,
    account: { code: found.code, name: found.name, sign: NORMAL_BALANCE[found.type] === "DEBIT" ? 1 : -1 },
    window: { from, to },
  };
}
