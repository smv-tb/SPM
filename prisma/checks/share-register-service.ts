/**
 * Integration check for the share register (src/lib/companies-house/
 * share-register-service.ts, share-register-query.ts and the `_add_share_register`
 * migration).
 *
 * Drives the real service against a real Postgres: classes and members, cash
 * allotments posting Dr bank / Cr 3000 (+ 3010, + 1300 for unpaid), non-cash and
 * unposted allotments, transfers, cancellations, the register and statement of capital
 * as replayed, audit rows, concurrent transfers, and then tries to get round the
 * rules with raw SQL.
 *
 * Never point this at production. See prisma/checks/README.md.
 *
 *   DATABASE_URL=postgresql://… npx tsx prisma/checks/share-register-service.ts
 */
import { PrismaClient, type Prisma } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { AccountingError } from "@/lib/accounting/errors";
import { toLedgerDate } from "@/lib/accounting/dates";
import { loadMissingReceipts } from "@/lib/accounting/receipts-query";
import type { AuditActor } from "@/lib/audit";
import {
  allotShares,
  cancelShares,
  createShareClass,
  createShareMember,
  subdivideShares,
  transferShares,
  updateShareClass,
  updateShareMember,
} from "@/lib/companies-house/share-register-service";
import { loadShareRegister } from "@/lib/companies-house/share-register-query";

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
const RUN = Date.now();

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

async function expectRefusal(label: string, code: string, fn: () => Promise<unknown>) {
  try {
    await fn();
    check(label, false, "it was allowed");
  } catch (error) {
    const actual = error instanceof AccountingError ? error.code : `${error}`;
    check(label, actual === code, `expected ${code}, got ${actual}`);
  }
}

async function expectDbRefusal(label: string, because: RegExp, sql: string, ...values: unknown[]) {
  try {
    await prisma.$executeRawUnsafe(sql, ...values);
    check(label, false, "the database allowed it");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    check(label, because.test(message), message.split("\n").find((l) => l.trim()) ?? message);
  }
}

const account = async (code: string) => (await prisma.ledgerAccount.findUniqueOrThrow({ where: { code } })).id;
const d = (s: string) => toLedgerDate(s);

async function main() {
  console.log("\nShare register check\n");

  const user = await prisma.user.create({ data: { email: `shares-${RUN}@shares.test`, name: "Shares", role: "PM" } });
  const ACTOR: AuditActor = { type: "USER", id: user.id, label: user.email };
  const run = <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => prisma.$transaction(fn);

  const bank = await account("1200");
  const software = await account("6400");

  // ── Classes and members ──────────────────────────────────────────────────
  const ord = await run((tx) => createShareClass(tx, { name: `Ordinary ${RUN}`, nominalValue: "0.0001", rights: "One vote; equal dividends" }, ACTOR));
  check("a class is created with an exact fractional nominal", ord.nominalValue.toFixed() === "0.0001");
  await expectRefusal("a class name cannot be used twice, whatever the case", "DUPLICATE_CLASS", () =>
    run((tx) => createShareClass(tx, { name: ` ordinary ${RUN} `, nominalValue: "1", rights: "x" }, ACTOR)));
  await expectRefusal("a nominal value must be above zero", "BAD_AMOUNT", () =>
    run((tx) => createShareClass(tx, { name: `Zero ${RUN}`, nominalValue: "0", rights: "x" }, ACTOR)));

  const alice = await run((tx) => createShareMember(tx, { kind: "INDIVIDUAL", name: "Alice Example", address: "1 High Street" }, ACTOR));
  const bob = await run((tx) => createShareMember(tx, { kind: "INDIVIDUAL", name: "Bob Example", address: "2 High Street" }, ACTOR));
  const carol = await run((tx) => createShareMember(tx, { kind: "CORPORATE", name: "Carol Ltd", address: "3 High Street" }, ACTOR));

  // ── Cash allotments post to the ledger ───────────────────────────────────
  const journalsBefore = await prisma.journalEntry.count();
  const first = await run((tx) => allotShares(tx, {
    date: d("2026-01-05"), classId: ord.id, memberId: alice.id, shares: 1_000_000,
    pricePerShare: "0.0001", unpaidPerShare: "0", consideration: "CASH", bankAccountId: bank, authority: "Board minute 1",
  }, ACTOR));
  const j1 = await prisma.journalEntry.findUniqueOrThrow({ where: { id: first.journalId! }, include: { lines: { include: { account: true } } } });
  check("a cash allotment posts a journal", j1.status === "POSTED" && j1.sourceType === "SYSTEM" && j1.sourceId === `share-allotment:${first.id}`);
  check("1,000,000 × £0.0001 is Dr 1200 £100 / Cr 3000 £100",
    j1.lines.length === 2 &&
    j1.lines.some((l) => l.account.code === "1200" && l.debit.toFixed() === "100" ) &&
    j1.lines.some((l) => l.account.code === "3000" && l.credit.toFixed() === "100"));

  // Premium and an unpaid call: 100,000 shares at £1.50, £0.50 of it unpaid.
  const second = await run((tx) => allotShares(tx, {
    date: d("2026-02-01"), classId: ord.id, memberId: bob.id, shares: 100_000,
    pricePerShare: "1.5", unpaidPerShare: "0.5", consideration: "CASH", bankAccountId: bank,
  }, ACTOR));
  const j2 = await prisma.journalEntry.findUniqueOrThrow({ where: { id: second.journalId! }, include: { lines: { include: { account: true } } } });
  const sum = (side: "debit" | "credit") => j2.lines.reduce((s, l) => s + Math.round(Number(l[side].toFixed()) * 100), 0);
  check("a premium allotment balances", sum("debit") === sum("credit") && sum("debit") === 15_000_000, `${sum("debit")} v ${sum("credit")}`);
  const line = (code: string) => j2.lines.find((l) => l.account.code === code);
  check("paid goes to the bank, unpaid to 1300, nominal to 3000, the rest to 3010",
    line("1200")?.debit.toFixed() === "100000" && line("1300")?.debit.toFixed() === "50000" &&
    line("3000")?.credit.toFixed() === "10" && line("3010")?.credit.toFixed() === "149990");
  check("the journal is a document, so it is not on the missing-receipts list (1300 is debited)",
    !(await loadMissingReceipts(prisma)).some((r) => r.entryId === second.journalId));

  // ── Refusals leave nothing behind ────────────────────────────────────────
  const afterTwo = await prisma.journalEntry.count();
  check("two allotments made two journals", afterTwo === journalsBefore + 2);
  await expectRefusal("money paid needs a bank account", "BANK_REQUIRED", () =>
    run((tx) => allotShares(tx, { date: d("2026-03-01"), classId: ord.id, memberId: alice.id, shares: 10, pricePerShare: "1", unpaidPerShare: "0", consideration: "CASH" }, ACTOR)));
  await expectRefusal("the account must be a bank account", "NOT_BANK_ACCOUNT", () =>
    run((tx) => allotShares(tx, { date: d("2026-03-01"), classId: ord.id, memberId: alice.id, shares: 10, pricePerShare: "1", unpaidPerShare: "0", consideration: "CASH", bankAccountId: software }, ACTOR)));
  await expectRefusal("shares cannot be allotted below nominal", "BELOW_NOMINAL", () =>
    run((tx) => allotShares(tx, { date: d("2026-03-01"), classId: ord.id, memberId: alice.id, shares: 10, pricePerShare: "0.00009", unpaidPerShare: "0", consideration: "CASH", bankAccountId: bank }, ACTOR)));
  await expectRefusal("a non-cash allotment says what was given", "NOTE_REQUIRED", () =>
    run((tx) => allotShares(tx, { date: d("2026-03-01"), classId: ord.id, memberId: alice.id, shares: 10, pricePerShare: "1", unpaidPerShare: "0", consideration: "NON_CASH" }, ACTOR)));
  check("refused allotments posted nothing", (await prisma.journalEntry.count()) === afterTwo);

  // ── Non-cash and unposted allotments ─────────────────────────────────────
  const nonCash = await run((tx) => allotShares(tx, {
    date: d("2026-03-01"), classId: ord.id, memberId: carol.id, shares: 5_000, pricePerShare: "0.0001", unpaidPerShare: "0",
    consideration: "NON_CASH", considerationNote: "Software licence",
  }, ACTOR));
  check("a non-cash allotment posts no journal", nonCash.journalId === null);
  const opening = await run((tx) => allotShares(tx, {
    date: d("2026-03-02"), classId: ord.id, memberId: carol.id, shares: 5_000, pricePerShare: "0.0001", unpaidPerShare: "0",
    consideration: "CASH", postToLedger: false,
  }, ACTOR));
  check("postToLedger: false records the shares without a journal", opening.journalId === null);

  // ── Transfers and cancellations ──────────────────────────────────────────
  await expectRefusal("a transfer cannot exceed the holding", "INSUFFICIENT_SHARES", () =>
    run((tx) => transferShares(tx, { date: d("2026-04-01"), classId: ord.id, fromMemberId: bob.id, toMemberId: alice.id, shares: 100_001 }, ACTOR)));
  await expectRefusal("a backdated transfer cannot precede the allotment", "INSUFFICIENT_SHARES", () =>
    run((tx) => transferShares(tx, { date: d("2025-12-31"), classId: ord.id, fromMemberId: alice.id, toMemberId: bob.id, shares: 1 }, ACTOR)));
  await expectRefusal("a transfer needs two different members", "SAME_MEMBER", () =>
    run((tx) => transferShares(tx, { date: d("2026-04-01"), classId: ord.id, fromMemberId: bob.id, toMemberId: bob.id, shares: 1 }, ACTOR)));
  await run((tx) => transferShares(tx, { date: d("2026-04-01"), classId: ord.id, fromMemberId: alice.id, toMemberId: bob.id, shares: 250_000 }, ACTOR));
  await run((tx) => cancelShares(tx, { date: d("2026-05-01"), classId: ord.id, memberId: bob.id, shares: 50_000, unpaidPerShare: "0.5" }, ACTOR));
  await expectRefusal("cancelled unpaid cannot exceed the class's", "UNPAID_EXCEEDS_CLASS", () =>
    run((tx) => cancelShares(tx, { date: d("2026-05-02"), classId: ord.id, memberId: bob.id, shares: 100_000, unpaidPerShare: "0.5" }, ACTOR)));

  // ── The register, as replayed ────────────────────────────────────────────
  const reg = await loadShareRegister(prisma, "2026-12-31");
  const mine = reg.statement.classes.find((c) => c.classId === ord.id)!;
  // 1,000,000 + 100,000 + 5,000 + 5,000 − 50,000 shares
  check("shares in issue", mine.shares === 1_060_000, `${mine.shares}`);
  check("aggregate nominal is exact then rounded to pence (1,060,000 × £0.0001 = £106)", mine.aggregateNominalPence === 10_600, `${mine.aggregateNominalPence}`);
  check("aggregate unpaid after the cancellation (50,000 × £0.50 = £25,000)", mine.aggregateUnpaidPence === 2_500_000, `${mine.aggregateUnpaidPence}`);
  const held = (id: string) => reg.members.filter((m) => m.memberId === id && m.classId === ord.id).reduce((s, m) => s + m.shares, 0);
  check("holdings follow the transfer and cancellation", held(alice.id) === 750_000 && held(bob.id) === 300_000 && held(carol.id) === 10_000,
    `${held(alice.id)} / ${held(bob.id)} / ${held(carol.id)}`);
  const early = await loadShareRegister(prisma, "2026-01-31");
  check("the register can be read as at an earlier date", early.statement.classes.find((c) => c.classId === ord.id)!.shares === 1_000_000);

  // ── Archiving and fixed nominal ──────────────────────────────────────────
  await expectRefusal("the nominal value is fixed once shares exist", "NOMINAL_FIXED", () =>
    run((tx) => updateShareClass(tx, ord.id, { nominalValue: "0.01" }, ACTOR)));
  await run((tx) => updateShareClass(tx, ord.id, { rights: "One vote; equal dividends; no pre-emption" }, ACTOR));
  const spare = await run((tx) => createShareMember(tx, { kind: "INDIVIDUAL", name: "Dan Example", address: "4 High Street" }, ACTOR));
  await run((tx) => updateShareMember(tx, spare.id, { archived: true }, ACTOR));
  await expectRefusal("an archived member cannot be allotted shares", "ARCHIVED_MEMBER", () =>
    run((tx) => allotShares(tx, { date: d("2026-06-01"), classId: ord.id, memberId: spare.id, shares: 1, pricePerShare: "1", unpaidPerShare: "0", consideration: "CASH", postToLedger: false }, ACTOR)));
  const pref = await run((tx) => createShareClass(tx, { name: `Preference ${RUN}`, nominalValue: "1", rights: "Fixed dividend" }, ACTOR));
  await run((tx) => updateShareClass(tx, pref.id, { archived: true }, ACTOR));
  await expectRefusal("an archived class takes no events", "ARCHIVED_CLASS", () =>
    run((tx) => allotShares(tx, { date: d("2026-06-01"), classId: pref.id, memberId: alice.id, shares: 1, pricePerShare: "1", unpaidPerShare: "0", consideration: "CASH", postToLedger: false }, ACTOR)));

  // ── Audit ────────────────────────────────────────────────────────────────
  const audited = (id: string, action: string) => prisma.auditLog.count({ where: { entityId: id, action } });
  check("each change is audited", (await audited(ord.id, "share_class.create")) === 1 && (await audited(first.id, "share_event.allot")) === 1
    && (await audited(alice.id, "share_member.create")) === 1 && (await audited(spare.id, "share_member.archive")) === 1);

  // ── Concurrency: two transfers that cannot both fit ──────────────────────
  const race = await Promise.allSettled([
    run((tx) => transferShares(tx, { date: d("2026-07-01"), classId: ord.id, fromMemberId: carol.id, toMemberId: alice.id, shares: 6_000 }, ACTOR)),
    run((tx) => transferShares(tx, { date: d("2026-07-01"), classId: ord.id, fromMemberId: carol.id, toMemberId: bob.id, shares: 6_000 }, ACTOR)),
  ]);
  check("of two transfers that cannot both fit, exactly one is accepted", race.filter((r) => r.status === "fulfilled").length === 1,
    race.map((r) => r.status).join(","));
  const carolNow = (await loadShareRegister(prisma, "2026-12-31")).members.filter((m) => m.memberId === carol.id).reduce((s, m) => s + m.shares, 0);
  check("and nobody ends up with a negative holding", carolNow === 4_000, `${carolNow}`);

  // ── Subdivision: one £1 share becomes a hundred 1p shares ────────────────
  const at = async (classId: string, day: string) => {
    const r = await loadShareRegister(prisma, day);
    return { row: r.statement.classes.find((c) => c.classId === classId)!, members: r.members.filter((m) => m.classId === classId), statement: r.statement };
  };
  // Both ways round: a class set up at its original nominal, and one set up at today's.
  for (const [how, nominal] of [["original", "1.00"], ["today's", "0.01"]] as const) {
    const cls = await run((tx) => createShareClass(tx, { name: `Split ${how} ${RUN}`, nominalValue: nominal, rights: "Votes" }, ACTOR));
    const label = (s: string) => `[class at ${how} nominal] ${s}`;
    const only = await run((tx) => allotShares(tx, {
      date: d("2023-10-06"), classId: cls.id, memberId: alice.id, shares: 1, pricePerShare: "1.00", unpaidPerShare: "0", consideration: "CASH", postToLedger: false,
    }, ACTOR));
    const split = (over: object = {}) => run((tx) => subdivideShares(tx, {
      date: d("2026-02-28"), classId: cls.id, sharesBefore: 1, nominalBefore: "1.00", sharesAfter: 100, nominalAfter: "0.01", authority: "Written resolution 1", ...over,
    }, ACTOR));
    await expectRefusal(label("a changed aggregate is refused"), "AGGREGATE_CHANGED", () => split({ nominalAfter: "0.02" }));
    await expectRefusal(label("a part ratio is refused"), "BAD_RATIO", () => split({ sharesBefore: 2, nominalBefore: "3", sharesAfter: 3, nominalAfter: "2" }));
    await expectRefusal(label("it must cover the shares in issue"), "SHARES_MISMATCH", () => split({ sharesBefore: 2, sharesAfter: 200 }));
    await expectRefusal(label("authority is required"), "INVALID_TEXT", () => split({ authority: " " }));
    const journals = await prisma.journalEntry.count();
    const event = await split();
    check(label("it posts nothing"), event.journalId === null && (await prisma.journalEntry.count()) === journals);
    const now = await prisma.shareClass.findUniqueOrThrow({ where: { id: cls.id } });
    check(label("the same class now stands at £0.01"), now.nominalValue.toFixed() === "0.01" && now.name === cls.name && now.rights === cls.rights);

    const pre = await at(cls.id, "2026-02-27");
    const post = await at(cls.id, "2026-03-01");
    check(label("the day before: 1 share of £1, £1.00 in all"),
      pre.row.shares === 1 && pre.row.nominalPerShare === "1" && pre.row.aggregateNominalPence === 100 && pre.members.length === 1 && pre.members[0].shares === 1, JSON.stringify(pre.row));
    check(label("the day after: 100 shares of £0.01, £1.00 in all, nothing unpaid"),
      post.row.shares === 100 && post.row.nominalPerShare === "0.01" && post.row.aggregateNominalPence === 100 && post.row.aggregateUnpaidPence === 0
      && post.members.length === 1 && post.members[0].memberId === alice.id && post.members[0].shares === 100, JSON.stringify(post.row));
    for (const { statement } of [pre, post]) {
      check(label("totals are the sum of the class rows"), statement.totalShares === statement.classes.reduce((s, c) => s + c.shares, 0)
        && statement.totalNominalPence === statement.classes.reduce((s, c) => s + c.aggregateNominalPence, 0));
    }
    const count = (id: string, action: string) => prisma.auditLog.count({ where: { entityId: id, action } });
    check(label("the event is audited, and the class when it moved"), (await count(event.id, "share_event.subdivide")) === 1
      && (await count(cls.id, "share_class.subdivide")) === (nominal === "1.00" ? 1 : 0));

    await expectRefusal(label("a backdated allotment is held to the £1 nominal"), "BELOW_NOMINAL", () =>
      run((tx) => allotShares(tx, { date: d("2025-01-01"), classId: cls.id, memberId: bob.id, shares: 1, pricePerShare: "0.01", unpaidPerShare: "0", consideration: "CASH", postToLedger: false }, ACTOR)));
    const backdated = await run((tx) => allotShares(tx, { date: d("2025-01-01"), classId: cls.id, memberId: bob.id, shares: 1, pricePerShare: "1.5", unpaidPerShare: "0", consideration: "CASH", bankAccountId: bank }, ACTOR));
    const lines = await prisma.journalLine.findMany({ where: { entryId: backdated.journalId! }, include: { account: true } });
    check(label("and posts £1.00 of capital and £0.50 of premium"), lines.some((l) => l.account.code === "3000" && l.credit.toFixed() === "1")
      && lines.some((l) => l.account.code === "3010" && l.credit.toFixed() === "0.5"));
    check(label("and is subdivided with the rest"), (await at(cls.id, "2026-03-01")).members.find((m) => m.memberId === bob.id)?.shares === 100);
    await expectRefusal(label("the nominal value still cannot be typed over"), "NOMINAL_FIXED", () =>
      run((tx) => updateShareClass(tx, cls.id, { nominalValue: "1" }, ACTOR)));
    await expectDbRefusal(label("nor changed around the service"), /except by a subdivision/, `UPDATE "share_classes" SET "nominalValue" = 1 WHERE "id" = $1`, cls.id);
    await expectDbRefusal(label("a subdivision cannot be edited"), /cannot be changed or deleted/, `UPDATE "share_events" SET "shares" = 200 WHERE "id" = $1`, event.id);
    check(label("the allotment row itself is untouched"), (await prisma.shareEvent.findUniqueOrThrow({ where: { id: only.id } })).shares === 1);
  }

  // A posted allotment keeps the nominal value it was posted at.
  const posted = await run((tx) => createShareClass(tx, { name: `Posted ${RUN}`, nominalValue: "0.01", rights: "Votes" }, ACTOR));
  await run((tx) => allotShares(tx, { date: d("2023-10-06"), classId: posted.id, memberId: alice.id, shares: 1, pricePerShare: "1", unpaidPerShare: "0", consideration: "CASH", bankAccountId: bank }, ACTOR));
  await expectRefusal("a subdivision cannot restate the nominal of a posted allotment", "POSTED_NOMINAL", () =>
    run((tx) => subdivideShares(tx, { date: d("2026-02-28"), classId: posted.id, sharesBefore: 1, nominalBefore: "1", sharesAfter: 100, nominalAfter: "0.01", authority: "R" }, ACTOR)));
  await expectDbRefusal("nor can one inserted around the service", /already posted to the ledger/,
    `INSERT INTO "share_events" ("id","kind","date","classId","sharesBefore","nominalBefore","shares","nominalAfter","authority") VALUES (gen_random_uuid()::text,'SUBDIVISION','2026-02-28',$1,1,1,100,0.01,'R')`, posted.id);

  // Two people recording the same subdivision at once.
  const twice = await run((tx) => createShareClass(tx, { name: `Twice ${RUN}`, nominalValue: "1", rights: "Votes" }, ACTOR));
  await run((tx) => allotShares(tx, { date: d("2023-10-06"), classId: twice.id, memberId: alice.id, shares: 1, pricePerShare: "1", unpaidPerShare: "0", consideration: "CASH", postToLedger: false }, ACTOR));
  const both = await Promise.allSettled([1, 2].map(() => run((tx) => subdivideShares(tx, { date: d("2026-02-28"), classId: twice.id, sharesBefore: 1, nominalBefore: "1", sharesAfter: 100, nominalAfter: "0.01", authority: "R" }, ACTOR))));
  check("the same subdivision recorded twice at once is accepted once", both.filter((r) => r.status === "fulfilled").length === 1, both.map((r) => r.status).join(","));

  // ── Raw SQL cannot get round it ──────────────────────────────────────────
  await expectDbRefusal("an event cannot be edited", /cannot be changed or deleted/, `UPDATE "share_events" SET "shares" = 1 WHERE "id" = $1`, first.id);
  await expectDbRefusal("an event cannot be deleted", /cannot be changed or deleted/, `DELETE FROM "share_events" WHERE "id" = $1`, first.id);
  await expectDbRefusal("a member on the register cannot be deleted", /foreign key|violates/i, `DELETE FROM "share_members" WHERE "id" = $1`, alice.id);
  await expectDbRefusal("a transfer inserted around the service still cannot overdraw", /below zero/,
    `INSERT INTO "share_events" ("id","kind","date","classId","fromMemberId","toMemberId","shares") VALUES (gen_random_uuid()::text,'TRANSFER','2026-08-01',$1,$2,$3,900000000)`,
    ord.id, carol.id, bob.id);
  await expectDbRefusal("an allotment journal's account cannot be recoded away (3010 is a system account)", /system/i,
    `UPDATE "ledger_accounts" SET "code" = '3011' WHERE "code" = '3010'`);

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    for (const f of failures) console.log(`  ✘ ${f}`);
    process.exitCode = 1;
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
