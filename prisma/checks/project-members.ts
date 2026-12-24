/**
 * Integration check for per-project membership (S2.7) against a real Postgres:
 * who can open which project, the role cap inside a project, the by-id guards
 * (a record in a project you're not in answers "not found"), the membership
 * service and its audit rows, and that whoever starts a project can open it.
 *
 * Never point this at production. See prisma/checks/README.md.
 *
 *   DATABASE_URL=postgresql://… npx tsx prisma/checks/project-members.ts
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import type { Session } from "next-auth";
import { isProjectAccessError } from "@/lib/project-membership";
import { removeMember, setMember } from "@/lib/project-members";
import { createProject } from "@/lib/projects";
import type { AuditActor } from "@/lib/audit";

// project-access.ts imports the app's shared client; the check shares its database through DATABASE_URL.
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

const RUN = Date.now();
const ACTOR: AuditActor = { type: "SYSTEM", label: "project-members check" };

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

const session = (id: string) => ({ user: { id }, expires: "2099-01-01" }) as unknown as Session;

async function outcome(fn: () => Promise<unknown>): Promise<"ok" | 404 | 403 | string> {
  try {
    await fn();
    return "ok";
  } catch (error) {
    return isProjectAccessError(error) ? (error.status as 404 | 403) : String(error);
  }
}

async function main() {
  // The app code under test reads through the shared client, which reads DATABASE_URL.
  const { requireProjectAccess, requireEntityAccess, projectAccessWhere, canOpenProject } = await import("@/lib/project-access");

  const mk = (suffix: string, role: "ADMIN" | "PM" | "CONTRIBUTOR" | "VIEWER") =>
    prisma.user.create({ data: { email: `pm-${suffix}-${RUN}@example.test`, name: `Members ${suffix}`, role, isActive: true } });
  const admin = await mk("admin", "ADMIN");
  const pm = await mk("pm", "PM");
  const contributor = await mk("contrib", "CONTRIBUTOR");
  const outsider = await mk("outsider", "CONTRIBUTOR");

  const alpha = await prisma.project.create({ data: { name: `Alpha ${RUN}`, createdBy: admin.id } });
  const beta = await prisma.project.create({ data: { name: `Beta ${RUN}`, createdBy: admin.id } });
  const milestone = await prisma.milestone.create({
    data: { code: `M${RUN % 100000}`, title: "Alpha milestone", projectId: alpha.id, startDate: new Date(), dueDate: new Date() },
  });

  const actions = { actor: ACTOR, addedById: admin.id, ipAddress: null };
  check("service: adds a member", (await prisma.$transaction((tx) => setMember(tx, { projectId: alpha.id, userId: pm.id, role: "VIEWER", ...actions }))) === "added");
  check("service: adding at the same role changes nothing", (await prisma.$transaction((tx) => setMember(tx, { projectId: alpha.id, userId: pm.id, role: "VIEWER", ...actions }))) === "unchanged");
  await prisma.$transaction((tx) => setMember(tx, { projectId: alpha.id, userId: contributor.id, role: "CONTRIBUTOR", ...actions }));
  await prisma.$transaction((tx) => setMember(tx, { projectId: beta.id, userId: pm.id, role: "PM", ...actions }));

  // ── Which projects each person can open ───────────────────────────────────
  const names = async (userId: string) =>
    (await prisma.project.findMany({ where: { id: { in: [alpha.id, beta.id] }, ...(await projectAccessWhere(userId)) }, select: { name: true } })).map((p) => p.name.split(" ")[0]).sort().join(",");
  check("scope: an admin reaches every project", (await names(admin.id)) === "Alpha,Beta");
  check("scope: a PM sees the projects they belong to", (await names(pm.id)) === "Alpha,Beta");
  check("scope: a contributor sees only theirs", (await names(contributor.id)) === "Alpha");
  check("scope: a user with no membership sees none", (await names(outsider.id)) === "");

  // ── The guards ────────────────────────────────────────────────────────────
  check("guard: an outsider is told 'not found' for a project", (await outcome(() => requireProjectAccess(session(outsider.id), alpha.id))) === 404);
  check("guard: an outsider is told 'not found' for a record in it", (await outcome(() => requireEntityAccess(session(outsider.id), "milestone", milestone.id))) === 404);
  check("guard: ...and cannot write to it either", (await outcome(() => requireEntityAccess(session(outsider.id), "milestone", milestone.id, "work:edit"))) === 404);
  check("guard: a member can read", (await outcome(() => requireEntityAccess(session(contributor.id), "milestone", milestone.id))) === "ok");
  check("guard: a contributor member can do contributor work", (await outcome(() => requireEntityAccess(session(contributor.id), "milestone", milestone.id, "work:edit"))) === "ok");
  check("guard: ...but not PM work", (await outcome(() => requireProjectAccess(session(contributor.id), alpha.id, "project:edit"))) === 403);
  check("guard: a PM account that is only a viewer here can read", (await outcome(() => requireProjectAccess(session(pm.id), alpha.id))) === "ok");
  check("guard: ...and cannot change anything here", (await outcome(() => requireEntityAccess(session(pm.id), "milestone", milestone.id, "work:edit"))) === 403);
  check("guard: the same PM can edit project details where they are PM", (await outcome(() => requireProjectAccess(session(pm.id), beta.id, "project:edit"))) === "ok");
  check("guard: an admin passes without a membership", (await outcome(() => requireProjectAccess(session(admin.id), alpha.id, "project:delete"))) === "ok");
  check("guard: a record that doesn't exist passes (the route answers 404 itself)", (await outcome(() => requireEntityAccess(session(outsider.id), "task", "no-such-task", "work:edit"))) === "ok");
  check("page: canOpenProject agrees", (await canOpenProject(session(contributor.id), alpha.id)) && !(await canOpenProject(session(contributor.id), beta.id)));

  // ── Rules of the service ──────────────────────────────────────────────────
  let adminRefused = false;
  try {
    await prisma.$transaction((tx) => setMember(tx, { projectId: alpha.id, userId: admin.id, role: "PM", ...actions }));
  } catch (error) {
    adminRefused = (error as { code?: string }).code === "ADMIN_HAS_ACCESS";
  }
  check("service: refuses to add an admin", adminRefused);
  await prisma.user.update({ where: { id: outsider.id }, data: { isActive: false } });
  let inactiveRefused = false;
  try {
    await prisma.$transaction((tx) => setMember(tx, { projectId: alpha.id, userId: outsider.id, role: "VIEWER", ...actions }));
  } catch (error) {
    inactiveRefused = (error as { code?: string }).code === "USER_INACTIVE";
  }
  check("service: refuses to add a deactivated account", inactiveRefused);

  // ── Removing access takes effect on the next request ──────────────────────
  check("service: removes a member", await prisma.$transaction((tx) => removeMember(tx, { projectId: alpha.id, userId: contributor.id, actor: ACTOR, ipAddress: null })));
  check("service: removing someone who isn't a member says so", !(await prisma.$transaction((tx) => removeMember(tx, { projectId: alpha.id, userId: contributor.id, actor: ACTOR, ipAddress: null }))));
  check("guard: access is gone on the very next check (nothing is cached across requests)", (await outcome(() => requireProjectAccess(session(contributor.id), alpha.id))) === 404);
  const afterRemoval = await prisma.projectMember.count({ where: { projectId: alpha.id, userId: contributor.id } });
  check("service: the row is gone", afterRemoval === 0);

  // ── Audit ─────────────────────────────────────────────────────────────────
  const audits = await prisma.auditLog.findMany({ where: { entityType: "Project", entityId: alpha.id, action: { startsWith: "project.member" } }, orderBy: { occurredAt: "asc" } });
  const actionsSeen = audits.map((a) => a.action).join(",");
  check("audit: add, add and remove are recorded, the no-op is not", actionsSeen === "project.member_add,project.member_add,project.member_remove", actionsSeen);

  // ── Starting a project makes you a member ─────────────────────────────────
  const started = await prisma.$transaction((tx) => createProject(tx, { name: `Gamma ${RUN}` }, pm.id));
  const pmMember = await prisma.projectMember.findUnique({ where: { projectId_userId: { projectId: started.project.id, userId: pm.id } } });
  check("create: the PM who starts a project can open it, as PM", pmMember?.role === "PM");
  const adminStarted = await prisma.$transaction((tx) => createProject(tx, { name: `Delta ${RUN}` }, admin.id));
  check("create: an admin who starts one gets no row (they reach everything)", (await prisma.projectMember.count({ where: { projectId: adminStarted.project.id } })) === 0);

  // ── Deleting a user or a project cleans up ────────────────────────────────
  await prisma.project.delete({ where: { id: beta.id } });
  check("cascade: deleting a project drops its memberships", (await prisma.projectMember.count({ where: { projectId: beta.id } })) === 0);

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
    const { prisma: shared } = await import("@/lib/prisma");
    await shared.$disconnect();
  });
