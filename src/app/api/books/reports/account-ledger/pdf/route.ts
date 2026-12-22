export const dynamic = "force-dynamic";
export const runtime = "nodejs";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { booksError, requireBooks } from "@/lib/books-api";
import { COMPANY_SETTINGS_ID } from "@/lib/accounting/posting";
import { loadFullAccountLedger } from "@/lib/accounting/account-ledger-query";
import { ledgerExportRequest } from "@/lib/accounting/account-ledger-request";
import {
  ACCOUNT_LEDGER_COLUMNS,
  accountLedgerFilename,
  accountLedgerRows,
  accountLedgerSubtitle,
} from "@/lib/accounting/account-ledger-export";
import { renderReportPdf } from "@/lib/accounting/report-pdf";

/** Every posted movement on one account in the window, as a PDF. */
export const GET = withErrorHandler(async (req: NextRequest) => {
  const guard = await requireBooks(req, "books:view");
  if (!guard.ok) return guard.response;
  try {
    const { accountId, account, window } = await ledgerExportRequest(prisma, req.nextUrl.searchParams);
    const [ledger, settings] = await Promise.all([
      loadFullAccountLedger(prisma, { accountId, ...window }),
      prisma.companySettings.findUnique({ where: { id: COMPANY_SETTINGS_ID } }),
    ]);
    const pdf = await renderReportPdf({
      title: "Account ledger",
      company: {
        legalName: settings?.legalName ?? "",
        companyNumber: settings?.companyNumber ?? null,
        placeOfRegistration: settings?.placeOfRegistration ?? null,
      },
      subtitle: accountLedgerSubtitle(account, window),
      columns: ACCOUNT_LEDGER_COLUMNS,
      rows: accountLedgerRows(account, ledger, window),
      note: `Balances are shown ${account.sign === 1 ? "debit" : "credit"} positive, the account's natural side.`,
    });
    return new NextResponse(Buffer.from(pdf), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `inline; filename="${accountLedgerFilename(account, window, "pdf")}"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return booksError(error);
  }
});
