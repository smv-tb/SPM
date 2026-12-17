export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { booksError, invalidRequest, requireBooks } from "@/lib/books-api";
import { createShareClass } from "@/lib/companies-house/share-register-service";
import { serializeShareClass } from "@/lib/companies-house/serialize";
import { shareClassSchema } from "@/schemas/shares";

export const GET = withErrorHandler(async (req: NextRequest) => {
  const guard = await requireBooks(req, "company:view");
  if (!guard.ok) return guard.response;
  const classes = await prisma.shareClass.findMany({ orderBy: { createdAt: "asc" } });
  return NextResponse.json({ classes: classes.map(serializeShareClass) });
});

export const POST = withErrorHandler(async (req: NextRequest) => {
  const guard = await requireBooks(req, "company:register");
  if (!guard.ok) return guard.response;
  const validation = shareClassSchema.safeParse(await req.json());
  if (!validation.success) return invalidRequest(validation.error.flatten());

  try {
    const created = await prisma.$transaction((tx) => createShareClass(tx, validation.data, guard.ctx.actor));
    return NextResponse.json(serializeShareClass(created), { status: 201 });
  } catch (error) {
    return booksError(error);
  }
});
