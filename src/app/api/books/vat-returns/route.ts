export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { booksError, invalidRequest, requireBooks } from "@/lib/books-api";
import { toLedgerDate } from "@/lib/accounting/dates";
import { fileVatReturn, listVatReturns, loadVatReturnContext } from "@/lib/accounting/vat-returns";
import { vatReturnFileSchema } from "@/schemas/books";

/** Filed VAT returns, newest first, with where the next one starts. */
export const GET = withErrorHandler(async (req: NextRequest) => {
  const guard = await requireBooks(req, "books:view");
  if (!guard.ok) return guard.response;
  try {
    const [returns, context] = await Promise.all([listVatReturns(prisma), loadVatReturnContext(prisma)]);
    return NextResponse.json({ returns, context });
  } catch (error) {
    return booksError(error);
  }
});

/**
 * Marks a return as filed. The accountant submits it to HMRC with their own
 * software (roadmap: no MTD submission in the app); this records the figures
 * sent and claims the lines behind them.
 */
export const POST = withErrorHandler(async (req: NextRequest) => {
  const guard = await requireBooks(req, "books:approve");
  if (!guard.ok) return guard.response;

  const validation = vatReturnFileSchema.safeParse(await req.json());
  if (!validation.success) return invalidRequest(validation.error.flatten());
  const data = validation.data;

  try {
    const filed = await prisma.$transaction((tx) =>
      fileVatReturn(tx, {
        from: toLedgerDate(data.from),
        to: toLedgerDate(data.to),
        reference: data.reference ?? null,
        expected: data.expected,
        actor: guard.ctx.actor,
        actorName: guard.ctx.session.user?.name ?? null,
        ipAddress: guard.ctx.ipAddress,
      })
    );
    return NextResponse.json(filed, { status: 201 });
  } catch (error) {
    return booksError(error);
  }
});
