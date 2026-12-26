export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { invalidRequest, requireBooks } from "@/lib/books-api";
import { createScenario, listEquityScenarios, serializeEquityScenario } from "@/lib/company/equity-model";
import { equityScenarioSchema } from "@/schemas/equity-model";

export const GET = withErrorHandler(async (req: NextRequest) => {
  const guard = await requireBooks(req, "company:view");
  if (!guard.ok) return guard.response;
  const scenarios = await listEquityScenarios(prisma);
  return NextResponse.json({ scenarios: scenarios.map(serializeEquityScenario) });
});

export const POST = withErrorHandler(async (req: NextRequest) => {
  const guard = await requireBooks(req, "company:register");
  if (!guard.ok) return guard.response;
  const parsed = await req.json().catch(() => null);
  const validation = equityScenarioSchema.safeParse(parsed);
  if (!validation.success) return invalidRequest(validation.error.flatten());

  const created = await prisma.$transaction((tx) => createScenario(tx, validation.data, guard.ctx.actor));
  return NextResponse.json(serializeEquityScenario({ ...created, rows: [] }), { status: 201 });
});
