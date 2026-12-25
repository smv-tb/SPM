/**
 * Integration check for the Hermes journal tools (src/hermes/tools/journals.ts)
 * against a real Postgres: a journal created through the MCP tool is the same
 * journal the web route would write — numbered, audited as Hermes, immutable.
 *
 * Never point this at production. See prisma/checks/README.md.
 *
 *   DATABASE_URL=postgresql://… npx tsx prisma/checks/hermes-journals.ts
 */
import { prisma } from "@/lib/prisma";
import { runAsPrincipal } from "@/lib/hermes-principal";
import { registerJournalTools } from "@/hermes/tools/journals";

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
registerJournalTools(handlers);
// The server runs every handler as the calling token; with no principal a post is refused.
const POSTER = { tokenId: null, name: "check", scopes: new Set(["read", "books:draft", "books:post"]) };
const DRAFTER = { tokenId: null, name: "drafter", scopes: new Set(["read", "books:draft"]) };
const call = (name: string, args: Record<string, unknown> = {}) => runAsPrincipal(POSTER, () => handlers.get(name)!(args)) as Promise<Row>;

let passed = 0;
const failures: string[] = [];
function check(label: string, condition: boolean, detail: unknown = "") {
  if (condition) {
    passed++;
    console.log(`  pass  ${label}`);
  } else {
    const text = typeof detail === "string" ? detail : JSON.stringify(detail);
    failures.push(`${label} — ${text}`);
    console.log(`  FAIL  ${label} — ${text}`);
  }
}

async function main() {
  console.log("\nHermes journal tools check\n");
  const RUN = Date.now();

  const chart = (await call("ledger_account_list")) as unknown as Row[];
  const expense = chart.find((a) => a.type === "EXPENSE")!;
  const liability = chart.find((a) => a.type === "LIABILITY" && a.code !== "2100")!;
  check("the chart of accounts is listed with ids and codes", chart.length > 10 && !!expense.id && /^\d{4}$/.test(expense.code));
  check("archived accounts are left out", chart.every((a) => a.isArchived === false));

  const settings = await prisma.companySettings.findFirstOrThrow();
  const lock = settings.lockDate ? settings.lockDate.toISOString().slice(0, 10) : null;
  const date = lock && lock >= "2026-12-01" ? `${Number(lock.slice(0, 4)) + 1}-01-15` : "2026-12-01";

  // A draft, by account code, left unbalanced on purpose.
  const draft = await call("journal_create", {
    date,
    memo: `Hermes accrual ${RUN}`,
    lines: [{ accountCode: expense.code, debit: "120.00", description: "Audit fee" }],
  });
  check("a draft is saved without a number", draft.status === "DRAFT" && draft.number === null, draft);
  const refused = await call("journal_post", { id: draft.id });
  check("posting it unbalanced is refused with the reason", typeof refused.error === "string" && Array.isArray(refused.problems) && refused.problems.length > 0, refused);
  check("and it is still a draft", (await call("journal_get", { id: draft.id })).status === "DRAFT");

  // Posting is off unless the server allows Hermes to write to the books.
  const before = (await prisma.companySettings.findFirstOrThrow()).nextJournalNumber;
  delete process.env.HERMES_ALLOW_BOOKS_WRITES;
  const gated = await call("journal_create", {
    date,
    memo: `Hermes gated ${RUN}`,
    post: true,
    lines: [
      { accountCode: expense.code, debit: "1.00" },
      { accountId: liability.id, credit: "1.00" },
    ],
  });
  check("post: true is refused while books writes are off", gated.code === "books_writes_disabled" && gated.id === undefined, gated);
  check("and takes no journal number", (await prisma.companySettings.findFirstOrThrow()).nextJournalNumber === before);
  process.env.HERMES_ALLOW_BOOKS_WRITES = "true";
  const drafter = await runAsPrincipal(DRAFTER, () =>
    handlers.get("journal_create")!({
      date,
      memo: `Hermes drafter ${RUN}`,
      post: true,
      lines: [
        { accountCode: expense.code, debit: "1.00" },
        { accountId: liability.id, credit: "1.00" },
      ],
    })
  ) as Row;
  check("a books:draft token cannot post even when the server allows it", drafter.code === "scope_missing" && drafter.id === undefined, drafter);
  check("and takes no journal number", (await prisma.companySettings.findFirstOrThrow()).nextJournalNumber === before);

  // Posted in one call.
  const posted = await call("journal_create", {
    date,
    memo: `Hermes accrual ${RUN} posted`,
    reference: "ACC-12",
    post: true,
    lines: [
      { accountCode: expense.code, debit: "120.00", description: "Audit fee" },
      { accountId: liability.id, credit: 120 },
    ],
  });
  check("post: true posts it with the next journal number", posted.status === "POSTED" && posted.number === before, posted);
  check("the totals come back in pence and balance", posted.totalDebit === 12000 && posted.totalCredit === 12000, posted);
  check("the lines carry their accounts", posted.lines?.[0]?.accountCode === expense.code, posted.lines?.[0]);
  const audit = await prisma.auditLog.findFirst({ where: { entityType: "JournalEntry", entityId: posted.id }, orderBy: { occurredAt: "desc" } });
  check("it is audited as Hermes", audit?.actorType === "HERMES", audit);

  // An accrual, reversed for the next year by the same call. The date refused first says which day to use.
  const accrual = (on: string) =>
    call("journal_create", {
      date: on,
      memo: `Hermes auto-reversing ${RUN}`,
      post: true,
      autoReverse: true,
      lines: [
        { accountCode: expense.code, debit: "5.00" },
        { accountCode: "2150", credit: "5.00" },
      ],
    });
  const midYear = await accrual("2061-06-15");
  const yearEnd = /\d{4}-\d{2}-\d{2}/.exec(midYear.problems?.[0]?.message ?? "")?.[0] ?? "";
  check("an auto-reversing journal off the year end is refused, with the right day", midYear.problems?.[0]?.code === "NOT_YEAR_END" && yearEnd !== "", midYear);
  const autoReversed = await accrual(yearEnd);
  check("on the year end it posts with its reversal", autoReversed.status === "POSTED" && autoReversed.reversedBy?.number === autoReversed.number + 1, autoReversed);

  const unbalanced = await call("journal_create", {
    date,
    memo: `Hermes unbalanced ${RUN}`,
    post: true,
    lines: [
      { accountCode: expense.code, debit: "120.00" },
      { accountId: liability.id, credit: "119.99" },
    ],
  });
  check("an unbalanced journal is not posted", unbalanced.code !== undefined && unbalanced.id === undefined, unbalanced);
  check(
    "and takes no journal number",
    (await prisma.companySettings.findFirstOrThrow()).nextJournalNumber === before + 3
  );

  const again = await call("journal_post", { id: posted.id });
  check("a posted journal cannot be posted again", typeof again.error === "string", again);

  const list = await call("journal_list", { status: "POSTED", from: date, to: date, accountId: liability.id, limit: 1 });
  check("journal_list filters and pages", list.entries.length === 1 && typeof list.hasMore === "boolean", { n: list.entries.length });
  check("an unknown journal is reported, not thrown", (await call("journal_get", { id: "nope" })).error === "Journal not found");

  console.log(`\n  ${passed} passed, ${failures.length} failed\n`);
  if (failures.length > 0) process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
