export const dynamic = "force-dynamic";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { hasPermission } from "@/lib/permissions";
import { BUSINESS_TIME_ZONE } from "@/lib/constants";
import { calendarDateKey, financialYearContaining, ledgerDateKey, toLedgerDate } from "@/lib/accounting/dates";
import { COMPANY_SETTINGS_ID } from "@/lib/accounting/posting";
import { loadMissingReceipts } from "@/lib/accounting/receipts-query";
import { ReceiptsClient } from "./receipts-client";

interface PageProps {
  searchParams: Promise<{ from?: string; to?: string; period?: string }>;
}

/**
 * Posted spending with no proof attached. Defaults to the current financial
 * year; `?period=all` shows every year (HMRC expects six years of records).
 */
export default async function MissingReceiptsPage({ searchParams }: PageProps) {
  const session = await auth();
  if (!session) redirect("/login");
  if (!hasPermission(session, "books:view")) redirect("/dashboard");

  const params = await searchParams;
  const parse = (value?: string) => {
    if (!value) return null;
    try {
      return toLedgerDate(value);
    } catch {
      return null;
    }
  };
  let from = parse(params.from);
  const to = parse(params.to);
  const all = params.period === "all";
  if (!from && !to && !all) {
    const settings = await prisma.companySettings.findUnique({ where: { id: COMPANY_SETTINGS_ID } });
    if (settings) {
      from = financialYearContaining(
        toLedgerDate(calendarDateKey(new Date(), BUSINESS_TIME_ZONE)),
        settings.yearStartMonth,
        settings.yearStartDay
      ).start;
    }
  }

  const rows = await loadMissingReceipts(prisma, { from, to });

  return (
    <ReceiptsClient
      rows={rows}
      filters={{ from: from ? ledgerDateKey(from) : "", to: to ? ledgerDateKey(to) : "", all }}
      canEdit={hasPermission(session, "books:post")}
    />
  );
}
