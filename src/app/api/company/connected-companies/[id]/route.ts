export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { invalidRequest, requireBooks } from "@/lib/books-api";
import { deleteConnectedCompany, updateConnectedCompany } from "@/lib/accounting/connected-companies";
import { connectedCompanyUpdateSchema } from "@/schemas/books";

type RouteContext = { params: Promise<{ id: string }> };

export const PATCH = withErrorHandler(async (req: NextRequest, { params }: RouteContext) => {
  const guard = await requireBooks(req, "company:register");
  if (!guard.ok) return guard.response;
  const { id } = await params;
  const validation = connectedCompanyUpdateSchema.safeParse(await req.json());
  if (!validation.success) return invalidRequest(validation.error.flatten());
  const updated = await prisma.$transaction((tx) => updateConnectedCompany(tx, id, validation.data, guard.ctx.actor));
  return NextResponse.json({ id: updated.id });
});

/** Only one with nothing in the books; otherwise it is archived. */
export const DELETE = withErrorHandler(async (req: NextRequest, { params }: RouteContext) => {
  const guard = await requireBooks(req, "company:register");
  if (!guard.ok) return guard.response;
  const { id } = await params;
  await prisma.$transaction((tx) => deleteConnectedCompany(tx, id, guard.ctx.actor));
  return NextResponse.json({ ok: true });
});
