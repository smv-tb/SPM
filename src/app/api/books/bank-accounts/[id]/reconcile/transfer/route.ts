export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { invalidRequest, requireBooks } from "@/lib/books-api";
import { fromRate } from "@/lib/currency";
import { parseAmount } from "@/lib/accounting/input";
import { reconcileTransfer } from "@/lib/accounting/reconciliation";
import { reconcileTransferSchema } from "@/schemas/books";

type RouteContext = { params: Promise<{ id: string }> };

/** Records a statement line as a transfer to or from our account in another currency, and matches it. */
export const POST = withErrorHandler(async (req: NextRequest, { params }: RouteContext) => {
  const guard = await requireBooks(req, "books:post");
  if (!guard.ok) return guard.response;
  const { id } = await params;
  const validation = reconcileTransferSchema.safeParse(await req.json());
  if (!validation.success) return invalidRequest(validation.error.flatten());
  const { otherAmount, ...data } = validation.data;
  const amount = otherAmount == null || String(otherAmount).trim() === "" ? null : parseAmount(otherAmount);
  const result = await prisma.$transaction((tx) =>
    reconcileTransfer(tx, { bankAccountId: id, ...data, otherAmount: amount }, guard.ctx.actor)
  );
  return NextResponse.json(
    { id: result.reconciliation.id, journalEntryId: result.journalEntryId, exchangeRate: fromRate(result.rate) },
    { status: 201 }
  );
});
