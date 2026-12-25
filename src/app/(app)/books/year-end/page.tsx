export const dynamic = "force-dynamic";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { hasPermission } from "@/lib/permissions";
import { AccountingError } from "@/lib/accounting/errors";
import { listFinancialYears, loadYearEnd, type YearEndView } from "@/lib/accounting/year-end-query";
import { YearEndClient } from "./year-end-client";

/**
 * Year end (Phase 9): one financial year at a time, its checklist worked out
 * now. Defaults to the oldest year that has ended and is still open — the one
 * to close next — or the current year when none has.
 */
export default async function YearEndPage({ searchParams }: { searchParams: Promise<{ year?: string }> }) {
  const session = await auth();
  if (!session) redirect("/login");
  if (!hasPermission(session, "books:view")) redirect("/dashboard");

  const query = await searchParams;
  const years = await listFinancialYears(prisma);
  const next = [...years].reverse().find((y) => y.ended && y.status === "OPEN") ?? years[0];
  const end = query.year ?? next.end;

  let result: { view: YearEndView } | { error: string };
  try {
    result = { view: await loadYearEnd(prisma, end) };
  } catch (error) {
    if (!(error instanceof AccountingError)) throw error;
    result = { error: error.message };
  }

  return (
    <YearEndClient
      key={end}
      years={years}
      selected={end}
      result={result}
      canAcknowledge={hasPermission(session, "books:close")}
      canPost={hasPermission(session, "books:post")}
    />
  );
}
