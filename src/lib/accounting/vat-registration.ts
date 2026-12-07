import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { COMPANY_SETTINGS_ID } from "./posting";

/**
 * Whether the company is VAT registered: forms offer VAT codes only then, and
 * the document rules refuse codes before it and require them after.
 * Pass the caller's transaction when the answer decides a write.
 */
export async function isVatRegistered(tx: Prisma.TransactionClient = prisma): Promise<boolean> {
  const settings = await tx.companySettings.findUnique({
    where: { id: COMPANY_SETTINGS_ID },
    select: { vatRegistered: true },
  });
  return settings?.vatRegistered ?? false;
}
