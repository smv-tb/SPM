import { Prisma } from "@prisma/client";
import { MoneyError, formatPence, fromPence, toPence, type Pence } from "@/lib/money";
import { recordAudit, type AuditActor } from "@/lib/audit";
import type { ConnectedRole, Relationship } from "./connected-company";
import { ledgerDateKey, toLedgerDate } from "./dates";
import { AccountingError } from "./errors";

/**
 * The only code that writes connected companies: those we own, that own us, or
 * that share our owner. What each one owes is never stored: it is the sum of
 * the posted journal lines that name it, on the three accounts kept company by
 * company (found by `connectedRole`, since their codes can differ).
 */

type Tx = Prisma.TransactionClient;
type Reader = Pick<Tx, "connectedCompany" | "journalLine" | "ledgerAccount">;

export interface ConnectedCompanyInput {
  name: string;
  country: string;
  registrationNumber?: string | null;
  relationship: Relationship;
  /** Percent, as written: "51.5". */
  percentHeld?: string | number | null;
  connectedFrom?: string | null;
  connectedTo?: string | null;
  contactId?: string | null;
  notes?: string | null;
}

export interface CompanyBalances {
  /** What our shares in it cost. */
  invested: Pence;
  owedToUs: Pence;
  owedByUs: Pence;
}

export interface SerializedConnectedCompany extends CompanyBalances {
  id: string;
  name: string;
  country: string;
  registrationNumber: string | null;
  relationship: Relationship;
  percentHeld: string | null;
  connectedFrom: string | null;
  connectedTo: string | null;
  contactId: string | null;
  contactName: string | null;
  notes: string | null;
  isArchived: boolean;
}

function percent(value: string | number | null | undefined): string | null {
  if (value == null || String(value).trim() === "") return null;
  let hundredths: number;
  try {
    hundredths = toPence(value);
  } catch (error) {
    throw new AccountingError("INVALID_PERCENT", error instanceof MoneyError ? "Give the percentage as a number, like 100 or 51.5" : "Invalid percentage", 422);
  }
  if (hundredths <= 0 || hundredths > 10_000) {
    throw new AccountingError("INVALID_PERCENT", "The percentage must be more than 0 and no more than 100", 422);
  }
  return fromPence(hundredths);
}

/** Checks a whole company, as it would be after the change, and shapes it for the database. */
function columns(input: ConnectedCompanyInput) {
  const percentHeld = percent(input.percentHeld);
  if (input.relationship === "SUBSIDIARY" && percentHeld === null) {
    throw new AccountingError("INVALID_PERCENT", "Say what percentage of it we own", 422);
  }
  const [connectedFrom, connectedTo] = [input.connectedFrom, input.connectedTo].map((d) => (d ? toLedgerDate(d) : null));
  if (connectedFrom && connectedTo && connectedTo < connectedFrom) {
    throw new AccountingError("INVALID_DATE", "The connection cannot end before it starts", 422);
  }
  return {
    name: input.name.trim(),
    country: input.country.trim(),
    registrationNumber: input.registrationNumber?.trim() || null,
    relationship: input.relationship,
    percentHeld,
    connectedFrom,
    connectedTo,
    contactId: input.contactId || null,
    notes: input.notes?.trim() || null,
  };
}

/** The unique indexes and the contact's foreign key, as rules someone can act on. */
async function writing<T>(name: string, write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === "P2002") {
        throw JSON.stringify(error.meta ?? {}).includes("contactId")
          ? new AccountingError("CONTACT_TAKEN", "That contact is already linked to another connected company", 409)
          : new AccountingError("COMPANY_EXISTS", `There is already a connected company called "${name}"`, 409);
      }
      if (error.code === "P2003") throw new AccountingError("UNKNOWN_CONTACT", "That contact does not exist", 422);
    }
    throw error;
  }
}

export async function createConnectedCompany(tx: Tx, input: ConnectedCompanyInput, actor: AuditActor) {
  const data = columns(input);
  const created = await writing(data.name, () => tx.connectedCompany.create({ data }));
  await recordAudit(tx, {
    actor,
    action: "connected_company.create",
    entityType: "ConnectedCompany",
    entityId: created.id,
    after: created,
  });
  return created;
}

/** Locks the company, so what it owes cannot change while something is decided from it. */
export async function lockConnectedCompany(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT 1 FROM "connected_companies" WHERE "id" = ${id} FOR UPDATE`;
  const company = await tx.connectedCompany.findUnique({ where: { id } });
  if (!company) throw new AccountingError("NOT_FOUND", "Connected company not found", 404);
  return company;
}

export async function updateConnectedCompany(
  tx: Tx,
  id: string,
  changes: Partial<ConnectedCompanyInput> & { isArchived?: boolean },
  actor: AuditActor
) {
  const existing = await lockConnectedCompany(tx, id);
  const { isArchived = existing.isArchived, ...fields } = changes;
  const data = columns({
    name: existing.name,
    country: existing.country,
    registrationNumber: existing.registrationNumber,
    relationship: existing.relationship,
    percentHeld: existing.percentHeld?.toString() ?? null,
    connectedFrom: existing.connectedFrom && ledgerDateKey(existing.connectedFrom),
    connectedTo: existing.connectedTo && ledgerDateKey(existing.connectedTo),
    contactId: existing.contactId,
    notes: existing.notes,
    ...fields,
  });

  const { invested, owedToUs, owedByUs } = await companyBalances(tx, id);
  if (invested !== 0 && data.relationship !== "SUBSIDIARY") {
    throw new AccountingError(
      "STILL_INVESTED",
      `The books hold ${formatPence(invested)} of shares in ${existing.name}, so it is a company we own`,
      409
    );
  }
  if (isArchived && !existing.isArchived && (invested !== 0 || owedToUs !== 0 || owedByUs !== 0)) {
    throw new AccountingError(
      "BALANCE_LEFT",
      `${existing.name} still has a balance in the books; clear it before archiving`,
      409
    );
  }

  const updated = await writing(data.name, () => tx.connectedCompany.update({ where: { id }, data: { ...data, isArchived } }));
  await recordAudit(tx, {
    actor,
    action: "connected_company.update",
    entityType: "ConnectedCompany",
    entityId: id,
    before: existing,
    after: updated,
  });
  return updated;
}

/** For one added by mistake: with anything in the books it is archived instead. */
export async function deleteConnectedCompany(tx: Tx, id: string, actor: AuditActor): Promise<void> {
  const existing = await lockConnectedCompany(tx, id);
  if (await tx.journalLine.count({ where: { connectedCompanyId: id } })) {
    throw new AccountingError("COMPANY_IN_USE", `${existing.name} has entries in the books: archive it instead of deleting`, 409);
  }
  await tx.connectedCompany.delete({ where: { id } });
  await recordAudit(tx, {
    actor,
    action: "connected_company.delete",
    entityType: "ConnectedCompany",
    entityId: id,
    before: existing,
  });
}

const NOTHING: CompanyBalances = { invested: 0, owedToUs: 0, owedByUs: 0 };
const BALANCE_OF: Record<ConnectedRole, keyof CompanyBalances> = {
  INVESTMENT: "invested",
  OWED_BY: "owedToUs",
  OWED_TO: "owedByUs",
};

/** Each company's balances from the posted ledger, by company id. */
async function balancesByCompany(db: Reader, companyId?: string): Promise<Map<string, CompanyBalances>> {
  const accounts = await db.ledgerAccount.findMany({
    where: { connectedRole: { not: null } },
    select: { id: true, connectedRole: true },
  });
  const roleOf = new Map(accounts.map((a) => [a.id, a.connectedRole!]));
  const sums = await db.journalLine.groupBy({
    by: ["connectedCompanyId", "accountId"],
    where: {
      accountId: { in: [...roleOf.keys()] },
      connectedCompanyId: companyId ?? { not: null },
      entry: { status: "POSTED" },
    },
    _sum: { debit: true, credit: true },
  });
  const result = new Map<string, CompanyBalances>();
  for (const s of sums) {
    const role = roleOf.get(s.accountId)!;
    const net = toPence(s._sum.debit ?? 0) - toPence(s._sum.credit ?? 0);
    const balances = result.get(s.connectedCompanyId!) ?? { ...NOTHING };
    // What we owe is a credit balance; `0 -` so that nothing is plain zero.
    balances[BALANCE_OF[role]] = role === "OWED_TO" ? 0 - net : net;
    result.set(s.connectedCompanyId!, balances);
  }
  return result;
}

export async function companyBalances(db: Reader, id: string): Promise<CompanyBalances> {
  return (await balancesByCompany(db, id)).get(id) ?? { ...NOTHING };
}

export async function listConnectedCompanies(
  db: Reader,
  options: { includeArchived?: boolean } = {}
): Promise<SerializedConnectedCompany[]> {
  const [companies, balances] = await Promise.all([
    db.connectedCompany.findMany({
      where: options.includeArchived ? {} : { isArchived: false },
      orderBy: { name: "asc" },
      include: { contact: { select: { name: true } } },
    }),
    balancesByCompany(db),
  ]);
  return companies.map((c) => ({
    id: c.id,
    name: c.name,
    country: c.country,
    registrationNumber: c.registrationNumber,
    relationship: c.relationship,
    percentHeld: c.percentHeld === null ? null : c.percentHeld.toString(),
    connectedFrom: c.connectedFrom && ledgerDateKey(c.connectedFrom),
    connectedTo: c.connectedTo && ledgerDateKey(c.connectedTo),
    contactId: c.contactId,
    contactName: c.contact?.name ?? null,
    notes: c.notes,
    isArchived: c.isArchived,
    ...(balances.get(c.id) ?? NOTHING),
  }));
}

/** Live companies with the names a bank statement might use for each. */
export async function companiesByName(db: Pick<Tx, "connectedCompany">) {
  const companies = await db.connectedCompany.findMany({
    where: { isArchived: false },
    orderBy: { name: "asc" },
    select: { id: true, name: true, relationship: true, contact: { select: { name: true } } },
  });
  return companies.map(({ contact, ...c }) => ({ ...c, names: contact ? [c.name, contact.name] : [c.name] }));
}
