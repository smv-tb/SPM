export const dynamic = "force-dynamic";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { BUSINESS_TIME_ZONE } from "@/lib/constants";
import { hasPermission } from "@/lib/permissions";
import { calendarDateKey, ledgerDateKey, toLedgerDate } from "@/lib/accounting/dates";
import { latestRate, type RateOffer } from "@/lib/accounting/exchange-rates";
import { loadForeignBalances, loadRuns } from "@/lib/accounting/revaluation-query";
import { exchangeAccount } from "@/lib/accounting/revaluations";
import { RevaluationClient } from "./revaluation-client";

/** The last day of the month before `today`: the period end most likely wanted. */
function lastMonthEnd(today: string): string {
  const [year, month] = today.split("-").map(Number);
  return ledgerDateKey(new Date(Date.UTC(year, month - 1, 0)));
}

function readDate(value: string | undefined, today: string): string {
  if (!value) return lastMonthEnd(today);
  try {
    return ledgerDateKey(toLedgerDate(value));
  } catch {
    return lastMonthEnd(today);
  }
}

export default async function RevaluationPage({ searchParams }: { searchParams: Promise<{ date?: string }> }) {
  const session = await auth();
  if (!session) redirect("/login");
  if (!hasPermission(session, "books:view")) redirect("/dashboard");

  const today = calendarDateKey(new Date(), BUSINESS_TIME_ZONE);
  const date = readDate((await searchParams).date, today);
  const asAt = toLedgerDate(date);
  const [balances, runs, account] = await Promise.all([
    loadForeignBalances(prisma, asAt),
    loadRuns(prisma),
    exchangeAccount(prisma),
  ]);
  const currencies = [...new Set(balances.map((b) => b.currency))];
  const offers = (await Promise.all(currencies.map((c) => latestRate(prisma, c, asAt)))).filter(
    (o): o is RateOffer => o !== null
  );

  return (
    <RevaluationClient
      // A new day is a new form: a rate typed for one means nothing for another.
      key={date}
      date={date}
      today={today}
      balances={balances}
      offers={offers}
      runs={runs}
      exchangeAccount={`${account.code} ${account.name}`}
      canPost={hasPermission(session, "books:post")}
    />
  );
}
