export const dynamic = "force-dynamic";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { hasPermission } from "@/lib/permissions";
import { calendarDateKey, ledgerDateKey, toLedgerDate } from "@/lib/accounting/dates";
import { loadShareRegister } from "@/lib/companies-house/share-register-query";
import { serializeShareClass, serializeShareEvent, serializeShareMember } from "@/lib/companies-house/serialize";
import { SharesClient } from "./shares-client";

const EVENT_LIMIT = 200;

function validAsAt(raw: string | undefined): string {
  if (!raw) return calendarDateKey();
  try {
    return ledgerDateKey(toLedgerDate(raw));
  } catch {
    return calendarDateKey();
  }
}

export default async function SharesPage({ searchParams }: { searchParams: Promise<{ asAt?: string }> }) {
  const session = await auth();
  if (!session) redirect("/login");
  if (!hasPermission(session, "company:view")) redirect("/dashboard");

  const asAt = validAsAt((await searchParams).asAt);

  const [register, classes, members, events, eventCount, banks] = await Promise.all([
    loadShareRegister(prisma, asAt),
    prisma.shareClass.findMany({ orderBy: { createdAt: "asc" } }),
    prisma.shareMember.findMany({ orderBy: { name: "asc" } }),
    prisma.shareEvent.findMany({ orderBy: [{ date: "desc" }, { seq: "desc" }], take: EVENT_LIMIT }),
    prisma.shareEvent.count(),
    prisma.ledgerAccount.findMany({
      where: { type: "ASSET", code: { startsWith: "12" }, isArchived: false },
      orderBy: { code: "asc" },
      select: { id: true, code: true, name: true },
    }),
  ]);

  return (
    <SharesClient
      asAt={asAt}
      today={calendarDateKey()}
      register={register}
      classes={classes.map(serializeShareClass)}
      members={members.map(serializeShareMember)}
      events={events.map(serializeShareEvent)}
      eventCount={eventCount}
      banks={banks}
      canEdit={hasPermission(session, "company:register")}
    />
  );
}
