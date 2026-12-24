export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { requireBooks } from "@/lib/books-api";
import { removeCompanyDocument } from "@/lib/accounting/connected-companies";
import { attachmentDisposition } from "@/lib/accounting/bill-attachment";

type RouteContext = { params: Promise<{ id: string; documentId: string }> };

/**
 * The stored document, always as a download: the browser saves it rather than
 * opening it in our origin, and the sandbox CSP stops it running anything if
 * it is opened anyway (next.config.mjs sets that CSP for this path too).
 */
export const GET = withErrorHandler(async (req: NextRequest, { params }: RouteContext) => {
  const guard = await requireBooks(req, "company:view");
  if (!guard.ok) return guard.response;

  const { id, documentId } = await params;
  const document = await prisma.connectedDocument.findFirst({ where: { id: documentId, companyId: id } });
  if (!document) return NextResponse.json({ error: "Document not found" }, { status: 404 });

  return new NextResponse(new Uint8Array(document.data), {
    headers: {
      "Content-Type": document.contentType,
      "Content-Length": String(document.size),
      "Content-Disposition": attachmentDisposition(document.fileName),
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cache-Control": "private, no-store",
    },
  });
});

/** Only the uploader's own file within 24 hours. */
export const DELETE = withErrorHandler(async (req: NextRequest, { params }: RouteContext) => {
  const guard = await requireBooks(req, "company:register");
  if (!guard.ok) return guard.response;

  const { id, documentId } = await params;
  await prisma.$transaction((tx) => removeCompanyDocument(tx, id, documentId, guard.ctx.actor));
  return NextResponse.json({ ok: true });
});
