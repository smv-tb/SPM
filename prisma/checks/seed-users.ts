/**
 * Seeds one user per role into a *local throwaway* database, so the books API
 * can be exercised over HTTP with real sessions — including checking that a
 * Contributor is refused.
 *
 * These accounts have a published password. The script refuses to run against
 * anything but a database on this machine.
 *
 *   DATABASE_URL=postgresql://postgres@127.0.0.1:55432/books_fresh \
 *     npx tsx prisma/checks/seed-users.ts
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import bcrypt from "bcryptjs";

const url = process.env.DATABASE_URL ?? "";
const host = (() => {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
})();

if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
  console.error(
    `Refusing to seed test accounts into a non-local database (host: ${host || "unknown"}).`
  );
  process.exit(1);
}

// Must satisfy the real password policy (the checks reset passwords through
// the API): 12+ characters and nothing from the test users' names or emails.
export const CHECK_PASSWORD = "horse-staple-lamp-cloud-seven";

const USERS = [
  { email: "books-admin@example.test", name: "Books Admin", role: "ADMIN" },
  { email: "books-pm@example.test", name: "Books PM", role: "PM" },
  { email: "books-contributor@example.test", name: "Books Contributor", role: "CONTRIBUTOR" },
  // Gets locked out on purpose by the login-throttling checks.
  { email: "books-lockout@example.test", name: "Books Lockout", role: "CONTRIBUTOR" },
  // Enrols and re-enrols a second factor in the two-factor checks.
  { email: "books-mfa@example.test", name: "Books Mfa", role: "CONTRIBUTOR" },
  // An admin who enrols a second factor, for the step-up checks.
  { email: "books-stepup@example.test", name: "Books Stepup", role: "ADMIN" },
  // Enrols two-factor and changes its own password in tests/e2e/security.spec.ts;
  // its two-factor is cleared on every seed so that spec can start over.
  { email: "books-e2e-security@example.test", name: "Books Security", role: "CONTRIBUTOR" },
] as const;

/** Users whose second factor is wiped on every seed. */
const RESET_MFA = new Set<string>(["books-e2e-security@example.test"]);

async function main() {
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
  const password = await bcrypt.hash(CHECK_PASSWORD, 10);

  try {
    const rows: { id: string; role: string; email: string }[] = [];
    for (const user of USERS) {
      const row = await prisma.user.upsert({
        where: { email: user.email },
        update: {
          role: user.role,
          isActive: true,
          password,
          ...(RESET_MFA.has(user.email)
            ? { totpSecretEnc: null, totpEnabledAt: null, totpLastUsedStep: null, mustChangePassword: false, securityStamp: crypto.randomUUID() }
            : {}),
        },
        create: { ...user, password, isActive: true },
      });
      if (RESET_MFA.has(user.email)) await prisma.recoveryCode.deleteMany({ where: { userId: row.id } });
      rows.push({ id: row.id, role: user.role, email: user.email });
      console.log(`  ${user.role.padEnd(12)} ${user.email}`);
    }

    // The browser tests open the dashboard and the task list, which need a
    // project. A fresh database has none, so start one.
    if ((await prisma.project.count({ where: { archivedAt: null } })) === 0) {
      const admin = rows.find((r) => r.role === "ADMIN")!;
      const project = await prisma.project.create({ data: { name: "Example Project", createdBy: admin.id } });
      // New Task is disabled until a milestone exists: tasks hang off milestones.
      const start = new Date();
      await prisma.milestone.create({
        data: {
          projectId: project.id, code: "M1", title: "Example milestone",
          startDate: start, dueDate: new Date(start.getTime() + 90 * 86_400_000),
        },
      });
      console.log("\n  Created \"Example Project\" with one milestone (there was no active project)");
    }

    // Non-admins only see projects they belong to (S2.7); let these open every existing one.
    const projects = await prisma.project.findMany({ select: { id: true } });
    for (const row of rows.filter((r) => r.role !== "ADMIN")) {
      for (const { id: projectId } of projects) {
        await prisma.projectMember.upsert({
          where: { projectId_userId: { projectId, userId: row.id } },
          update: { role: row.role as (typeof USERS)[number]["role"] },
          create: { projectId, userId: row.id, role: row.role as (typeof USERS)[number]["role"] },
        });
      }
    }
    console.log(`\nPassword for all of them: ${CHECK_PASSWORD}`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
