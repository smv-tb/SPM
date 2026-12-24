import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { fromPence, toPence, type Pence } from "@/lib/money";
import { recordAudit, type AuditActor } from "@/lib/audit";
import { BASE_CURRENCY, isForeignCurrency } from "@/lib/currency";
import { accountNumberProblem, cleanAccountNumber } from "./account-details";
import { AccountingError } from "./errors";
import { amountIn } from "./foreign";
import { userId } from "./invoices";
import { isBankAccountCode, isCardAccountCode } from "./payment";
import { markBankDetailsChanged } from "./bank-details-change";
import {
  auditableBankAccount, bankAccountIndex, bankAccountNumberContext, duplicateWhere, numberScope, openNumber, sealNumber,
} from "./bank-numbers";
import { randomUUID } from "node:crypto";
import { actorLabel } from "@/lib/security-alerts";
import {
  CARD_PROFILE,
  LLOYDS_PROFILE,
  DATE_FORMATS,
  HEADING_SEARCH_ROWS,
  UNKNOWN_PROFILE,
  StatementFileError,
  buildLines,
  checkBalances,
  chronological,
  columnNames,
  dateFormatsThatFit,
  decodeStatement,
  detectDelimiter,
  fingerprintKeys,
  headingRow,
  lineRowCount,
  parseCsv,
  parseStatementDate,
  profileFrom,
  resolveColumns,
  suggestColumns,
  type BalanceBreak,
  type ColumnProblem,
  type DateFormat,
  type ImportProfile,
  type ParsedLine,
} from "./statement-import";

/**
 * The only code that writes bank accounts, statement imports and statement
 * lines. A statement is the bank's record, not a posting: nothing here
 * touches the ledger. Reconciliation (Phase 6) matches lines to the books.
 *
 * A company credit card is a bank account of kind CREDIT_CARD: the same
 * statements, lines and reconciliation, booked to a 20xx liability account.
 * Amounts keep one meaning for both kinds — positive is money in, negative
 * money out — so a card purchase is negative and a repayment positive, and a
 * card's balance is negative while we owe on it, exactly as its ledger
 * account reads as debit minus credit.
 *
 * A bank account can be kept in another currency. Everything on its statement
 * is then in that currency, as integer minor units like pence; only the ledger
 * behind it is in sterling.
 */

type Tx = Prisma.TransactionClient;
type Reader = Pick<Tx, "bankAccount" | "statementLine">;

// ── Bank accounts ───────────────────────────────────────────────────────────

export type BankAccountKind = "BANK" | "CREDIT_CARD";

export interface BankAccountInput {
  name: string;
  /** Omitted means a bank account. */
  kind?: BankAccountKind;
  ledgerAccountId: string;
  /** What the account is kept in. Omitted means sterling; it cannot change later. */
  currency?: string;
  /** The bank's name: a foreign account has this instead of a sort code. */
  bankName?: string | null;
  /** A bank account's details. */
  sortCode?: string | null;
  accountNumber?: string | null;
  /** A credit card's last four digits; the full number is never taken. */
  cardLastFour?: string | null;
}

function normaliseLastFour(value: string | null | undefined): string {
  const digits = (value ?? "").replace(/\s/g, "");
  if (!/^\d{4}$/.test(digits)) {
    throw new AccountingError("INVALID_CARD_DIGITS", "Give the last four digits of the card, and only those", 422);
  }
  return digits;
}

interface AccountDetails {
  sortCode: string | null;
  bankName: string | null;
  accountNumber: string;
}

function normaliseDetails(
  currency: string,
  input: { sortCode?: string | null; bankName?: string | null; accountNumber?: string | null }
): AccountDetails {
  const accountNumber = cleanAccountNumber(input.accountNumber ?? "");
  const wrong = accountNumberProblem(currency, accountNumber);
  if (currency !== BASE_CURRENCY) {
    if (input.sortCode) throw new AccountingError("NOT_FOR_FOREIGN", "Only a UK sterling account has a sort code", 422);
    const bankName = input.bankName?.trim() ?? "";
    if (!bankName) throw new AccountingError("INVALID_BANK_NAME", "Say which bank the account is with", 422);
    if (wrong) throw new AccountingError("INVALID_ACCOUNT_NUMBER", wrong, 422);
    return { sortCode: null, bankName, accountNumber };
  }
  if (input.bankName) {
    throw new AccountingError("NOT_FOR_STERLING", "A UK account is identified by its sort code, not the bank's name", 422);
  }
  const sortCode = (input.sortCode ?? "").replace(/[\s-]/g, "");
  if (!/^\d{6}$/.test(sortCode)) {
    throw new AccountingError("INVALID_SORT_CODE", "A sort code is six digits, e.g. 30-99-50", 422);
  }
  if (wrong) throw new AccountingError("INVALID_ACCOUNT_NUMBER", wrong, 422);
  return { sortCode, bankName: null, accountNumber };
}

const scopeOf = (details: AccountDetails, currency: string) => numberScope({ sortCode: details.sortCode, currency });
const duplicate = (currency: string) =>
  new AccountingError(
    "DUPLICATE_ACCOUNT",
    currency === BASE_CURRENCY ? "That sort code and account number are already set up" : "That account number is already set up",
    409
  );

export async function createBankAccount(tx: Tx, input: BankAccountInput, actor: AuditActor) {
  const kind: BankAccountKind = input.kind ?? "BANK";
  const currency = input.currency ?? BASE_CURRENCY;
  if (currency !== BASE_CURRENCY && !isForeignCurrency(currency)) {
    throw new AccountingError("UNSUPPORTED_CURRENCY", `${currency} is not a currency the books can record`, 422);
  }
  const ledger = await tx.ledgerAccount.findUnique({ where: { id: input.ledgerAccountId } });
  if (kind === "CREDIT_CARD") {
    if (!ledger || ledger.type !== "LIABILITY" || !isCardAccountCode(ledger.code) || ledger.isArchived) {
      throw new AccountingError("NOT_A_CARD_ACCOUNT", "Choose a live 20xx credit card account in the chart", 422);
    }
  } else if (!ledger || ledger.type !== "ASSET" || !isBankAccountCode(ledger.code) || ledger.isArchived) {
    throw new AccountingError("NOT_A_BANK_ACCOUNT", "Choose a live 12xx bank account in the chart", 422);
  }
  if (await tx.bankAccount.findUnique({ where: { ledgerAccountId: ledger.id } })) {
    throw new AccountingError(
      "ALREADY_LINKED",
      `${ledger.code} ${ledger.name} already has a ${kind === "CREDIT_CARD" ? "credit card" : "bank account"}`,
      409
    );
  }

  if (kind === "CREDIT_CARD") {
    if (currency !== BASE_CURRENCY) {
      throw new AccountingError("NOT_FOR_A_CARD", "A company credit card is kept in sterling", 422);
    }
    if (input.sortCode || input.accountNumber || input.bankName) {
      throw new AccountingError("NOT_FOR_A_CARD", "A credit card has no sort code or account number", 422);
    }
    const card = await tx.bankAccount.create({
      data: {
        name: input.name.trim(),
        kind,
        ledgerAccountId: ledger.id,
        cardLastFour: normaliseLastFour(input.cardLastFour),
      },
    });
    await recordAudit(tx, {
      actor,
      action: "bank_account.create",
      entityType: "BankAccount",
      entityId: card.id,
      after: auditableBankAccount(card),
    });
    // Not a change of payee details: nobody pays us on a credit card.
    return card;
  }
  if (input.cardLastFour) {
    throw new AccountingError("NOT_FOR_A_BANK_ACCOUNT", "Card digits belong to a credit card, not a bank account", 422);
  }

  const details = normaliseDetails(currency, input);
  const scope = scopeOf(details, currency);
  if (await tx.bankAccount.findFirst({ where: duplicateWhere(scope, details.accountNumber) })) throw duplicate(currency);
  // The database refuses this too: a sterling line on the account could never be reconciled.
  if (
    currency !== BASE_CURRENCY &&
    (await tx.journalLine.count({ where: { accountId: ledger.id, OR: [{ currency: null }, { currency: { not: currency } }] } }))
  ) {
    throw new AccountingError(
      "HAS_OTHER_CURRENCY",
      `${ledger.code} ${ledger.name} already has entries that are not in ${currency}. Add a new 12xx account for it in the chart`,
      409
    );
  }

  // The id is chosen here because the sealed number is bound to its own row.
  const id = randomUUID();
  const account = await tx.bankAccount.create({
    data: {
      id,
      name: input.name.trim(),
      ledgerAccountId: ledger.id,
      currency,
      bankName: details.bankName,
      sortCode: details.sortCode,
      accountNumber: sealNumber(details.accountNumber, bankAccountNumberContext(id)),
      accountNumberIdx: bankAccountIndex(scope, details.accountNumber),
    },
  });
  await recordAudit(tx, {
    actor,
    action: "bank_account.create",
    entityType: "BankAccount",
    entityId: account.id,
    after: auditableBankAccount(account),
  });
  // A new place for money to go is a change of payee details, like editing one.
  await markBankDetailsChanged(tx, actorLabel(actor));
  return account;
}

export async function updateBankAccount(
  tx: Tx,
  id: string,
  input: { name?: string; sortCode?: string; bankName?: string; accountNumber?: string; cardLastFour?: string; isArchived?: boolean },
  actor: AuditActor
) {
  const existing = await tx.bankAccount.findUnique({ where: { id } });
  if (!existing) throw new AccountingError("NOT_FOUND", "Bank account not found", 404);

  const data: Prisma.BankAccountUpdateInput = {};
  let detailsChanged = false;
  if (input.name !== undefined) data.name = input.name.trim();
  if (input.isArchived !== undefined) data.isArchived = input.isArchived;
  if (input.cardLastFour !== undefined) {
    if (existing.kind !== "CREDIT_CARD") {
      throw new AccountingError("NOT_FOR_A_BANK_ACCOUNT", "Card digits belong to a credit card, not a bank account", 422);
    }
    // A replacement card keeps the account and its history; only the label moves.
    data.cardLastFour = normaliseLastFour(input.cardLastFour);
  }
  if (input.sortCode !== undefined || input.bankName !== undefined || input.accountNumber !== undefined) {
    if (existing.kind === "CREDIT_CARD" || existing.accountNumber === null) {
      throw new AccountingError("NOT_FOR_A_CARD", "A credit card has no sort code or account number", 422);
    }
    const currentNumber = openNumber(existing.accountNumber, bankAccountNumberContext(id));
    // Imported lines were checked against these details; changing them
    // afterwards would make that check meaningless.
    if (await tx.statementLine.count({ where: { bankAccountId: id } })) {
      throw new AccountingError(
        "HAS_STATEMENTS",
        "Statements have been imported against these details; they cannot change now",
        409
      );
    }
    const details = normaliseDetails(existing.currency, {
      sortCode: input.sortCode ?? existing.sortCode,
      bankName: input.bankName ?? existing.bankName,
      accountNumber: input.accountNumber ?? currentNumber,
    });
    const scope = scopeOf(details, existing.currency);
    const changed =
      details.sortCode !== existing.sortCode ||
      details.bankName !== existing.bankName ||
      details.accountNumber !== currentNumber;
    if (changed) {
      const clash = await tx.bankAccount.findFirst({
        where: { id: { not: id }, ...duplicateWhere(scope, details.accountNumber) },
      });
      if (clash) throw duplicate(existing.currency);
    }
    // Written even when unchanged, so an edit also converts a legacy plain-text row.
    data.sortCode = details.sortCode;
    data.bankName = details.bankName;
    data.accountNumber = sealNumber(details.accountNumber, bankAccountNumberContext(id));
    data.accountNumberIdx = bankAccountIndex(scope, details.accountNumber);
    detailsChanged = changed;
  }

  const account = await tx.bankAccount.update({ where: { id }, data });
  await recordAudit(tx, {
    actor,
    action: "bank_account.update",
    entityType: "BankAccount",
    entityId: id,
    before: auditableBankAccount(existing),
    after: auditableBankAccount(account),
  });
  if (detailsChanged) await markBankDetailsChanged(tx, actorLabel(actor));
  return { ...account, detailsChanged };
}

// ── Reading a file ──────────────────────────────────────────────────────────

export interface PreviewLine extends ParsedLine {
  duplicate: boolean;
}

export interface StatementPreview {
  encoding: string;
  delimiter: string;
  header: string[];
  /** Rows left out: above the headings, and below the last line. */
  leftOut: { above: string[]; below: string[] };
  /** The top of the file, for choosing the heading row; and the row in use (0 for none). */
  topRows: string[];
  headingRow: number;
  /** The mapped columns alone would find that row. */
  headingFoundWithout: boolean;
  /** Date formats every date in the file fits. */
  dateFormats: DateFormat[];
  /** New lines with the date, amount and balance of one already held under another description. */
  lookalikes: number;
  profile: ImportProfile;
  columnProblems: ColumnProblem[];
  /** The columns are a suggestion from the headings: someone has to confirm them. */
  suggested: boolean;
  /** Oldest first. */
  lines: PreviewLine[];
  counts: { total: number; invalid: number; duplicates: number; toImport: number };
  balances: { breaks: BalanceBreak[]; opening: Pence | null; closing: Pence | null };
  /**
   * Does the file pick up where the account's statement already stands?
   * Null when there is nothing to compare (no earlier lines, or no balances).
   */
  continuity: { previousBalance: Pence; previousDate: string; follows: boolean } | null;
  firstDate: string | null;
  lastDate: string | null;
}

const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

/**
 * Reads a statement file for one account without writing anything: every
 * line with its errors, which ones are already imported, and the balance
 * checks. Import runs exactly this again before it writes.
 */
export async function previewStatement(
  db: Reader,
  bankAccountId: string,
  bytes: Uint8Array,
  profileOverride?: unknown
): Promise<StatementPreview & { fingerprints: string[] }> {
  const account = await db.bankAccount.findUnique({ where: { id: bankAccountId } });
  if (!account) throw new AccountingError("NOT_FOUND", "Bank account not found", 404);
  if (account.isArchived) throw new AccountingError("ARCHIVED", `${account.name} is archived`, 409);

  // A card starts from the card layout, and a foreign bank from none at all:
  // never from Lloyds' columns.
  let profile = profileFrom(
    profileOverride ?? account.importProfile,
    account.kind === "CREDIT_CARD" ? CARD_PROFILE : account.currency !== BASE_CURRENCY ? UNKNOWN_PROFILE : LLOYDS_PROFILE
  );
  let decoded: ReturnType<typeof decodeStatement>;
  let rows: string[][];
  let delimiter: string;
  try {
    decoded = decodeStatement(bytes);
    delimiter = profile.delimiter ?? detectDelimiter(decoded.text);
    rows = parseCsv(decoded.text, delimiter);
  } catch (error) {
    if (error instanceof StatementFileError) throw new AccountingError("BAD_FILE", error.message, 422);
    throw error;
  }

  if (rows.length === 0) throw new AccountingError("BAD_FILE", "The file has no lines", 422);
  const heading = headingRow(rows, profile);
  if (heading >= rows.length - 1) throw new AccountingError("BAD_FILE", "The file has a header but no lines", 422);
  const header = columnNames(
    heading < 0 ? Array<string>(rows.reduce((most, row) => Math.max(most, row.length), 0)).fill("") : rows[heading]
  );
  const below = rows.slice(heading + 1);
  let { index, problems } = resolveColumns(header, profile);
  // Totals and small print share the date column, so only what reads as a date counts.
  const formatsThatFit = (at: number | undefined) =>
    at === undefined
      ? []
      : dateFormatsThatFit(
          below.map((r) => r[at] ?? "").filter((v) => DATE_FORMATS.some((f) => parseStatementDate(v, f) !== null))
        );
  // The remembered or standard layout is not this file's: start from its
  // headings instead. Shown for checking; settings someone sent are left alone.
  const suggested = profileOverride === undefined && problems.length > 0;
  if (suggested) {
    profile = { ...profile, columns: suggestColumns(header), amountSign: null };
    ({ index, problems } = resolveColumns(header, profile));
    const fits = formatsThatFit(index.date);
    if (fits.length > 0 && !fits.includes(profile.dateFormat)) profile = { ...profile, dateFormat: fits[0] };
  }
  const data = below.slice(0, lineRowCount(below, index, profile.dateFormat));
  const asText = (row: string[]) => row.map((c) => c.trim()).filter(Boolean).join(" · ").slice(0, 120);
  const base = {
    encoding: decoded.encoding,
    delimiter,
    header: header.map((h) => h.replace(/^﻿/, "").trim()),
    profile,
    columnProblems: problems,
    suggested,
    topRows: rows.slice(0, HEADING_SEARCH_ROWS).map(asText),
    headingRow: heading + 1,
    headingFoundWithout: headingRow(rows, { ...profile, headingRow: null }) === heading,
    dateFormats: formatsThatFit(index.date),
    lookalikes: 0,
    leftOut: { above: rows.slice(0, Math.max(heading, 0)).map(asText), below: below.slice(data.length).map(asText) },
  };
  if (problems.length > 0) {
    return {
      ...base,
      lines: [],
      counts: { total: data.length, invalid: data.length, duplicates: 0, toImport: 0 },
      balances: { breaks: [], opening: null, closing: null },
      continuity: null,
      firstDate: null,
      lastDate: null,
      fingerprints: [],
    };
  }

  let parsed: ParsedLine[];
  try {
    parsed = chronological(
      buildLines(data, index, profile, {
        // A card file carries neither, so there is nothing to check a line against.
        sortCode: account.sortCode,
        currency: account.currency,
        accountNumber:
          account.accountNumber === null
            ? null
            : openNumber(account.accountNumber, bankAccountNumberContext(account.id)),
      }, heading + 2)
    );
  } catch (error) {
    if (error instanceof StatementFileError) throw new AccountingError("BAD_FILE", error.message, 422);
    throw error;
  }
  const fingerprints = fingerprintKeys(account.id, parsed).map((key) => sha256(key));
  const existing = new Set(
    (
      await db.statementLine.findMany({
        where: { bankAccountId: account.id, fingerprint: { in: fingerprints } },
        select: { fingerprint: true },
      })
    ).map((l) => l.fingerprint)
  );
  const lines: PreviewLine[] = parsed.map((line, i) => ({ ...line, duplicate: existing.has(fingerprints[i]) }));
  const fresh = lines.filter((l) => !l.duplicate && l.errors.length === 0);

  // The same line read with other settings has another description, so it is
  // not recognised as a duplicate. Lines held that this file does not contain,
  // yet which match a new one on everything else, give that away.
  const dates = lines.flatMap((l) => (l.date ? [l.date] : [])).sort();
  let lookalikes = 0;
  if (fresh.length > 0) {
    const inFile = new Set(fingerprints);
    const held = (
      await db.statementLine.findMany({
        where: {
          bankAccountId: account.id,
          date: { gte: new Date(`${dates[0]}T00:00:00Z`), lte: new Date(`${dates.at(-1)}T00:00:00Z`) },
        },
        select: { date: true, amount: true, balance: true, fingerprint: true },
      })
    ).filter((l) => !inFile.has(l.fingerprint));
    const byKey = new Map<string, (Pence | null)[]>();
    for (const l of held) {
      const key = `${l.date.toISOString().slice(0, 10)}|${toPence(l.amount)}`;
      byKey.set(key, [...(byKey.get(key) ?? []), l.balance === null ? null : toPence(l.balance)]);
    }
    for (const l of fresh) {
      const balances = byKey.get(`${l.date}|${l.amount}`) ?? [];
      const at = balances.findIndex((b) => b === null || l.balance === null || b === l.balance);
      if (at >= 0) {
        balances.splice(at, 1);
        lookalikes++;
      }
    }
  }

  // Does the first new line follow the last line already held before it?
  let continuity: StatementPreview["continuity"] = null;
  const first = fresh[0];
  if (first?.date && first.balance !== null && first.amount !== null) {
    const previous = await db.statementLine.findFirst({
      where: { bankAccountId: account.id, date: { lte: new Date(`${first.date}T00:00:00Z`) }, balance: { not: null } },
      orderBy: [{ date: "desc" }, { sequence: "desc" }],
    });
    if (previous?.balance) {
      const previousBalance = toPence(previous.balance);
      continuity = {
        previousBalance,
        previousDate: previous.date.toISOString().slice(0, 10),
        follows: previousBalance + first.amount === first.balance,
      };
    }
  }

  return {
    ...base,
    lookalikes,
    lines,
    counts: {
      total: lines.length,
      invalid: lines.filter((l) => l.errors.length > 0).length,
      duplicates: lines.filter((l) => l.duplicate).length,
      toImport: fresh.length,
    },
    balances: checkBalances(lines),
    continuity,
    firstDate: dates[0] ?? null,
    lastDate: dates.at(-1) ?? null,
    fingerprints,
  };
}

// ── Importing ───────────────────────────────────────────────────────────────

export interface ImportOptions {
  fileName: string;
  bytes: Uint8Array;
  profile?: unknown;
  /** The running balance does not follow somewhere in the file; import anyway. */
  allowBalanceBreaks?: boolean;
  /** Some lines look already held under another description; import anyway. */
  allowLookalikes?: boolean;
}

/**
 * Imports a statement file: re-reads it exactly as the preview did, refuses
 * it while any line is wrong, skips lines already held (they are shown, not
 * silently dropped) and writes the rest as one import. The account row is
 * locked so two imports of the same account queue.
 */
export async function importStatement(tx: Tx, bankAccountId: string, options: ImportOptions, actor: AuditActor) {
  await tx.$queryRaw`SELECT 1 FROM "bank_accounts" WHERE "id" = ${bankAccountId} FOR UPDATE`;
  const preview = await previewStatement(tx, bankAccountId, options.bytes, options.profile);

  if (preview.columnProblems.length > 0 || preview.suggested) {
    throw new AccountingError("BAD_COLUMNS", "Match the file's columns before importing", 422);
  }
  if (preview.counts.invalid > 0) {
    throw new AccountingError(
      "INVALID_LINES",
      `${preview.counts.invalid} line${preview.counts.invalid === 1 ? " has" : "s have"} errors; fix the file or the format and try again`,
      422
    );
  }
  if (preview.balances.breaks.length > 0 && !options.allowBalanceBreaks) {
    throw new AccountingError(
      "BALANCE_BREAKS",
      "The running balance does not follow on every line: a line may be missing. Check the file, or confirm to import anyway",
      422
    );
  }
  if (preview.lookalikes > 0 && !options.allowLookalikes) {
    throw new AccountingError(
      "LOOKALIKES",
      `${preview.lookalikes} line${preview.lookalikes === 1 ? " looks" : "s look"} already imported under another description. Check which columns make up the description, or confirm to import anyway`,
      422
    );
  }
  if (preview.counts.toImport === 0) {
    throw new AccountingError("NOTHING_NEW", "Every line in this file has already been imported", 409);
  }

  const last = await tx.statementLine.aggregate({ where: { bankAccountId }, _max: { sequence: true } });
  let sequence = last._max.sequence ?? 0;

  const batch = await tx.statementImport.create({
    data: {
      bankAccountId,
      fileName: options.fileName.slice(0, 200),
      fileHash: sha256(options.bytes),
      encoding: preview.encoding,
      lineCount: preview.counts.toImport,
      duplicateCount: preview.counts.duplicates,
      firstDate: preview.firstDate ? new Date(`${preview.firstDate}T00:00:00Z`) : null,
      lastDate: preview.lastDate ? new Date(`${preview.lastDate}T00:00:00Z`) : null,
      openingBalance: preview.balances.opening === null ? null : fromPence(preview.balances.opening),
      closingBalance: preview.balances.closing === null ? null : fromPence(preview.balances.closing),
      createdById: userId(actor),
    },
  });

  try {
    await tx.statementLine.createMany({
      data: preview.lines.flatMap((line, i) =>
        line.duplicate
          ? []
          : [
              {
                bankAccountId,
                importId: batch.id,
                date: new Date(`${line.date}T00:00:00Z`),
                type: line.type,
                description: line.description,
                amount: fromPence(line.amount!),
                balance: line.balance === null ? null : fromPence(line.balance),
                sequence: ++sequence,
                fingerprint: preview.fingerprints[i],
              },
            ]
      ),
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new AccountingError("DUPLICATE_LINES", "Some of these lines were imported a moment ago; preview again", 409);
    }
    throw error;
  }

  // What worked is remembered for this account's next file. A chosen heading
  // row is not, when the columns find it: the title above may be longer next time.
  const { headingRow: chosen, ...rest } = preview.profile;
  const found = chosen && preview.headingFoundWithout ? null : chosen;
  await tx.bankAccount.update({
    where: { id: bankAccountId },
    data: { importProfile: { ...rest, headingRow: found ?? null } as unknown as Prisma.InputJsonValue },
  });

  await recordAudit(tx, {
    actor,
    action: "statement.import",
    entityType: "StatementImport",
    entityId: batch.id,
    after: {
      ...batch,
      balanceBreaks: preview.balances.breaks,
      allowedBalanceBreaks: Boolean(options.allowBalanceBreaks && preview.balances.breaks.length),
      allowedLookalikes: preview.lookalikes,
      continuity: preview.continuity,
    },
  });
  return { batch, preview };
}

/**
 * Rolls an import back: its lines go, the import stays on record as undone.
 * Refused once any of its lines has been reconciled.
 */
export async function undoStatementImport(tx: Tx, importId: string, actor: AuditActor) {
  const batch = await tx.statementImport.findUnique({ where: { id: importId } });
  if (!batch) throw new AccountingError("NOT_FOUND", "Import not found", 404);
  if (batch.status === "UNDONE") throw new AccountingError("ALREADY_UNDONE", "This import was already undone", 409);
  await tx.$queryRaw`SELECT 1 FROM "bank_accounts" WHERE "id" = ${batch.bankAccountId} FOR UPDATE`;

  const reconciled = await tx.statementLine.count({ where: { importId, reconciledAt: { not: null } } });
  if (reconciled > 0) {
    throw new AccountingError(
      "RECONCILED",
      `${reconciled} line${reconciled === 1 ? " is" : "s are"} already reconciled; un-reconcile before undoing`,
      409
    );
  }

  const { count } = await tx.statementLine.deleteMany({ where: { importId } });
  const undone = await tx.statementImport.update({
    where: { id: importId },
    data: { status: "UNDONE", undoneAt: new Date(), undoneById: userId(actor) },
  });
  await recordAudit(tx, {
    actor,
    action: "statement.undo",
    entityType: "StatementImport",
    entityId: importId,
    before: batch,
    after: { ...undone, linesRemoved: count },
  });
  return undone;
}

export interface BankPosition {
  /** Both balances are in the account's own currency. */
  statementBalance: Pence | null;
  statementDate: string | null;
  booksBalance: Pence;
  /** What the books hold it at in sterling: the same as `booksBalance` on a sterling account. */
  booksSterling: Pence;
  unreconciled: number;
}

/** The statement's latest balance and the books' balance on the same account. */
export async function bankPosition(
  db: Pick<Tx, "statementLine" | "journalLine">,
  account: { id: string; ledgerAccountId: string; currency: string }
): Promise<BankPosition> {
  const [latest, books, unreconciled] = await Promise.all([
    db.statementLine.findFirst({
      where: { bankAccountId: account.id, balance: { not: null } },
      orderBy: [{ date: "desc" }, { sequence: "desc" }],
    }),
    db.journalLine.aggregate({
      where: { accountId: account.ledgerAccountId, entry: { status: "POSTED" } },
      _sum: { debit: true, credit: true, currencyAmount: true },
    }),
    db.statementLine.count({ where: { bankAccountId: account.id, reconciledAt: null } }),
  ]);
  const totals = { debit: books._sum.debit ?? 0, credit: books._sum.credit ?? 0, currencyAmount: books._sum.currencyAmount };
  return {
    statementBalance: latest?.balance ? toPence(latest.balance) : null,
    statementDate: latest ? latest.date.toISOString().slice(0, 10) : null,
    booksBalance: amountIn(totals, account.currency),
    booksSterling: amountIn(totals, BASE_CURRENCY),
    unreconciled,
  };
}
