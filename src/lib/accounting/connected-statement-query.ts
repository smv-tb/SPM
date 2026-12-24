import type { Prisma } from "@prisma/client";
import { BASE_CURRENCY } from "@/lib/currency";
import { sumPence, toPence } from "@/lib/money";
import { buildAccountLedger } from "./account-ledger";
import { loadFullAccountLedger, type AccountLedgerRow } from "./account-ledger-query";
import { NORMAL_BALANCE } from "./chart";
import type { ConnectedRole } from "./connected-company";
import { balanceSection, otherSection, sectionTitle, type ConnectedStatement } from "./connected-statement";
import { financialYearContaining, ledgerDateKey } from "./dates";
import { AccountingError } from "./errors";
import { serializeForeign } from "./foreign";
import { COMPANY_SETTINGS_ID } from "./posting";
import { reportCompany } from "./report-pdf";
import { periodRequest } from "./report-request";

type Reader = Pick<Prisma.TransactionClient, "bankAccount" | "companySettings" | "connectedCompany" | "journalLine" | "ledgerAccount">;

const ORDER: ConnectedRole[] = ["OWED_BY", "OWED_TO", "INVESTMENT"];

/**
 * One company's loan account in the currency the loan is in, as a debit
 * balance. Entries that moved none of it are left out: restating it at a year
 * end is our own bookkeeping, and the other company never sees it.
 */
async function foreignLedger(db: Reader, where: { accountId: string; connectedCompanyId: string }, from: Date, to: Date) {
  const sum = (date: Prisma.DateTimeFilter) =>
    db.journalLine.aggregate({
      where: { ...where, entry: { status: "POSTED", date } },
      _sum: { debit: true, credit: true, currencyAmount: true },
    });
  const [opening, closing, lines] = await Promise.all([
    sum({ lt: from }),
    sum({ lte: to }),
    db.journalLine.findMany({
      where: { ...where, currencyAmount: { not: 0 }, entry: { status: "POSTED", date: { gte: from, lte: to } } },
      include: { entry: { select: { number: true, date: true, memo: true, reference: true } } },
      orderBy: [{ entry: { date: "asc" } }, { entry: { number: "asc" } }, { lineNumber: "asc" }],
    }),
  ]);
  const rows = lines.map((l): AccountLedgerRow => {
    const units = toPence(l.currencyAmount!);
    return {
      ...l.entry,
      lineId: l.id,
      entryId: l.entryId,
      description: l.description,
      debit: Math.max(units, 0),
      credit: Math.max(-units, 0),
      ...serializeForeign(l),
      currencyBalance: null,
    };
  });
  return {
    ledger: buildAccountLedger({
      openingBalance: toPence(opening._sum.currencyAmount ?? 0),
      windowDebit: sumPence(rows.map((r) => r.debit)),
      windowCredit: sumPence(rows.map((r) => r.credit)),
      total: rows.length,
      carriedIn: 0,
      lines: rows,
      offset: 0,
      limit: Math.max(rows.length, 1),
    }),
    closingSterling: toPence(closing._sum.debit ?? 0) - toPence(closing._sum.credit ?? 0),
  };
}

/**
 * A company's statement for `from`/`to` (default the financial year so far),
 * from the posted ledger. `us` is our own company, as its reports print it.
 */
export async function loadConnectedStatement(db: Reader, companyId: string, params: URLSearchParams) {
  const [company, settings, accounts] = await Promise.all([
    db.connectedCompany.findUnique({ where: { id: companyId } }),
    db.companySettings.findUnique({ where: { id: COMPANY_SETTINGS_ID } }),
    db.ledgerAccount.findMany({ where: { connectedRole: { not: null } }, select: { id: true, connectedRole: true } }),
  ]);
  if (!company) throw new AccountingError("NOT_FOUND", "Connected company not found", 404);
  const year = financialYearContaining(new Date(), settings?.yearStartMonth ?? 11, settings?.yearStartDay ?? 1);
  const { from, to } = periodRequest(params, year);

  const us = reportCompany(settings);
  const ourName = us.legalName || "us";
  const [balances, others] = await Promise.all([
    Promise.all(
      ORDER.map(async (role) => {
        const accountId = accounts.find((a) => a.connectedRole === role)!.id;
        const currency = role === "INVESTMENT" ? BASE_CURRENCY : company.loanCurrency;
        if (currency !== BASE_CURRENCY) {
          const { ledger, closingSterling } = await foreignLedger(db, { accountId, connectedCompanyId: companyId }, from, to);
          return balanceSection(role, sectionTitle(role, ourName, company.name, currency), ledger, { currency, closingSterling });
        }
        const ledger = await loadFullAccountLedger(db, { accountId, connectedCompanyId: companyId, from, to });
        return balanceSection(role, sectionTitle(role, ourName, company.name), ledger);
      })
    ),
    db.journalLine.findMany({
      where: {
        connectedCompanyId: companyId,
        account: { connectedRole: null },
        entry: { status: "POSTED", date: { gte: from, lte: to } },
      },
      include: {
        account: { select: { name: true, type: true } },
        entry: { select: { number: true, date: true, memo: true, reference: true } },
      },
      orderBy: [{ entry: { date: "asc" } }, { entry: { number: "asc" } }, { lineNumber: "asc" }],
    }),
  ]);
  const other = otherSection(
    sectionTitle("OTHER", ourName, company.name),
    others.map((l) => ({
      ...l.entry,
      lineId: l.id,
      entryId: l.entryId,
      description: l.description,
      debit: toPence(l.debit),
      credit: toPence(l.credit),
      ...serializeForeign(l),
      currencyBalance: null,
      account: l.account.name,
      sign: NORMAL_BALANCE[l.account.type] === "DEBIT" ? (1 as const) : (-1 as const),
    }))
  );

  const statement: ConnectedStatement = {
    companyId,
    companyName: company.name,
    from: ledgerDateKey(from),
    to: ledgerDateKey(to),
    loanTerms: company.loanTerms,
    sections: [...balances, other].filter((s) => s !== null),
  };
  return { statement, us };
}
