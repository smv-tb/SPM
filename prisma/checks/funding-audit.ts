/**
 * Integration check for the Phase 0 changes to Funding: every write path
 * (API routes and Hermes tools) must be audited in the same transaction as
 * the change, deletion needs PM or above, and a failed write must leave no
 * audit row behind.
 *
 * Needs a dev server and a throwaway database with the users from
 * seed-users.ts and one project. Never point this at production.
 *
 *   DATABASE_URL=postgresql://postgres@127.0.0.1:55432/books_fresh \
 *   BOOKS_BASE_URL=http://localhost:3000 npx tsx prisma/checks/funding-audit.ts
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { registerAllTools } from "@/hermes/tools";

const BASE = process.env.BOOKS_BASE_URL ?? "http://localhost:3000";
const PASSWORD = "horse-staple-lamp-cloud-seven";
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

let passed = 0;
const failures: string[] = [];

function check(label: string, ok: boolean, detail = "") {
  if (ok) {
    passed++;
    console.log(`  pass  ${label}`);
  } else {
    failures.push(`${label}${detail ? ` — ${detail}` : ""}`);
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

// ── HTTP with a real session ────────────────────────────────────────────────

function merge(jar: string, res: Response): string {
  const pairs = new Map<string, string>();
  for (const part of jar.split("; ").filter(Boolean)) {
    const eq = part.indexOf("=");
    pairs.set(part.slice(0, eq), part.slice(eq + 1));
  }
  for (const cookie of res.headers.getSetCookie()) {
    const [pair] = cookie.split(";");
    const eq = pair.indexOf("=");
    pairs.set(pair.slice(0, eq).trim(), pair.slice(eq + 1));
  }
  return [...pairs].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function login(email: string): Promise<string> {
  const csrfRes = await fetch(`${BASE}/api/auth/csrf`);
  let jar = merge("", csrfRes);
  const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
  const res = await fetch(`${BASE}/api/auth/callback/credentials`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: jar },
    body: new URLSearchParams({ csrfToken, email, password: PASSWORD, callbackUrl: BASE }),
    redirect: "manual",
  });
  jar = merge(jar, res);
  if (!/session-token=[^;]+/.test(jar)) throw new Error(`Login failed for ${email}`);
  return jar;
}

async function api(jar: string, path: string, init: RequestInit = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { "content-type": "application/json", "X-Requested-By": "smartvie-pm", cookie: jar },
    redirect: "manual",
  });
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* keep text */
  }
  return { status: res.status, body };
}

const audits = (entityId: string) =>
  prisma.auditLog.findMany({ where: { entityId }, orderBy: { occurredAt: "asc" } });

const actions = (rows: { action: string }[]) => rows.map((r) => r.action).join(", ");

async function main() {
  const project = await prisma.project.findFirstOrThrow();
  const [pm, contributor] = await Promise.all([
    login("books-pm@example.test"),
    login("books-contributor@example.test"),
  ]);
  const stamp = Date.now();

  const record = (fundId: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      fundId,
      fundName: "Audit check grant",
      type: "GRANT",
      section: "LIVE",
      source: "Integration check",
      amount: 10000,
      projectId: project.id,
      verified: true,
      ...extra,
    });

  console.log(`\nFunding over HTTP (${BASE})`);

  const created = await api(contributor, "/api/funding", { method: "POST", body: record(`CHK-${stamp}`) });
  check("Contributor can still create funding", created.status === 201, `got ${created.status}`);
  const id = created.body.id as string;

  let rows = await audits(id);
  check(
    "creation is audited against the user who did it",
    rows.length === 1 &&
      rows[0].action === "funding.create" &&
      rows[0].actorType === "USER" &&
      rows[0].actorLabel === "books-contributor@example.test",
    JSON.stringify(rows.map((r) => [r.action, r.actorType, r.actorLabel]))
  );

  const edited = await api(contributor, `/api/funding/${id}`, {
    method: "PUT",
    body: JSON.stringify({ amount: 12500 }),
  });
  check("Contributor can still edit funding", edited.status === 200, `got ${edited.status}`);
  rows = await audits(id);
  const update = rows.find((r) => r.action === "funding.update");
  const before = update?.before as Record<string, unknown> | null;
  const after = update?.after as Record<string, unknown> | null;
  check(
    "an edit records only the fields that changed",
    before !== null &&
      after !== null &&
      Object.keys(before ?? {}).join() === "amount" &&
      Number(before?.amount) === 10000 &&
      Number(after?.amount) === 12500,
    JSON.stringify({ before, after })
  );

  const liveStage = await api(contributor, `/api/funding/${id}/stage`, {
    method: "PATCH",
    body: JSON.stringify({ stage: "SUBMITTED" }),
  });
  check("stage changes are refused on a non-pipeline record", liveStage.status === 400, `got ${liveStage.status}`);
  check(
    "a refused stage change writes no audit row",
    !(await audits(id)).some((r) => r.action === "funding.stage")
  );

  const pipeline = await api(contributor, "/api/funding", {
    method: "POST",
    body: record(`PIPE-${stamp}`, { section: "PIPELINE", stage: "PROSPECT", verified: false }),
  });
  const staged = await api(contributor, `/api/funding/${pipeline.body.id}/stage`, {
    method: "PATCH",
    body: JSON.stringify({ stage: "SUBMITTED" }),
  });
  check("a pipeline stage can be changed", staged.status === 200, `got ${staged.status}`);
  check(
    "the stage change is audited",
    (await audits(pipeline.body.id)).some((r) => r.action === "funding.stage")
  );

  console.log("\nTranches over HTTP");
  const tranche = await api(contributor, `/api/funding/${id}/tranches`, {
    method: "POST",
    body: JSON.stringify({ label: "First instalment", amount: 5000, dueDate: "2026-10-01" }),
  });
  check("Contributor can add a tranche", tranche.status === 201, `got ${tranche.status}`);
  const trancheId = tranche.body.id as string;

  await api(contributor, `/api/funding/tranches/${trancheId}`, {
    method: "PUT",
    body: JSON.stringify({ label: "First instalment (renamed)" }),
  });
  await api(contributor, `/api/funding/tranches/${trancheId}/receive`, {
    method: "POST",
    body: JSON.stringify({ receivedDate: "2026-10-02" }),
  });
  rows = await audits(trancheId);
  check(
    "tranche create, edit and receipt are each audited",
    actions(rows) === "tranche.create, tranche.update, tranche.receive",
    actions(rows)
  );
  const receipt = rows.find((r) => r.action === "tranche.receive");
  check(
    "the receipt audit shows the status change",
    (receipt?.before as any)?.status === "PENDING" && (receipt?.after as any)?.status === "RECEIVED",
    JSON.stringify([receipt?.before, receipt?.after])
  );

  const contribTrancheDelete = await api(contributor, `/api/funding/tranches/${trancheId}`, { method: "DELETE" });
  check("Contributor can no longer delete a tranche", contribTrancheDelete.status === 403, `got ${contribTrancheDelete.status}`);
  check(
    "the refused delete left the tranche in place",
    (await prisma.fundingTranche.count({ where: { id: trancheId } })) === 1
  );

  const pmTrancheDelete = await api(pm, `/api/funding/tranches/${trancheId}`, { method: "DELETE" });
  check("PM can delete a tranche", pmTrancheDelete.status === 200, `got ${pmTrancheDelete.status}`);
  check(
    "the tranche deletion is audited with a snapshot",
    (await audits(trancheId)).some(
      (r) => r.action === "tranche.delete" && (r.before as any)?.label === "First instalment (renamed)"
    )
  );

  console.log("\nDeleting a funding record over HTTP");
  const kept = await api(contributor, `/api/funding/${id}/tranches`, {
    method: "POST",
    body: JSON.stringify({ label: "Second instalment", amount: 2500, dueDate: "2026-11-01" }),
  });

  const contribDelete = await api(contributor, `/api/funding/${id}`, { method: "DELETE" });
  check("Contributor can no longer delete funding", contribDelete.status === 403, `got ${contribDelete.status}`);
  check("the refused delete left the record in place", (await prisma.fundingRecord.count({ where: { id } })) === 1);

  const pmDelete = await api(pm, `/api/funding/${id}`, { method: "DELETE" });
  check("PM can delete funding", pmDelete.status === 200, `got ${pmDelete.status}`);
  const deletion = (await audits(id)).find((r) => r.action === "funding.delete");
  check(
    "the deletion snapshot includes the tranches that cascaded with it",
    Array.isArray((deletion?.before as any)?.tranches) &&
      (deletion?.before as any).tranches.some((t: any) => t.id === kept.body.id),
    JSON.stringify((deletion?.before as any)?.tranches)
  );
  check(
    "the audit trail outlives the deleted record",
    (await prisma.fundingRecord.count({ where: { id } })) === 0 && (await audits(id)).length >= 3
  );

  const missing = await api(pm, `/api/funding/does-not-exist`, { method: "DELETE" });
  check("deleting a missing record is a 404, not a 500", missing.status === 404, `got ${missing.status}`);

  // ── Hermes ────────────────────────────────────────────────────────────────
  console.log("\nHermes tools");
  const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
  registerAllTools(handlers);
  const call = (name: string, args: Record<string, unknown>) => handlers.get(name)!(args) as Promise<any>;

  const hermesRecord = await call("funding_create", JSON.parse(record(`HRM-${stamp}`)));
  await call("funding_update", { id: hermesRecord.id, amount: 20000 });
  const hermesTranche = await call("tranche_create", {
    fundingRecordId: hermesRecord.id,
    label: "Hermes instalment",
    amount: 1000,
    dueDate: "2026-12-01",
  });
  await call("tranche_update", { id: hermesTranche.id, label: "Hermes instalment (renamed)" });
  await call("tranche_receive", { id: hermesTranche.id, receivedDate: "2026-12-02" });

  const hermesRows = [...(await audits(hermesRecord.id)), ...(await audits(hermesTranche.id))];
  check(
    "every Hermes write is audited",
    actions(hermesRows) === "funding.create, funding.update, tranche.create, tranche.update, tranche.receive",
    actions(hermesRows)
  );
  check(
    "Hermes writes are attributed to Hermes, not a user",
    hermesRows.every((r) => r.actorType === "HERMES" && r.actorId === null && r.actorLabel === "hermes")
  );

  console.log("\nUser changes by Hermes");
  const made = await call("user_create", {
    name: "Hermes Made", email: `hermes-made-${stamp}@example.test`, password: "lamp-cloud-seven-horse-staple", role: "VIEWER",
  });
  await call("user_update", { id: made.id, role: "CONTRIBUTOR" });
  await call("user_update", { id: made.id, isActive: false });
  await call("user_update", { id: made.id, password: "horse-cloud-seven-lamp-staple" });
  await call("user_delete", { id: made.id });
  const userRows = await audits(made.id);
  check(
    "creating, re-roling, deactivating, resetting and deleting a user are each audited",
    actions(userRows) === "user.create, user.role_change, user.deactivate, user.password_reset, user.delete",
    actions(userRows)
  );
  check("and attributed to Hermes", userRows.every((r) => r.actorType === "HERMES" && r.actorId === null));
  check("the role change says from and to",
    JSON.stringify(userRows[1].before) === '{"role":"VIEWER"}' && JSON.stringify(userRows[1].after) === '{"role":"CONTRIBUTOR"}');
  check("no password or hash is recorded anywhere",
    !JSON.stringify(userRows, (_k, v) => (typeof v === "bigint" ? v.toString() : v)).match(/\$2[aby]\$|lamp-cloud-seven|horse-cloud-seven|"password"/));
  check("the deletion keeps who was removed", (userRows[4].before as any)?.email === `hermes-made-${stamp}@example.test`);

  // A write that fails inside the transaction must not leave an audit row: the
  // milestone id is well-formed but does not exist, so the foreign key fails
  // after the tranche update has been attempted.
  const auditCountBefore = await prisma.auditLog.count();
  let rolledBack = false;
  try {
    await call("tranche_update", { id: hermesTranche.id, milestoneId: "00000000-0000-4000-8000-000000000000" });
  } catch {
    rolledBack = true;
  }
  check("a write that fails part-way is rejected", rolledBack);
  check(
    "a failed write leaves no audit row behind",
    (await prisma.auditLog.count()) === auditCountBefore,
    `audit rows went from ${auditCountBefore} to ${await prisma.auditLog.count()}`
  );

  const notFound = await call("funding_update", { id: "does-not-exist", amount: 1 });
  check("updating a missing record through Hermes reports it", notFound?.error === "Funding record not found");

  await call("funding_delete", { id: hermesRecord.id });
  const hermesDeletion = (await audits(hermesRecord.id)).find((r) => r.action === "funding.delete");
  check(
    "a Hermes deletion is audited with its tranches",
    hermesDeletion?.actorType === "HERMES" && (hermesDeletion?.before as any)?.tranches?.length === 1,
    JSON.stringify(hermesDeletion?.before)
  );

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.log(`  - ${f}`);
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
