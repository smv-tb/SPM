/**
 * Integration check for the profit and loss (src/lib/accounting/profit-and-loss*)
 * against whatever a database holds — run it after the other checks, which
 * leave invoices, credits, payments and voids behind. Periods must add up,
 * the figures must agree with the trial balance and the balance sheet, and
 * it must print as a PDF. (Posted lines are immutable, so the project / phase
 * filter is covered by the HTTP check, which posts tagged lines itself.)
 *
 *   DATABASE_URL=postgresql://… npx tsx prisma/checks/profit-and-loss.ts
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { toLedgerDate } from "@/lib/accounting/dates";
import { loadProfitAndLoss } from "@/lib/accounting/profit-and-loss-query";
import { profitAndLossRows } from "@/lib/accounting/profit-and-loss";
import { loadBalanceSheet } from "@/lib/accounting/balance-sheet-query";
import { loadTrialBalance } from "@/lib/accounting/trial-balance-query";
import { renderReportPdf } from "@/lib/accounting/report-pdf";
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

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

const day = toLedgerDate;

async function main() {
  console.log("\nProfit and loss check\n");
  const posted = await prisma.journalEntry.count({ where: { status: "POSTED" } });
  check("there are postings to report on", posted > 0, `${posted}`);

  const START = day("2000-01-01");
  const END = day("2099-12-31");
  const all = await loadProfitAndLoss(prisma, START, END);
  check("income and expense add up to net profit", all.netProfit === all.income - all.costOfSales - all.expenses);

  // Adjacent periods add up to the whole.
  const first = await loadProfitAndLoss(prisma, START, day("2026-06-30"));
  const second = await loadProfitAndLoss(prisma, day("2026-07-01"), END);
  check("two adjacent periods add up to the whole", first.netProfit + second.netProfit === all.netProfit, `${first.netProfit}+${second.netProfit} vs ${all.netProfit}`);
  check("so does income", first.income + second.income === all.income);

  // Agrees with the trial balance: income/expense accounts' net balances.
  const tb = await loadTrialBalance(prisma, END, { includeZero: true });
  const types = new Map((await prisma.ledgerAccount.findMany()).map((a) => [a.code, a.type]));
  let tbProfit = 0;
  for (const r of tb.rows) {
    const t = types.get(r.code);
    if (t === "INCOME") tbProfit += r.credit - r.debit;
    if (t === "EXPENSE") tbProfit -= r.debit - r.credit;
  }
  check("net profit agrees with the trial balance's income and expense accounts", tbProfit === all.netProfit, `${tbProfit} vs ${all.netProfit}`);

  // Agrees with the balance sheet: its profit lines are all-time profit.
  const sheet = await loadBalanceSheet(prisma, END);
  const earnings = sheet.sections[2].groups.find((g) => g.key === "earnings")!.total;
  check("net profit agrees with the balance sheet's profit and loss lines", earnings === all.netProfit, `${earnings} vs ${all.netProfit}`);

  const rows = profitAndLossRows([first, second]);
  check("a comparative prints two amounts on every row", rows.every((r) => r.amounts.length === 2));
  check(
    "and its last row is the two net profits",
    rows.at(-1)!.amounts[0] === first.netProfit && rows.at(-1)!.amounts[1] === second.netProfit
  );

  const pdf = await renderReportPdf({
    title: "Profit and loss",
    company: { legalName: "Example Holdings Ltd", companyNumber: "00000000", placeOfRegistration: "England and Wales" },
    subtitle: "check",
    columns: ["Before", "After"],
    rows,
  });
  check("prints as a PDF", Buffer.from(pdf).subarray(0, 4).toString() === "%PDF");

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.log(failures.map((f) => `  - ${f}`).join("\n"));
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
  });
