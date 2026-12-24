/**
 * Integration check for the balance sheet (src/lib/accounting/balance-sheet*)
 * against whatever a database holds — run it after the other checks, which
 * leave invoices, credits, payments, voids and reconciliations behind. It
 * must balance at every date, agree with the trial balance line by line,
 * break trade debtors down to the penny, and print as a PDF.
 *
 *   DATABASE_URL=postgresql://… npx tsx prisma/checks/balance-sheet.ts
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { toPence } from "@/lib/money";
import { toLedgerDate } from "@/lib/accounting/dates";
import { loadBalanceSheet } from "@/lib/accounting/balance-sheet-query";
import { balanceSheetRows } from "@/lib/accounting/balance-sheet";
import { renderReportPdf } from "@/lib/accounting/report-pdf";

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
});

let passed = 0;
const failures: string[] = [];
function check(label: string, condition: boolean, detail = "") {
  if (condition) {
    passed++;
    console.log(`  pass  ${label}`);
  } else {
    failures.push(`${label}${detail ? ` — ${detail}` : ""}`);
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

async function main() {
  console.log("\nBalance sheet check\n");
  const posted = await prisma.journalEntry.count({ where: { status: "POSTED" } });
  check("there are postings to report on", posted > 0, `${posted}`);

  for (const day of ["2025-10-31", "2026-05-31", "2026-06-15", "2026-07-31", "2026-10-31", "2026-12-31"]) {
    const sheet = await loadBalanceSheet(prisma, toLedgerDate(day));
    check(`balances as at ${day}`, sheet.balanced, `${sheet.totalAssets} vs ${sheet.totalLiabilitiesAndEquity}`);

    // Each balance-sheet account line equals that account's own ledger balance.
    const lines = sheet.sections.flatMap((s) => s.groups.flatMap((g) => g.lines)).filter((l) => l.code);
    const ledger = await prisma.journalLine.groupBy({
      by: ["accountId"],
      where: { entry: { status: "POSTED", date: { lte: toLedgerDate(day) } } },
      _sum: { debit: true, credit: true },
    });
    const accounts = new Map((await prisma.ledgerAccount.findMany()).map((a) => [a.id, a]));
    const wrong = lines.filter((l) => {
      const m = ledger.find((x) => x.accountId === l.key);
      const net = toPence(m?._sum.debit ?? 0) - toPence(m?._sum.credit ?? 0);
      return l.amount !== (accounts.get(l.key)!.type === "ASSET" ? net : -net);
    });
    check(`every line agrees with its ledger account as at ${day}`, wrong.length === 0, wrong.map((l) => l.code).join(","));

    const debtors = lines.find((l) => l.code === "1100");
    const detailSum = (debtors?.detail ?? []).reduce((s, d) => s + d.amount, 0);
    check(
      `trade debtors' breakdown adds up to the account as at ${day}`,
      !debtors?.detail || detailSum === debtors.amount,
      `${detailSum} vs ${debtors?.amount}`
    );
  }

  const [now, then] = await Promise.all([
    loadBalanceSheet(prisma, toLedgerDate("2026-12-31")),
    loadBalanceSheet(prisma, toLedgerDate("2026-06-15")),
  ]);
  const rows = balanceSheetRows([now, then]);
  check("a comparative prints two amounts on every row", rows.every((r) => r.amounts.length === 2));
  check(
    "and its last row is the two totals of liabilities and equity",
    rows.at(-1)!.amounts[0] === now.totalLiabilitiesAndEquity && rows.at(-1)!.amounts[1] === then.totalLiabilitiesAndEquity
  );

  const pdf = await renderReportPdf({
    title: "Balance sheet",
    company: { legalName: "Example Holdings Ltd", companyNumber: "00000000", placeOfRegistration: "England and Wales" },
    subtitle: "As at 31/12/26, compared with 15/06/26",
    columns: ["31/12/26", "15/06/26"],
    rows: balanceSheetRows([now, then], { includeZero: true }),
    note: "Check run.",
  });
  check("it prints as a PDF", Buffer.from(pdf.subarray(0, 5)).toString() === "%PDF-" && pdf.length > 1000);

  console.log(`\n  ${passed} passed, ${failures.length} failed\n`);
  if (failures.length > 0) {
    for (const failure of failures) console.log(`  - ${failure}`);
    process.exitCode = 1;
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    await prisma.$disconnect();
  });
