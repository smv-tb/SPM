export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { booksError, invalidRequest, requireBooks } from "@/lib/books-api";
import { waiveReceipt, withdrawReceiptWaiver } from "@/lib/accounting/journal-receipts";
import { MAX_WAIVER_REASON } from "@/lib/accounting/receipts";

type RouteContext = { params: Promise<{ id: string }> };

const waiverSchema = z.object({ reason: z.string().trim().min(1).max(MAX_WAIVER_REASON) });

/** Marks a posted journal as needing no receipt, with the reason. */
export const PUT = withErrorHandler(async (req: NextRequest, { params }: RouteContext) => {
  const guard = await requireBooks(req, "books:post");
  if (!guard.ok) return guard.response;

  const { id } = await params;
  const validation = waiverSchema.safeParse(await req.json().catch(() => null));
  if (!validation.success) return invalidRequest(validation.error.flatten());
  try {
    const waiver = await prisma.$transaction(async (tx) =>
      waiveReceipt(tx, id, validation.data.reason, guard.ctx.actor)
    );
    return NextResponse.json({ reason: waiver.reason, createdAt: waiver.createdAt.toISOString() });
  } catch (error) {
    return booksError(error);
  }
});

/** Withdraws the mark: the journal goes back on the missing-receipts list. */
export const DELETE = withErrorHandler(async (req: NextRequest, { params }: RouteContext) => {
  const guard = await requireBooks(req, "books:post");
  if (!guard.ok) return guard.response;

  const { id } = await params;
  try {
    await prisma.$transaction(async (tx) => withdrawReceiptWaiver(tx, id, guard.ctx.actor));
    return NextResponse.json({ ok: true });
  } catch (error) {
    return booksError(error);
  }
});
