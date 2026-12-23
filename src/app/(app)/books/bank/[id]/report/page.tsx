export const dynamic = "force-dynamic";
import { notFound, redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { hasPermission } from "@/lib/permissions";
import { reportDates } from "@/lib/accounting/report-request";
import { enteredBalance, loadBankReconciliation } from "@/lib/accounting/bank-reconciliation-query";
import { AccountingError } from "@/lib/accounting/errors";
import { serializeBankAccount } from "@/lib/accounting/serialize";
import { ReportClient } from "./report-client";

export default async function BankReconciliationReportPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ asAt?: string; balance?: string }>;
}) {
  const session = await auth();
  if (!session) redirect("/login");
  if (!hasPermission(session, "books:view")) redirect("/dashboard");

  const { id } = await params;
  const account = await prisma.bankAccount.findUnique({
    where: { id },
    include: { ledgerAccount: { select: { code: true, name: true } } },
  });
  if (!account) notFound();

  const query = await searchParams;
  let problem: string | null = null;
  let asAt = reportDates(new URLSearchParams()).asAt;
  let balance: number | null = null;
  try {
    asAt = reportDates(new URLSearchParams({ asAt: query.asAt ?? "" })).asAt;
    balance = enteredBalance(query.balance, account.kind === "CREDIT_CARD", account.currency);
  } catch (error) {
    if (!(error instanceof AccountingError)) throw error;
    problem = error.message;
  }

  const report = await loadBankReconciliation(prisma, id, asAt, balance);
  return (
    <ReportClient
      key={`${report.asAt}:${query.balance ?? ""}`}
      account={serializeBankAccount(account)}
      report={report}
      balance={balance === null ? "" : (query.balance ?? "")}
      problem={problem}
    />
  );
}
