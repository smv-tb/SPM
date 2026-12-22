export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { booksError, requireBooks } from "@/lib/books-api";
import { loadFullAccountLedger } from "@/lib/accounting/account-ledger-query";
import { ledgerExportRequest } from "@/lib/accounting/account-ledger-request";
import { accountLedgerCsv, accountLedgerFilename } from "@/lib/accounting/account-ledger-export";

/** Every posted movement on one account in the window, as CSV with exact decimals. */
export const GET = withErrorHandler(async (req: NextRequest) => {
  const guard = await requireBooks(req, "books:view");
  if (!guard.ok) return guard.response;
  try {
    const { accountId, account, window } = await ledgerExportRequest(prisma, req.nextUrl.searchParams);
    const ledger = await loadFullAccountLedger(prisma, { accountId, ...window });
    // The BOM makes Excel read the file as UTF-8, so "£" doesn't arrive as "Â£".
    return new NextResponse("\uFEFF" + accountLedgerCsv(account, ledger, window), {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${accountLedgerFilename(account, window, "csv")}"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return booksError(error);
  }
});
