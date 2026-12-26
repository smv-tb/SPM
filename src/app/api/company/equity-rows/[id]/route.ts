export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { invalidRequest, requireBooks } from "@/lib/books-api";
import { deleteRow, serializeEquityRow, updateRow } from "@/lib/company/equity-model";
import { equityModelRowUpdateSchema } from "@/schemas/equity-model";

type RouteContext = { params: Promise<{ id: string }> };

export const PATCH = withErrorHandler(async (req: Request, { params }: RouteContext) => {
  const guard = await requireBooks(req, "company:register");
  if (!guard.ok) return guard.response;
  const parsed = await req.json().catch(() => null);
  const validation = equityModelRowUpdateSchema.safeParse(parsed);
  if (!validation.success) return invalidRequest(validation.error.flatten());

  const { id } = await params;
  const updated = await prisma.$transaction((tx) => updateRow(tx, id, validation.data, guard.ctx.actor));
  return NextResponse.json(serializeEquityRow(updated));
});

export const DELETE = withErrorHandler(async (req: NextRequest, { params }: RouteContext) => {
  const guard = await requireBooks(req, "company:register");
  if (!guard.ok) return guard.response;

  const { id } = await params;
  await prisma.$transaction((tx) => deleteRow(tx, id, guard.ctx.actor));
  return NextResponse.json({ ok: true });
});
