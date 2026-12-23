export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { invalidRequest, requireBooks } from "@/lib/books-api";
import { parseRate } from "@/lib/accounting/input";
import { reconcileWithConnectedCompany } from "@/lib/accounting/reconciliation";
import { reconcileConnectedSchema } from "@/schemas/books";

type RouteContext = { params: Promise<{ id: string }> };

/** Records a statement line as a loan, shares or a dividend with a connected company, and matches it. */
export const POST = withErrorHandler(async (req: NextRequest, { params }: RouteContext) => {
  const guard = await requireBooks(req, "books:post");
  if (!guard.ok) return guard.response;
  const { id } = await params;
  const validation = reconcileConnectedSchema.safeParse(await req.json());
  if (!validation.success) return invalidRequest(validation.error.flatten());
  const { exchangeRate, ...data } = validation.data;
  const rate = exchangeRate == null || String(exchangeRate).trim() === "" ? null : parseRate(exchangeRate);
  const result = await prisma.$transaction((tx) =>
    reconcileWithConnectedCompany(tx, { bankAccountId: id, ...data, exchangeRate: rate }, guard.ctx.actor)
  );
  return NextResponse.json({ id: result.reconciliation.id, journalEntryId: result.journalEntryId }, { status: 201 });
});
