export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-errors";
import { invalidRequest, requireBooks } from "@/lib/books-api";
import { toLedgerDate } from "@/lib/accounting/dates";
import { allotShares, cancelShares, subdivideShares, transferShares } from "@/lib/companies-house/share-register-service";
import { serializeShareEvent } from "@/lib/companies-house/serialize";
import { shareEventSchema } from "@/schemas/shares";

const PAGE_SIZE = 100;

export const GET = withErrorHandler(async (req: NextRequest) => {
  const guard = await requireBooks(req, "company:view");
  if (!guard.ok) return guard.response;

  const params = req.nextUrl.searchParams;
  const classId = params.get("classId");
  const memberId = params.get("memberId");
  const page = Math.max(1, parseInt(params.get("page") ?? "1", 10) || 1);
  const where = {
    ...(classId ? { classId } : {}),
    ...(memberId ? { OR: [{ memberId }, { fromMemberId: memberId }, { toMemberId: memberId }] } : {}),
  };

  const [total, events] = await Promise.all([
    prisma.shareEvent.count({ where }),
    prisma.shareEvent.findMany({
      where,
      orderBy: [{ date: "desc" }, { seq: "desc" }],
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
    }),
  ]);
  return NextResponse.json({ events: events.map(serializeShareEvent), total, page, pageSize: PAGE_SIZE });
});

export const POST = withErrorHandler(async (req: NextRequest) => {
  const guard = await requireBooks(req, "company:register");
  if (!guard.ok) return guard.response;
  const validation = shareEventSchema.safeParse(await req.json());
  if (!validation.success) return invalidRequest(validation.error.flatten());
  const data = validation.data;

  const event = await prisma.$transaction((tx) => {
    const date = toLedgerDate(data.date);
    switch (data.kind) {
      case "ALLOTMENT":
        return allotShares(tx, { ...data, date }, guard.ctx.actor);
      case "TRANSFER":
        return transferShares(tx, { ...data, date }, guard.ctx.actor);
      case "CANCELLATION":
        return cancelShares(tx, { ...data, date }, guard.ctx.actor);
      case "SUBDIVISION":
        return subdivideShares(tx, { ...data, date }, guard.ctx.actor);
    }
  });
  return NextResponse.json(serializeShareEvent(event), { status: 201 });
});
