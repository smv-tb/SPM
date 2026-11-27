import { prisma } from "@/lib/prisma";
import { COMPANY_SETTINGS_ID } from "./posting";

/** Whether forms should offer VAT codes: only once the company is VAT registered. */
export async function isVatRegistered(): Promise<boolean> {
  const settings = await prisma.companySettings.findUnique({
    where: { id: COMPANY_SETTINGS_ID },
    select: { vatRegistered: true },
  });
  return settings?.vatRegistered ?? false;
}
