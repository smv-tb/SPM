export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { booksError, invalidRequest, requireBooks } from "@/lib/books-api";
import { createShareMember } from "@/lib/companies-house/share-register-service";
import { serializeShareMember } from "@/lib/companies-house/serialize";
import { shareMemberSchema } from "@/schemas/shares";

export const GET = withErrorHandler(async (req: NextRequest) => {
  const guard = await requireBooks(req, "company:view");
  if (!guard.ok) return guard.response;
  const members = await prisma.shareMember.findMany({ orderBy: { name: "asc" } });
  return NextResponse.json({ members: members.map(serializeShareMember) });
});

export const POST = withErrorHandler(async (req: NextRequest) => {
  const guard = await requireBooks(req, "company:register");
  if (!guard.ok) return guard.response;
  const validation = shareMemberSchema.safeParse(await req.json());
  if (!validation.success) return invalidRequest(validation.error.flatten());

  try {
    const created = await prisma.$transaction((tx) => createShareMember(tx, validation.data, guard.ctx.actor));
    return NextResponse.json(serializeShareMember(created), { status: 201 });
  } catch (error) {
    return booksError(error);
  }
});
