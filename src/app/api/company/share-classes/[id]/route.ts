export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { booksError, invalidRequest, requireBooks } from "@/lib/books-api";
import { updateShareClass } from "@/lib/companies-house/share-register-service";
import { serializeShareClass } from "@/lib/companies-house/serialize";
import { shareClassUpdateSchema } from "@/schemas/shares";

type RouteContext = { params: Promise<{ id: string }> };

export const PATCH = withErrorHandler(async (req: NextRequest, { params }: RouteContext) => {
  const guard = await requireBooks(req, "company:register");
  if (!guard.ok) return guard.response;
  const validation = shareClassUpdateSchema.safeParse(await req.json());
  if (!validation.success) return invalidRequest(validation.error.flatten());

  const { id } = await params;
  try {
    const updated = await prisma.$transaction((tx) => updateShareClass(tx, id, validation.data, guard.ctx.actor));
    return NextResponse.json(serializeShareClass(updated));
  } catch (error) {
    return booksError(error);
  }
});
