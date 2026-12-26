export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { invalidRequest, requireBooks } from "@/lib/books-api";
import { deleteScenario, serializeEquityScenario, updateScenario } from "@/lib/company/equity-model";
import { equityScenarioUpdateSchema } from "@/schemas/equity-model";

type RouteContext = { params: Promise<{ id: string }> };

export const PATCH = withErrorHandler(async (req: Request, { params }: RouteContext) => {
  const guard = await requireBooks(req, "company:register");
  if (!guard.ok) return guard.response;
  const parsed = await req.json().catch(() => null);
  const validation = equityScenarioUpdateSchema.safeParse(parsed);
  if (!validation.success) return invalidRequest(validation.error.flatten());

  const { id } = await params;
  const updated = await prisma.$transaction((tx) => updateScenario(tx, id, validation.data, guard.ctx.actor));
  return NextResponse.json(serializeEquityScenario(updated));
});

export const DELETE = withErrorHandler(async (req: NextRequest, { params }: RouteContext) => {
  const guard = await requireBooks(req, "company:register");
  if (!guard.ok) return guard.response;

  const { id } = await params;
  await prisma.$transaction((tx) => deleteScenario(tx, id, guard.ctx.actor));
  return NextResponse.json({ ok: true });
});
