export const dynamic = "force-dynamic";
import { notFound, redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { hasPermission } from "@/lib/permissions";
import { toPence } from "@/lib/money";
import { serializeLine } from "@/lib/accounting/serialize";
import { ledgerDateKey } from "@/lib/accounting/dates";
import { journalDocument, journalDocumentInclude, receiptMeta } from "@/lib/accounting/journal-receipts";
import { lineNeedsReceipt, NO_RECEIPT_SOURCES, receiptRefusal } from "@/lib/accounting/receipts";
import { loadBooksYear } from "@/lib/accounting/year-end-query";
import { JournalDetailClient, type JournalDetail } from "./journal-detail-client";

interface PageProps {
  params: Promise<{ id: string }>;
}

export default async function JournalPage({ params }: PageProps) {
  const session = await auth();
  if (!session) redirect("/login");
  if (!hasPermission(session, "books:view")) redirect("/dashboard");

  const { id } = await params;
  const [entry, accounts, companies, year] = await Promise.all([
    prisma.journalEntry.findUnique({
      where: { id },
      include: {
        lines: {
          orderBy: { lineNumber: "asc" },
          include: {
            account: { select: { code: true, name: true, type: true, connectedRole: true } },
            connectedCompany: { select: { name: true } },
          },
        },
        reversedBy: { select: { id: true, number: true } },
        createdBy: { select: { name: true } },
        postedBy: { select: { name: true } },
        ...journalDocumentInclude,
        bill: { select: { id: true, _count: { select: { attachments: true } } } },
        attachments: {
          select: { ...receiptMeta, uploadedBy: { select: { name: true } } },
          orderBy: { createdAt: "asc" },
        },
        receiptWaiver: { include: { createdBy: { select: { name: true } } } },
      },
    }),
    prisma.ledgerAccount.findMany({
      where: { isArchived: false },
      select: { id: true, code: true, name: true, type: true, connectedRole: true },
      orderBy: { code: "asc" },
    }),
    prisma.connectedCompany.findMany({
      where: { isArchived: false },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    }),
    loadBooksYear(prisma),
  ]);

  if (!entry) notFound();

  const document = journalDocument(entry);
  const receipts = {
    refusal: receiptRefusal({ sourceType: entry.sourceType, document }),
    bill: entry.bill ? { id: entry.bill.id, attachments: entry.bill._count.attachments } : null,
    spends:
      !(NO_RECEIPT_SOURCES as readonly string[]).includes(entry.sourceType) &&
      entry.lines.some((line) => lineNeedsReceipt({ debit: toPence(line.debit), account: line.account })),
    receipts: entry.attachments.map((a) => ({
      id: a.id,
      fileName: a.fileName,
      contentType: a.contentType,
      size: a.size,
      createdAt: a.createdAt.toISOString(),
      uploadedById: a.uploadedById,
      uploadedByName: a.uploadedBy?.name ?? null,
    })),
    waiver: entry.receiptWaiver
      ? {
          reason: entry.receiptWaiver.reason,
          createdAt: entry.receiptWaiver.createdAt.toISOString(),
          createdByName: entry.receiptWaiver.createdBy?.name ?? null,
        }
      : null,
  };

  const detail: JournalDetail = {
    id: entry.id,
    number: entry.number,
    date: ledgerDateKey(entry.date),
    memo: entry.memo,
    reference: entry.reference,
    status: entry.status,
    sourceType: entry.sourceType,
    reversesId: entry.reversesId,
    reversedBy: entry.reversedBy,
    postedAt: entry.postedAt?.toISOString() ?? null,
    postedByName: entry.postedBy?.name ?? null,
    createdByName: entry.createdBy?.name ?? null,
    lines: entry.lines.map((line) => ({
      ...serializeLine(line),
      accountCode: line.account.code,
      accountName: line.account.name,
    })),
  };

  return (
    <JournalDetailClient
      entry={detail}
      accounts={accounts}
      companies={companies}
      canPost={hasPermission(session, "books:post")}
      year={year}
      receipts={receipts}
      currentUserId={session.user?.id ?? null}
    />
  );
}
