/**
 * Integration check for the contact privacy service
 * (src/lib/accounting/contact-privacy.ts) against a real Postgres: the retention
 * answer the screens show, the refusals reaching the caller as accounting
 * errors, the anonymisation itself and its audit row, and the subject-access
 * export. Needs the `_contact_anonymisation` migration applied.
 *
 * Never point this at production. See prisma/checks/README.md.
 *
 *   DATABASE_URL=postgresql://… npx tsx prisma/checks/contact-privacy-service.ts
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { AccountingError } from "@/lib/accounting/errors";
import { anonymiseContact, exportContactData, loadContactRetention } from "@/lib/accounting/contact-privacy";
import { auditableContact } from "@/lib/accounting/privacy";
import { recordAudit, type AuditActor } from "@/lib/audit";
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

const ACTOR: AuditActor = { type: "SYSTEM", label: "contact-privacy check" };
const RUN = Date.now();
const OLD = `cps-old-${RUN}`;
const RECENT = `cps-recent-${RUN}`;
const OPEN = `cps-open-${RUN}`;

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

async function contactWithInvoice(id: string, issued: string, status: "PAID" | "SENT", n: number) {
  await prisma.contact.create({
    data: { id, name: `Privacy ${id}`, email: `${id}@example.com`, phone: "0191 555 0100", taxId: "GB999", billingAddress: "9 Test Road\nLeeds", notes: "private note" },
  });
  await prisma.invoice.create({
    data: {
      id: `inv-${id}`, contactId: id, issueDate: new Date(`${issued}T00:00:00Z`), dueDate: new Date(`${issued}T00:00:00Z`),
      billToName: `Privacy ${id}`, billToAddress: "9 Test Road\nLeeds", taxId: "GB999", status, number: `CPS${RUN % 100000}-${n}`, isImported: true,
    },
  });
  await prisma.$transaction((tx) =>
    recordAudit(tx, { actor: ACTOR, action: "contact.create", entityType: "Contact", entityId: id, after: auditableContact({ name: `Privacy ${id}`, email: `${id}@example.com` }) })
  );
}

async function main() {
  await contactWithInvoice(OLD, "2018-06-01", "PAID", 1);
  await contactWithInvoice(RECENT, "2025-06-01", "PAID", 2);
  await contactWithInvoice(OPEN, "2018-06-01", "SENT", 3);

  // ── What the screen shows ─────────────────────────────────────────────────
  const old = await loadContactRetention(prisma, OLD);
  check("retention: an old settled contact can be anonymised", old?.verdict.canAnonymise === true, JSON.stringify(old));
  check("retention: the date is a plain day string", /^\d{4}-\d{2}-\d{2}$/.test(old?.retainUntil ?? ""), String(old?.retainUntil));
  const recent = await loadContactRetention(prisma, RECENT);
  check("retention: a recent contact is held, with the date", recent?.verdict.reason === "WITHIN_RETENTION" && !!recent.retainUntil, JSON.stringify(recent));
  const open = await loadContactRetention(prisma, OPEN);
  check("retention: an unpaid invoice holds the contact", open?.verdict.reason === "OPEN_DOCUMENTS", JSON.stringify(open));
  check("retention: a missing contact is null", (await loadContactRetention(prisma, "cps-nobody")) === null);

  // ── Refusals come back as accounting errors, and nothing changes ──────────
  const run = (id: string) => prisma.$transaction((tx) => anonymiseContact(tx, { contactId: id, reason: "check", actor: ACTOR, ipAddress: null }));
  await expectRefusal("anonymise: inside retention", "WITHIN_RETENTION", () => run(RECENT));
  await expectRefusal("anonymise: open documents", "OPEN_DOCUMENTS", () => run(OPEN));
  await expectRefusal("anonymise: missing contact", "NOT_FOUND", () => run("cps-nobody"));
  const untouched = await prisma.contact.findUnique({ where: { id: RECENT } });
  check("anonymise: a refused contact keeps its details", untouched?.email === `${RECENT}@example.com` && untouched.anonymisedAt === null);
  const refusedAudits = await prisma.auditLog.count({ where: { action: "contact.anonymise", entityId: { in: [RECENT, OPEN] } } });
  check("anonymise: a refusal leaves no audit row behind", refusedAudits === 0);

  // ── Subject access, before anything is removed ────────────────────────────
  const exported = await exportContactData(prisma, OLD);
  const text = JSON.stringify(exported);
  check("export: includes the contact's details", text.includes(`${OLD}@example.com`) && text.includes("9 Test Road"));
  check("export: includes its invoices", Array.isArray(exported.invoices) && (exported.invoices as unknown[]).length === 1);
  check("export: leaves out staff identifiers", !/"createdById"|"approvedById"|"journalEntryId"/.test(text));
  check("export: the audit trail holds no personal details", !/@example\.com/.test(JSON.stringify(exported.auditTrail)), JSON.stringify(exported.auditTrail));
  await expectRefusal("export: missing contact", "NOT_FOUND", () => exportContactData(prisma, "cps-nobody"));

  // ── The allowed case ──────────────────────────────────────────────────────
  await run(OLD);
  const after = await prisma.contact.findUnique({ where: { id: OLD } });
  check("anonymise: personal details are gone", !after?.email && !after?.phone && !after?.taxId && !after?.billingAddress && !after?.notes);
  check("anonymise: the contact is renamed, archived and stamped", after?.name.startsWith("Anonymised contact") === true && after.isArchived && after.anonymisedAt !== null);
  const invoice = await prisma.invoice.findUnique({ where: { id: `inv-${OLD}` } });
  check("anonymise: the invoice snapshot is scrubbed", invoice?.billToName === "Anonymised contact" && !invoice.billToAddress && !invoice.taxId);
  check("anonymise: the invoice number and status are untouched", invoice?.status === "PAID" && invoice.number?.startsWith("CPS") === true);

  const audit = await prisma.auditLog.findFirst({ where: { action: "contact.anonymise", entityId: OLD } });
  check("audit: one row with the reason", audit?.reason === "check", String(audit?.reason));
  check("audit: it records no personal details", !/@example\.com|Test Road|private/.test(JSON.stringify([audit?.before, audit?.after])));
  await expectRefusal("anonymise: a second time", "ALREADY_ANONYMISED", () => run(OLD));

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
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
