export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { booksError, requireBooks } from "@/lib/books-api";
import { toLedgerDate } from "@/lib/accounting/dates";
import { AccountingError } from "@/lib/accounting/errors";
import { previewVatReturn } from "@/lib/accounting/vat-returns";
import { vatReturnCsv, vatReturnFilename } from "@/lib/accounting/vat-return-csv";

/** The return for `from`–`to` as it would be filed now; `format=csv` downloads it. */
export const GET = withErrorHandler(async (req: NextRequest) => {
  const guard = await requireBooks(req, "books:view");
  if (!guard.ok) return guard.response;
  try {
    const params = req.nextUrl.searchParams;
    const from = params.get("from");
    const to = params.get("to");
    if (!from || !to) throw new AccountingError("INVALID_PERIOD", "Choose the period's first and last day", 400);
    const preview = await previewVatReturn(prisma, toLedgerDate(from), toLedgerDate(to));
    if (params.get("format") === "csv") {
      return new NextResponse(vatReturnCsv(preview), {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${vatReturnFilename(preview)}"`,
          "Cache-Control": "no-store",
        },
      });
    }
    return NextResponse.json(preview);
  } catch (error) {
    return booksError(error);
  }
});
