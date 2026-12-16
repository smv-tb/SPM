export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { booksError, invalidRequest, requireBooks } from "@/lib/books-api";
import { updateShareMember } from "@/lib/companies-house/share-register-service";
import { serializeShareMember } from "@/lib/companies-house/serialize";
import { shareMemberUpdateSchema } from "@/schemas/shares";

type RouteContext = { params: Promise<{ id: string }> };

export const PATCH = withErrorHandler(async (req: NextRequest, { params }: RouteContext) => {
  const guard = await requireBooks(req, "company:register");
  if (!guard.ok) return guard.response;
  const validation = shareMemberUpdateSchema.safeParse(await req.json());
  if (!validation.success) return invalidRequest(validation.error.flatten());

  const { id } = await params;
  try {
    const updated = await prisma.$transaction((tx) => updateShareMember(tx, id, validation.data, guard.ctx.actor));
    return NextResponse.json(serializeShareMember(updated));
  } catch (error) {
    return booksError(error);
  }
});
