export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { invalidRequest, requireBooks } from "@/lib/books-api";
import { createRow, serializeEquityRow } from "@/lib/company/equity-model";
import { equityModelRowSchema } from "@/schemas/equity-model";

export const POST = withErrorHandler(async (req: NextRequest) => {
  const guard = await requireBooks(req, "company:register");
  if (!guard.ok) return guard.response;
  const validation = equityModelRowSchema.safeParse(await req.json());
  if (!validation.success) return invalidRequest(validation.error.flatten());

  const created = await prisma.$transaction((tx) => createRow(tx, validation.data, guard.ctx.actor));
  return NextResponse.json(serializeEquityRow(created), { status: 201 });
});
