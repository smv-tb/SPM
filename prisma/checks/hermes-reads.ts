/**
 * Integration check for the Hermes read tools added for the books and project
 * figures (reports, documents, cash flow, variance, dashboard, audit log), and
 * for the locked last-admin path of the user tools, against a real Postgres.
 * Runs late in `yarn test:db`, so the earlier checks have left data to read.
 *
 * Never point this at production. See prisma/checks/README.md.
 *
 *   DATABASE_URL=postgresql://… npx tsx prisma/checks/hermes-reads.ts
 */
import { prisma } from "@/lib/prisma";
import { runAsPrincipal } from "@/lib/hermes-principal";
import { registerBooksReportTools } from "@/hermes/tools/books-reports";
import { registerBooksDocumentTools } from "@/hermes/tools/books-documents";
import { registerFundingAnalyticsTools } from "@/hermes/tools/funding-analytics";
import { registerAuditTools } from "@/hermes/tools/audit";
import { registerGeneralTools } from "@/hermes/tools/general";
import { registerUserTools } from "@/hermes/tools/users";

type Row = Record<string, any>;
const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
for (const register of [registerBooksReportTools, registerBooksDocumentTools, registerFundingAnalyticsTools, registerAuditTools, registerGeneralTools, registerUserTools]) {
  register(handlers);
}
const CALLER = { tokenId: null, name: "reads-check", scopes: new Set(["read", "audit:read", "users:manage"]) };
const call = (name: string, args: Record<string, unknown> = {}) => runAsPrincipal(CALLER, () => handlers.get(name)!(args)) as Promise<Row>;

let passed = 0;
const failures: string[] = [];
function check(label: string, condition: boolean, detail: unknown = "") {
  if (condition) {
    passed++;
    console.log(`  pass  ${label}`);
  } else {
    const text = typeof detail === "string" ? detail : JSON.stringify(detail)?.slice(0, 400);
    failures.push(`${label} — ${text}`);
    console.log(`  FAIL  ${label} — ${text}`);
  }
}
const ok = (r: unknown) => r !== null && typeof r === "object" && typeof (r as Row).error !== "string";

async function main() {
  console.log("\nHermes read tools check\n");

  const tb = await call("report_trial_balance");
  check("trial balance reads", ok(tb) && typeof tb.asAt === "string", tb);
  const pl = await call("report_profit_and_loss");
  check("profit and loss reads", ok(pl) && Array.isArray(pl.rows), pl);
  const bs = await call("report_balance_sheet", { asAt: "2026-12-31T00:00:00.000Z", compare: "2025-12-31" });
  check("balance sheet reads two dates (an ISO timestamp is accepted)", ok(bs) && bs.sheets.length === 2, bs);
  const ledger = await call("report_account_ledger", { accountCode: "1100", limit: 5 });
  check("account ledger reads by code", ok(ledger) && ledger.account.code === "1100" && ledger.rows.length <= 5, ledger);
  check("an unknown account is refused", (await call("report_account_ledger", { accountCode: "0000" })).error === "Account not found");
  // Earlier checks leave foreign bank accounts behind; on its own this has none to read.
  const held = await call("report_foreign_balances");
  check("foreign balances read", ok(held) && Array.isArray(held.balances) && Array.isArray(held.restatements) && held.balances.every((b: Row) => b.currency !== "GBP" && Number.isInteger(b.foreign) && Number.isInteger(b.sterling)), held);
  const abroad = await prisma.bankAccount.findFirst({ where: { currency: { not: "GBP" } }, select: { currency: true, ledgerAccountId: true } });
  if (abroad) {
    const own = await call("report_account_ledger", { accountId: abroad.ledgerAccountId, limit: 5 });
    check("a foreign account's ledger names its currency", own.foreign?.currency === abroad.currency && own.rows.every((r: Row) => r.currency === abroad.currency && Number.isInteger(r.currencyBalance)), own);
  }
  check("a sterling account's ledger has no foreign balance", ledger.foreign === null, ledger.foreign);
  const rates = await call("exchange_rate_list", { currency: "NGN" });
  check("exchange rates list with their source", ok(rates) && rates.rates.every((r: Row) => typeof r.rate === "string" && r.date && r.source), rates);
  check("a currency the books do not hold is refused", typeof (await call("exchange_rate_list", { currency: "JPY" })).error === "string");
  const connected = await call("connected_company_list", { includeArchived: true });
  check("connected companies list with their balances, without notes", ok(connected) && connected.companies.every((c: Row) => !("notes" in c) && Number.isInteger(c.owedToUs) && (c.loanCurrency === "GBP") === (c.foreign === null)), connected);

  check("aged debtors read", ok(await call("report_aged_debtors")));
  check("aged creditors read", ok(await call("report_aged_creditors")));
  const vat = await call("vat_return_preview", { from: "2026-01-01", to: "2026-03-31" });
  check("VAT preview reads", ok(vat), vat);
  let badDate: unknown = null;
  try {
    await call("report_trial_balance", { asAt: "2026-02-30" });
  } catch (e) {
    badDate = e;
  }
  check("a date that does not exist is refused", badDate instanceof Error && /calendar date/.test(badDate.message), String(badDate));

  const contacts = (await call("contact_list")) as unknown as Row[];
  check("contacts list without notes", Array.isArray(contacts) && contacts.every((c) => !("notes" in c)), contacts.slice?.(0, 1));
  const invoices = await call("invoice_list");
  check("invoices list with amountDue", ok(invoices) && invoices.invoices.every((i: Row) => "amountDue" in i), invoices.invoices?.[0]);
  if (invoices.invoices?.[0]) check("an invoice reads in full", ok(await call("invoice_get", { id: invoices.invoices[0].id })));
  const bills = await call("bill_list");
  check("bills list", ok(bills) && Array.isArray(bills.bills), bills);
  if (bills.bills?.[0]) check("a bill reads in full", ok(await call("bill_get", { id: bills.bills[0].id })));
  check("a missing invoice is refused", (await call("invoice_get", { id: "00000000-0000-0000-0000-000000000000" })).error === "Invoice not found");

  // Two projects of our own, so the per-project figures have something to
  // read and "several active projects" is true whatever the earlier checks left.
  const owner = await prisma.user.findFirst({ select: { id: true } });
  if (!owner) throw new Error("no user to own the check's projects");
  const tag = `hermes-reads-${Date.now()}`;
  const [project, other] = await Promise.all(
    ["A", "B"].map((n) => prisma.project.create({ data: { name: `${tag}-${n}`, createdBy: owner.id }, select: { id: true } }))
  );
  await prisma.phase.create({ data: { projectId: project.id, name: `Alpha ${tag}`, orderIndex: 0 } });
  await prisma.phase.create({ data: { projectId: other.id, name: `Alpha ${tag}`, orderIndex: 0 } });
  try {
    const cf = await call("funding_cash_flow", { projectId: project.id });
    check("cash flow reads for one project", ok(cf) && cf.project.id === project.id && Array.isArray(cf.history), cf);
    for (const by of ["phase", "milestone", "category", "task"]) {
      const v = await call("funding_variance", { projectId: project.id, by });
      check(`variance by ${by}`, ok(v) && v.by === by && Array.isArray(v.rows), v);
    }
    check("an unknown dimension is refused", typeof (await call("funding_variance", { projectId: project.id, by: "owner" })).error === "string");
    check("dashboard reads", ok(await call("dashboard_summary", { projectId: project.id })));
    const everywhere = await call("hermes_search", { query: tag });
    check("search without projectId finds both projects' phases, each with its projectId", everywhere.phases?.length === 2 && everywhere.phases.every((p: Row) => [project.id, other.id].includes(p.projectId)), everywhere);
    const scoped = await call("hermes_search", { query: tag, projectId: project.id });
    check("search with projectId keeps to that project", scoped.phases?.length === 1 && scoped.phases[0].projectId === project.id, scoped);
    const noProject = await call("funding_cash_flow");
    check("with several active projects, projectId is required", typeof noProject.error === "string" && Array.isArray(noProject.projects), noProject);
    check("an unknown project is refused", (await call("dashboard_summary", { projectId: "nope" })).error === "Project not found");
  } finally {
    await prisma.project.deleteMany({ where: { id: { in: [project.id, other.id] } } });
  }

  const audit = await call("audit_list", { limit: 3 });
  check("the audit log reads newest first, paged by chainSeq", ok(audit) && audit.rows.length <= 3 && typeof audit.rows[0]?.chainSeq === "string", audit);
  if (audit.nextBefore) {
    const next = await call("audit_list", { limit: 3, before: audit.nextBefore });
    check("the next page is older", BigInt(next.rows[0].chainSeq) < BigInt(audit.nextBefore), next);
  }
  check("a bad cursor is refused", typeof (await call("audit_list", { before: "1; DROP" })).error === "string");

  // User writes take the admins' row lock: run the real SQL once each way.
  const email = `hermes-reads-${Date.now()}@example.test`;
  const created = await call("user_create", { name: "Reads Check", email, password: "Quiet-harbour-lantern-58!", role: "VIEWER" });
  check("a user is created", ok(created) && created.email === email, created);
  if (!ok(created)) throw new Error("cannot go on without the user");
  const renamed = await call("user_update", { id: created.id, name: "Reads Check 2" });
  check("and renamed under the lock", ok(renamed) && renamed.changes?.name?.to === "Reads Check 2", renamed);
  const rows = await prisma.auditLog.findMany({ where: { entityId: created.id }, select: { actorType: true, actorLabel: true } });
  check("both audited as this token", rows.length >= 2 && rows.every((r) => r.actorType === "HERMES" && r.actorLabel === "hermes:reads-check"), rows);
  check("and deleted", ok(await call("user_delete", { id: created.id })));
  const admins = await prisma.user.findMany({ where: { role: "ADMIN", isActive: true }, select: { id: true } });
  if (admins.length === 1) {
    check("the only active admin cannot be demoted", (await call("user_update", { id: admins[0].id, role: "PM" })).error === "Cannot demote the last active admin");
  }

  console.log(`\n${passed} passed, ${failures.length} failed\n`);
  if (failures.length > 0) process.exitCode = 1;
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
