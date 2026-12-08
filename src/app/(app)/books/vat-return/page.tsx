export const dynamic = "force-dynamic";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { hasPermission } from "@/lib/permissions";
import { BUSINESS_TIME_ZONE } from "@/lib/constants";
import { calendarDateKey, toLedgerDate } from "@/lib/accounting/dates";
import { AccountingError } from "@/lib/accounting/errors";
import {
  listVatReturns,
  loadVatReturn,
  loadVatReturnContext,
  previewVatReturn,
  type VatReturnView,
} from "@/lib/accounting/vat-returns";
import { defaultVatPeriod } from "@/lib/accounting/vat-return";
import { VatReturnClient } from "./vat-return-client";

export default async function VatReturnPage({
  searchParams,
}: {
  searchParams: Promise<{ from?: string; to?: string; id?: string }>;
}) {
  const session = await auth();
  if (!session) redirect("/login");
  if (!hasPermission(session, "books:view")) redirect("/dashboard");

  const query = await searchParams;
  const today = calendarDateKey(new Date(), BUSINESS_TIME_ZONE);
  const [returns, context] = await Promise.all([listVatReturns(prisma), loadVatReturnContext(prisma)]);
  const period = defaultVatPeriod(today, context.filedTo);
  const from = query.from || period.from;
  const to = query.to || period.to;

  let result: { error: string } | { view: VatReturnView } ;
  try {
    if (query.id) {
      const view = await loadVatReturn(prisma, query.id);
      result = view ? { view } : { error: "That VAT return was not found." };
    } else {
      result = { view: await previewVatReturn(prisma, toLedgerDate(from), toLedgerDate(to)) };
    }
  } catch (error) {
    if (!(error instanceof AccountingError) && !(error instanceof RangeError)) throw error;
    result = { error: error instanceof AccountingError ? error.message : "Those dates are not valid." };
  }

  return (
    <VatReturnClient
      key={query.id ?? `${from}:${to}`}
      from={from}
      to={to}
      today={today}
      result={result}
      returns={returns}
      context={context}
      canFile={hasPermission(session, "books:approve")}
    />
  );
}
