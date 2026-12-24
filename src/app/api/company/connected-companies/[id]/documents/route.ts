export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { invalidRequest, requireBooks } from "@/lib/books-api";
import { AccountingError } from "@/lib/accounting/errors";
import { addCompanyDocument } from "@/lib/accounting/connected-companies";
import { MAX_ATTACHMENT_BYTES } from "@/lib/accounting/bill-attachment";
import { connectedDocumentKindSchema } from "@/schemas/books";

type RouteContext = { params: Promise<{ id: string }> };

/**
 * Files paperwork against a connected company (multipart fields `file` and
 * `kind`). Held in memory, checked by its own bytes, and stored with the
 * company — never written to disk or opened.
 */
export const POST = withErrorHandler(async (req: NextRequest, { params }: RouteContext) => {
  const guard = await requireBooks(req, "company:register");
  if (!guard.ok) return guard.response;

  const { id } = await params;
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    throw new AccountingError("BAD_UPLOAD", "Send the document as a file upload", 400);
  }
  const file = form.get("file");
  if (!(file instanceof File)) throw new AccountingError("BAD_UPLOAD", "Choose a file to attach", 400);
  const kind = connectedDocumentKindSchema.safeParse(form.get("kind"));
  if (!kind.success) return invalidRequest(kind.error.flatten());
  // Refuse before reading the bytes into memory.
  if (file.size > MAX_ATTACHMENT_BYTES) throw new AccountingError("BAD_FILE", "The file is larger than 5 MB", 422);

  const bytes = new Uint8Array(await file.arrayBuffer());
  const document = await prisma.$transaction((tx) =>
    addCompanyDocument(tx, id, { kind: kind.data, fileName: file.name, bytes }, guard.ctx.actor)
  );
  return NextResponse.json({ id: document.id, fileName: document.fileName }, { status: 201 });
});
