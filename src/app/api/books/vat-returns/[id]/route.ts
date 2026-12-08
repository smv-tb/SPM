export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { booksError, requireBooks } from "@/lib/books-api";
import { loadVatReturn } from "@/lib/accounting/vat-returns";
import { vatReturnCsv, vatReturnFilename } from "@/lib/accounting/vat-return-csv";

/** A filed return with its drill-down; `format=csv` downloads it. */
export const GET = withErrorHandler(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const guard = await requireBooks(req, "books:view");
  if (!guard.ok) return guard.response;
  try {
    const { id } = await params;
    const view = await loadVatReturn(prisma, id);
    if (!view) return NextResponse.json({ error: "VAT return not found" }, { status: 404 });
    if (req.nextUrl.searchParams.get("format") === "csv") {
      return new NextResponse(vatReturnCsv(view), {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${vatReturnFilename(view)}"`,
          "Cache-Control": "no-store",
        },
      });
    }
    return NextResponse.json(view);
  } catch (error) {
    return booksError(error);
  }
});
