import { Prisma } from "@prisma/client";
import { MoneyError, formatPence, fromPence, toPence, type Pence } from "@/lib/money";
import { BASE_CURRENCY, isForeignCurrency } from "@/lib/currency";
import { recordAudit, type AuditActor } from "@/lib/audit";
import { attachmentColumns } from "./attachment-file";
import { MAX_DOCUMENTS_PER_COMPANY, type ConnectedRole, type DocumentKind, type Relationship } from "./connected-company";
import { ledgerDateKey, toLedgerDate } from "./dates";
import { AccountingError } from "./errors";
import { userId } from "./invoices";
import { isOwnRecentUpload } from "./receipts";

/**
 * The only code that writes connected companies and their paperwork: those we own, that own us, or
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
  /** What loans with it are agreed in; sterling when omitted. */
  loanCurrency?: string;
  /** Printed on its statement, unlike `notes`. */
  loanTerms?: string | null;
  notes?: string | null;
}

export interface CompanyBalances {
  /** What our shares in it cost. */
  invested: Pence;
  owedToUs: Pence;
  owedByUs: Pence;
  /** The same two in the currency loans with it are agreed in; null when that is sterling. */
  foreign: { currency: string; owedToUs: number; owedByUs: number } | null;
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
  loanCurrency: string;
  loanTerms: string | null;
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
  const loanCurrency = input.loanCurrency ?? BASE_CURRENCY;
  if (loanCurrency !== BASE_CURRENCY && !isForeignCurrency(loanCurrency)) {
    throw new AccountingError("UNSUPPORTED_CURRENCY", `${loanCurrency} is not a currency the books can record`, 422);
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
    loanCurrency,
    loanTerms: input.loanTerms?.trim() || null,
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
    loanCurrency: existing.loanCurrency,
    loanTerms: existing.loanTerms,
    notes: existing.notes,
    ...fields,
  });

  if (data.loanCurrency !== existing.loanCurrency) await checkLoanCurrency(tx, existing, data.loanCurrency);
  const { invested, owedToUs, owedByUs, foreign } = await companyBalances(tx, id);
  if (invested !== 0 && data.relationship !== "SUBSIDIARY") {
    throw new AccountingError(
      "STILL_INVESTED",
      `The books hold ${formatPence(invested)} of shares in ${existing.name}, so it is a company we own`,
      409
    );
  }
  if (isArchived && !existing.isArchived && (invested !== 0 || owedToUs !== 0 || owedByUs !== 0 || foreign?.owedToUs || foreign?.owedByUs)) {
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

/** The same rule as the trigger: an entry in the wrong currency has to be reversed first. */
async function checkLoanCurrency(tx: Tx, company: { id: string; name: string; loanCurrency: string }, wanted: string) {
  const left = await tx.journalLine.count({
    where: {
      connectedCompanyId: company.id,
      account: { connectedRole: { in: ["OWED_BY", "OWED_TO"] } },
      ...(wanted === BASE_CURRENCY ? {} : { OR: [{ currency: null }, { currency: { not: wanted } }] }),
      NOT: { entry: { status: "POSTED", OR: [{ reversesId: { not: null } }, { reversedBy: { is: { status: "POSTED" } } }] } },
    },
  });
  if (left > 0) {
    throw new AccountingError(
      "HAS_OTHER_CURRENCY",
      `Loans with ${company.name} are already recorded in ${company.loanCurrency}. If that was a mistake, unmatch and reverse those entries, change this, then record them again`,
      409
    );
  }
}

/** For one added by mistake: with anything in the books it is archived instead. */
export async function deleteConnectedCompany(tx: Tx, id: string, actor: AuditActor): Promise<void> {
  const existing = await lockConnectedCompany(tx, id);
  if (await tx.journalLine.count({ where: { connectedCompanyId: id } })) {
    throw new AccountingError("COMPANY_IN_USE", `${existing.name} has entries in the books: archive it instead of deleting`, 409);
  }
  if (await tx.connectedDocument.count({ where: { companyId: id } })) {
    throw new AccountingError("COMPANY_IN_USE", `${existing.name} has paperwork on file: archive it instead of deleting`, 409);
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

/** What is known about a document without its contents: never put `data` in a list or an audit row. */
export const documentMeta = {
  id: true,
  kind: true,
  fileName: true,
  contentType: true,
  size: true,
  sha256: true,
  uploadedById: true,
  createdAt: true,
} satisfies Prisma.ConnectedDocumentSelect;

/** Files a signed agreement or other paperwork against a company. */
export async function addCompanyDocument(
  tx: Tx,
  companyId: string,
  file: { kind: DocumentKind; fileName: string; bytes: Uint8Array },
  actor: AuditActor
) {
  await lockConnectedCompany(tx, companyId);
  const existing = await tx.connectedDocument.findMany({ where: { companyId }, select: documentMeta });
  if (existing.length >= MAX_DOCUMENTS_PER_COMPANY) {
    throw new AccountingError("TOO_MANY_FILES", `A company can have at most ${MAX_DOCUMENTS_PER_COMPANY} documents`, 422);
  }
  const document = await tx.connectedDocument.create({
    data: { companyId, kind: file.kind, ...attachmentColumns(file, "the document", existing), uploadedById: userId(actor) },
    select: documentMeta,
  });
  await recordAudit(tx, {
    actor,
    action: "connected_company.attach",
    entityType: "ConnectedCompany",
    entityId: companyId,
    after: document,
  });
  return document;
}

/** Only by whoever uploaded it, within 24 hours: after that it is evidence. */
export async function removeCompanyDocument(tx: Tx, companyId: string, documentId: string, actor: AuditActor): Promise<void> {
  await lockConnectedCompany(tx, companyId);
  const document = await tx.connectedDocument.findFirst({ where: { id: documentId, companyId }, select: documentMeta });
  if (!document) throw new AccountingError("NOT_FOUND", "Document not found", 404);
  if (!isOwnRecentUpload(document, userId(actor))) {
    throw new AccountingError(
      "KEPT_AS_EVIDENCE",
      "This document is kept as evidence: only the person who uploaded it can remove it, within 24 hours",
      409
    );
  }
  await tx.connectedDocument.delete({ where: { id: documentId } });
  await recordAudit(tx, {
    actor,
    action: "connected_company.detach",
    entityType: "ConnectedCompany",
    entityId: companyId,
    before: document,
  });
}

export const NOTHING: CompanyBalances = { invested: 0, owedToUs: 0, owedByUs: 0, foreign: null };
/** The balances that are in pounds. */
export type SterlingBalance = Exclude<keyof CompanyBalances, "foreign">;
const BALANCE_OF: Record<ConnectedRole, SterlingBalance> = {
  INVESTMENT: "invested",
  OWED_BY: "owedToUs",
  OWED_TO: "owedByUs",
};

/** Each company's balances from the posted ledger, by company id; all of it, or up to a day. */
export async function balancesByCompany(
  db: Reader,
  { companyId, asAt }: { companyId?: string; asAt?: Date } = {}
): Promise<Map<string, CompanyBalances>> {
  const [accounts, abroad] = await Promise.all([
    db.ledgerAccount.findMany({ where: { connectedRole: { not: null } }, select: { id: true, connectedRole: true } }),
    db.connectedCompany.findMany({
      where: { loanCurrency: { not: BASE_CURRENCY }, ...(companyId ? { id: companyId } : {}) },
      select: { id: true, loanCurrency: true },
    }),
  ]);
  const roleOf = new Map(accounts.map((a) => [a.id, a.connectedRole!]));
  const sums = await db.journalLine.groupBy({
    by: ["connectedCompanyId", "accountId"],
    where: {
      accountId: { in: [...roleOf.keys()] },
      connectedCompanyId: companyId ?? { not: null },
      entry: { status: "POSTED", ...(asAt ? { date: { lte: asAt } } : {}) },
    },
    _sum: { debit: true, credit: true, currencyAmount: true },
  });
  const result = new Map<string, CompanyBalances>(
    abroad.map((c) => [c.id, { ...NOTHING, foreign: { currency: c.loanCurrency, owedToUs: 0, owedByUs: 0 } }])
  );
  for (const s of sums) {
    const role = roleOf.get(s.accountId)!;
    const net = toPence(s._sum.debit ?? 0) - toPence(s._sum.credit ?? 0);
    const balances = result.get(s.connectedCompanyId!) ?? { ...NOTHING };
    // What we owe is a credit balance; `0 -` so that nothing is plain zero.
    const key = BALANCE_OF[role];
    balances[key] = role === "OWED_TO" ? 0 - net : net;
    if (balances.foreign && key !== "invested") {
      const units = toPence(s._sum.currencyAmount ?? 0);
      balances.foreign[key] = role === "OWED_TO" ? 0 - units : units;
    }
    result.set(s.connectedCompanyId!, balances);
  }
  return result;
}

export async function companyBalances(db: Reader, id: string): Promise<CompanyBalances> {
  return (await balancesByCompany(db, { companyId: id })).get(id) ?? { ...NOTHING };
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
    loanCurrency: c.loanCurrency,
    loanTerms: c.loanTerms,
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
    select: { id: true, name: true, relationship: true, loanCurrency: true, contact: { select: { name: true } } },
  });
  return companies.map(({ contact, ...c }) => ({ ...c, names: contact ? [c.name, contact.name] : [c.name] }));
}
