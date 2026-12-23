export const dynamic = "force-dynamic";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { hasPermission } from "@/lib/permissions";
import { listConnectedCompanies } from "@/lib/accounting/connected-companies";
import { ConnectedClient } from "./connected-client";

export default async function ConnectedCompaniesPage() {
  const session = await auth();
  if (!session) redirect("/login");
  if (!hasPermission(session, "company:view")) redirect("/dashboard");

  const [companies, contacts, accounts] = await Promise.all([
    listConnectedCompanies(prisma, { includeArchived: true }),
    prisma.contact.findMany({
      where: { OR: [{ isArchived: false }, { connectedCompany: { isNot: null } }] },
      orderBy: { name: "asc" },
      select: { id: true, name: true },
    }),
    prisma.ledgerAccount.findMany({
      where: { connectedRole: { not: null } },
      orderBy: { code: "asc" },
      select: { id: true, code: true, name: true },
    }),
  ]);

  return (
    <ConnectedClient
      companies={companies}
      contacts={contacts}
      accounts={accounts}
      canEdit={hasPermission(session, "company:register")}
    />
  );
}
