export const dynamic = "force-dynamic";
export const runtime = "nodejs";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { requireBooks } from "@/lib/books-api";
import { BASE_CURRENCY, formatPlain } from "@/lib/currency";
import { COMPANY_SETTINGS_ID } from "@/lib/accounting/posting";
import { AccountingError } from "@/lib/accounting/errors";
import { ledgerDateKey } from "@/lib/accounting/dates";
import { reportDates } from "@/lib/accounting/report-request";
import { enteredBalance, loadBankReconciliation } from "@/lib/accounting/bank-reconciliation-query";
import {
  bankReconciliationColumn,
  bankReconciliationNote,
  bankReconciliationRows,
  bankReconciliationSterling,
  bankReconciliationWarning,
} from "@/lib/accounting/bank-reconciliation-report";
import { columnDate, renderReportPdf, reportCompany } from "@/lib/accounting/report-pdf";

type RouteContext = { params: Promise<{ id: string }> };

/** The bank reconciliation as a PDF, as at a date. */
export const GET = withErrorHandler(async (req: NextRequest, { params }: RouteContext) => {
  const guard = await requireBooks(req, "books:view");
  if (!guard.ok) return guard.response;
  const { id } = await params;
  const { asAt } = reportDates(req.nextUrl.searchParams);
  const account = await prisma.bankAccount.findUnique({
    where: { id },
    select: { name: true, kind: true, currency: true, ledgerAccount: { select: { code: true, name: true } } },
  });
  if (!account) throw new AccountingError("NOT_FOUND", "Bank account not found", 404);
  const owed = account.kind === "CREDIT_CARD";
  const [report, settings] = await Promise.all([
    loadBankReconciliation(prisma, id, asAt, enteredBalance(req.nextUrl.searchParams.get("balance"), owed, account.currency)),
    prisma.companySettings.findUnique({ where: { id: COMPANY_SETTINGS_ID } }),
  ]);
  const foreign = account.currency !== BASE_CURRENCY;
  const key = ledgerDateKey(asAt);
  const pdf = await renderReportPdf({
    title: "Bank reconciliation",
    company: reportCompany(settings),
    subtitle: `${account.name} (${account.ledgerAccount.code}) as at ${columnDate(key)}`,
    columns: [bankReconciliationColumn(report, owed)],
    rows: bankReconciliationRows(report, owed),
    // The heading names the currency: the PDF's fonts have no naira sign.
    money: foreign ? formatPlain : undefined,
    note: [
      foreign
        ? bankReconciliationNote(report, (amount) => `${report.currency} ${formatPlain(amount)}`)
        : bankReconciliationNote(report),
      bankReconciliationSterling(report),
      bankReconciliationWarning(report),
    ].filter(Boolean).join(" "),
  });
  return new NextResponse(Buffer.from(pdf), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="Bank-reconciliation-${account.ledgerAccount.code}-${key}.pdf"`,
      "Cache-Control": "no-store",
    },
  });
});
