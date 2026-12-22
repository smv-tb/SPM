export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { booksError, invalidRequest, requireBooks } from "@/lib/books-api";
import { acknowledgeCheck } from "@/lib/accounting/year-ends";
import { yearEndAcknowledgeSchema } from "@/schemas/books";

/**
 * Accepts a checklist warning with a note. Part of closing the year, so it
 * needs the same capability as closing (Admin); no step-up.
 */
export const POST = withErrorHandler(async (req: NextRequest, { params }: { params: Promise<{ end: string }> }) => {
  const guard = await requireBooks(req, "books:close");
  if (!guard.ok) return guard.response;

  const validation = yearEndAcknowledgeSchema.safeParse(await req.json());
  if (!validation.success) return invalidRequest(validation.error.flatten());

  try {
    const { end } = await params;
    const saved = await prisma.$transaction(
      (tx) =>
        acknowledgeCheck(tx, {
          yearEnd: end,
          checkKey: validation.data.checkKey,
          note: validation.data.note,
          actor: guard.ctx.actor,
          actorName: guard.ctx.session.user?.name ?? null,
          ipAddress: guard.ctx.ipAddress,
        }),
      { timeout: 20_000 }
    );
    return NextResponse.json(saved, { status: 201 });
  } catch (error) {
    return booksError(error);
  }
});
