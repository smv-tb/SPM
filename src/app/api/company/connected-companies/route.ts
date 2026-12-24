export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { invalidRequest, requireBooks } from "@/lib/books-api";
import { createConnectedCompany, listConnectedCompanies } from "@/lib/accounting/connected-companies";
import { connectedCompanySchema } from "@/schemas/books";

/** Connected companies and what each owes, from the ledger. */
export const GET = withErrorHandler(async (req: NextRequest) => {
  const guard = await requireBooks(req, "company:view");
  if (!guard.ok) return guard.response;
  const includeArchived = req.nextUrl.searchParams.get("archived") === "true";
  return NextResponse.json({ companies: await listConnectedCompanies(prisma, { includeArchived }) });
});

export const POST = withErrorHandler(async (req: NextRequest) => {
  const guard = await requireBooks(req, "company:register");
  if (!guard.ok) return guard.response;
  const validation = connectedCompanySchema.safeParse(await req.json());
  if (!validation.success) return invalidRequest(validation.error.flatten());
  const created = await prisma.$transaction((tx) => createConnectedCompany(tx, validation.data, guard.ctx.actor));
  return NextResponse.json({ id: created.id }, { status: 201 });
});
