import type { Prisma } from "@prisma/client";
import { toPence } from "@/lib/money";
import { loadFullAccountLedger } from "./account-ledger-query";
import { NORMAL_BALANCE } from "./chart";
import type { ConnectedRole } from "./connected-company";
import { balanceSection, otherSection, sectionTitle, type ConnectedStatement } from "./connected-statement";
import { financialYearContaining, ledgerDateKey } from "./dates";
import { AccountingError } from "./errors";
import { COMPANY_SETTINGS_ID } from "./posting";
import { reportCompany } from "./report-pdf";
import { periodRequest } from "./report-request";

type Reader = Pick<Prisma.TransactionClient, "companySettings" | "connectedCompany" | "journalLine" | "ledgerAccount">;

const ORDER: ConnectedRole[] = ["OWED_BY", "OWED_TO", "INVESTMENT"];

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
