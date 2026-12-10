export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { booksError, requireBooks } from "@/lib/books-api";
import { removeJournalReceipt } from "@/lib/accounting/journal-receipts";
import { attachmentDisposition } from "@/lib/accounting/bill-attachment";

type RouteContext = { params: Promise<{ id: string; attachmentId: string }> };

/**
 * The stored receipt, always as a download: the browser saves it rather than
 * opening it in our origin, and the sandbox CSP stops it running anything if
 * it is opened anyway (next.config.mjs sets that CSP for this path too).
 */
export const GET = withErrorHandler(async (req: NextRequest, { params }: RouteContext) => {
  const guard = await requireBooks(req, "books:view");
  if (!guard.ok) return guard.response;

  const { id, attachmentId } = await params;
  const receipt = await prisma.journalAttachment.findFirst({ where: { id: attachmentId, entryId: id } });
  if (!receipt) return NextResponse.json({ error: "Receipt not found" }, { status: 404 });

  return new NextResponse(new Uint8Array(receipt.data), {
    headers: {
      "Content-Type": receipt.contentType,
      "Content-Length": String(receipt.size),
      "Content-Disposition": attachmentDisposition(receipt.fileName),
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cache-Control": "private, no-store",
    },
  });
});

/** Only while the journal is a draft, or the uploader's own file within 24 hours. */
export const DELETE = withErrorHandler(async (req: NextRequest, { params }: RouteContext) => {
  const guard = await requireBooks(req, "books:post");
  if (!guard.ok) return guard.response;

  const { id, attachmentId } = await params;
  try {
    await prisma.$transaction(async (tx) => removeJournalReceipt(tx, id, attachmentId, guard.ctx.actor));
    return NextResponse.json({ ok: true });
  } catch (error) {
    return booksError(error);
  }
});
