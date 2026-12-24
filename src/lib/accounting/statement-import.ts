/**
 * Reading a bank statement file, as pure functions: decode the bytes, split
 * the CSV, map columns, parse dates and amounts by an explicit format, put
 * the lines in date order and check them against the bank's running balance.
 *
 * Nothing here guesses silently. A date format and a number format are part
 * of the import profile, chosen once per bank account; a value that does not
 * fit them is an error on that line, shown in the preview, not a best effort.
 *
 * No database and no Node built-ins, so the rules are unit-tested directly;
 * statements.ts does the writing.
 */

import type { Pence } from "@/lib/money";
import { BASE_CURRENCY, stripCurrency } from "@/lib/currency";

// ── Profiles ────────────────────────────────────────────────────────────────

export const STATEMENT_FIELDS = [
  "date",
  "type",
  "sortCode",
  "accountNumber",
  "description",
  "details",
  "debit",
  "credit",
  "amount",
  "direction",
  "balance",
  "currency",
] as const;
export type StatementField = (typeof STATEMENT_FIELDS)[number];

/**
 * Fields a statement must have; the rest are used when present. Amounts come
 * either as separate money-out and money-in columns (Lloyds' bank export) or
 * as one signed column (most credit card exports) — never both.
 */
export function requiredFields(profile: Pick<ImportProfile, "columns" | "amountSign">): readonly StatementField[] {
  if (!profile.columns.amount) return ["date", "description", "debit", "credit"];
  return profile.amountSign === "BY_COLUMN"
    ? ["date", "description", "amount", "direction"]
    : ["date", "description", "amount"];
}

export const FIELD_LABEL: Record<StatementField, string> = {
  date: "Date",
  type: "Transaction type",
  sortCode: "Sort code",
  accountNumber: "Account number",
  description: "Description",
  details: "More description",
  debit: "Money out",
  credit: "Money in",
  amount: "Amount (one column)",
  direction: "In or out",
  balance: "Balance",
  currency: "Currency",
};

export const DATE_FORMATS = [
  "DD/MM/YYYY",
  "DD-MM-YYYY",
  "DD.MM.YYYY",
  "DD/MM/YY",
  "DD MMM YYYY",
  "YYYY-MM-DD",
  "YYYY/MM/DD",
  "YYYYMMDD",
  "MM/DD/YYYY",
  "MM/DD/YY",
  "MMM DD YYYY",
] as const;
export type DateFormat = (typeof DATE_FORMATS)[number];

/** UK writes 1,234.56; much of the EU writes 1.234,56. Never inferred. */
export const NUMBER_FORMATS = ["UK", "EU"] as const;
export type NumberFormat = (typeof NUMBER_FORMATS)[number];

/**
 * What a positive number in a single amount column means. Banks write money
 * received as positive; card statements usually write a purchase as positive.
 * BY_COLUMN means another column says which (Debit/Credit, DR/CR).
 * Never inferred: with one amount column it must be chosen.
 */
export const AMOUNT_SIGNS = ["IN_POSITIVE", "OUT_POSITIVE", "BY_COLUMN"] as const;
export type AmountSign = (typeof AMOUNT_SIGNS)[number];

/** What separates the columns; null in a profile means "work it out". */
export const DELIMITERS = [",", ";", "\t", "|"] as const;
export type Delimiter = (typeof DELIMITERS)[number];

/** How far down a file the column headings are looked for. */
export const HEADING_SEARCH_ROWS = 50;

export interface ImportProfile {
  /** Header name for each field; null when the file has no such column. */
  columns: Partial<Record<StatementField, string | null>>;
  dateFormat: DateFormat;
  numberFormat: NumberFormat;
  /** Used only with a single amount column; null until someone has chosen. */
  amountSign?: AmountSign | null;
  /**
   * The balance column is the amount owed (a credit card), so it is held with
   * its sign turned: money we owe is a negative balance, as in the books.
   */
  balanceOwed?: boolean;
  /** The money-out column is written with a minus sign. */
  outNegative?: boolean;
  delimiter?: Delimiter | null;
  /** Row the headings are on, from 1, not counting blank rows; 0 when the file has none; null to find them. */
  headingRow?: number | null;
}

/** Lloyds' statement export, as the business's own file headers it. */
export const LLOYDS_PROFILE: ImportProfile = {
  columns: {
    date: "Transaction Date",
    type: "Transaction Type",
    sortCode: "Sort Code",
    accountNumber: "Account Number",
    description: "Transaction Description",
    debit: "Debit Amount",
    credit: "Credit Amount",
    balance: "Balance",
  },
  dateFormat: "DD/MM/YYYY",
  numberFormat: "UK",
  amountSign: null,
  balanceOwed: false,
  outNegative: false,
  delimiter: null,
  headingRow: null,
};

/**
 * The company card's activity export, as the business's own file headers it:
 * `Date, Description, Amount`, DD/MM/YYYY, newest first, a purchase or fee
 * positive and "PAYMENT RECEIVED" negative, no balance column. Another
 * issuer's file is remapped on the import screen (where the sign is shown and
 * can be turned), and what worked is remembered for that card.
 */
export const CARD_PROFILE: ImportProfile = {
  columns: {
    date: "Date",
    type: null,
    sortCode: null,
    accountNumber: null,
    description: "Description",
    debit: null,
    credit: null,
    amount: "Amount",
    balance: null,
  },
  dateFormat: "DD/MM/YYYY",
  numberFormat: "UK",
  amountSign: "OUT_POSITIVE",
  balanceOwed: false,
  outNegative: false,
  delimiter: null,
  headingRow: null,
};

/**
 * A foreign bank's file, before anyone has seen one: nothing is mapped, so the
 * import screen asks for every column instead of guessing at a layout.
 */
export const UNKNOWN_PROFILE: ImportProfile = {
  columns: {
    date: null,
    type: null,
    sortCode: null,
    accountNumber: null,
    description: null,
    debit: null,
    credit: null,
    amount: null,
    balance: null,
  },
  dateFormat: "DD/MM/YYYY",
  numberFormat: "UK",
  amountSign: null,
  balanceOwed: false,
  outNegative: false,
  delimiter: null,
  headingRow: null,
};

/** Reads a stored profile, falling back to `fallback` (Lloyds) for anything missing or malformed. */
export function profileFrom(stored: unknown, fallback: ImportProfile = LLOYDS_PROFILE): ImportProfile {
  const value = (stored ?? {}) as Partial<ImportProfile>;
  return {
    columns: { ...fallback.columns, ...(value.columns && typeof value.columns === "object" ? value.columns : {}) },
    dateFormat: DATE_FORMATS.includes(value.dateFormat as DateFormat)
      ? (value.dateFormat as DateFormat)
      : fallback.dateFormat,
    numberFormat: NUMBER_FORMATS.includes(value.numberFormat as NumberFormat)
      ? (value.numberFormat as NumberFormat)
      : fallback.numberFormat,
    amountSign: AMOUNT_SIGNS.includes(value.amountSign as AmountSign)
      ? (value.amountSign as AmountSign)
      : // An explicit null is someone un-choosing it: ask, rather than fall back.
        value.amountSign === null
        ? null
        : (fallback.amountSign ?? null),
    balanceOwed: typeof value.balanceOwed === "boolean" ? value.balanceOwed : (fallback.balanceOwed ?? false),
    outNegative: value.outNegative === true,
    delimiter: DELIMITERS.includes(value.delimiter as Delimiter) ? (value.delimiter as Delimiter) : null,
    headingRow:
      Number.isInteger(value.headingRow) && value.headingRow! >= 0 && value.headingRow! <= HEADING_SEARCH_ROWS
        ? value.headingRow!
        : null,
  };
}

// ── Bytes and CSV ───────────────────────────────────────────────────────────

export const MAX_STATEMENT_BYTES = 5 * 1024 * 1024;
export const MAX_STATEMENT_LINES = 20_000;

export class StatementFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StatementFileError";
  }
}

/**
 * Text from the uploaded bytes: UTF-8 (BOM stripped) when the bytes are
 * valid UTF-8, otherwise Windows-1252 — what Excel writes, and where "£" is a
 * single byte that UTF-8 would reject. A file with NUL bytes is not text.
 */
export function decodeStatement(bytes: Uint8Array): { text: string; encoding: "utf-8" | "windows-1252" } {
  if (bytes.length === 0) throw new StatementFileError("The file is empty");
  if (bytes.length > MAX_STATEMENT_BYTES) throw new StatementFileError("The file is larger than 5 MB");
  if (bytes.includes(0)) throw new StatementFileError("That is not a text (CSV) file");
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
    return { text, encoding: "utf-8" };
  } catch {
    return { text: new TextDecoder("windows-1252").decode(bytes), encoding: "windows-1252" };
  }
}

/** Comma, tab, semicolon or bar: whichever splits the first line that has any of them most. */
export function detectDelimiter(text: string): Delimiter {
  const header = text.split(/\r?\n/).find((l) => /[,;\t|]/.test(l)) ?? "";
  const counts = DELIMITERS.map((d) => [d, header.split(d).length - 1] as const);
  const best = counts.reduce((a, b) => (b[1] > a[1] ? b : a));
  return best[1] > 0 ? best[0] : ",";
}

/**
 * RFC 4180 CSV: quoted fields may hold the delimiter, newlines and doubled
 * quotes. Blank lines are dropped. Every cell is returned as written.
 */
export function parseCsv(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let i = 0;

  const endRow = () => {
    row.push(cell);
    if (row.some((c) => c.trim() !== "")) rows.push(row);
    row = [];
    cell = "";
  };

  while (i < text.length) {
    const char = text[i];
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        continue;
      }
      cell += char;
      i++;
      continue;
    }
    if (char === '"' && cell === "") {
      quoted = true;
    } else if (char === delimiter) {
      row.push(cell);
      cell = "";
    } else if (char === "\n" || char === "\r") {
      endRow();
      if (char === "\r" && text[i + 1] === "\n") i++;
    } else {
      cell += char;
    }
    i++;
  }
  if (quoted) throw new StatementFileError("The file ends inside a quoted value");
  if (cell !== "" || row.length > 0) endRow();
  return rows;
}

// ── Values ──────────────────────────────────────────────────────────────────

/** Excel prefixes text that looks numeric with an apostrophe: `'30-99-50`. */
function clean(value: string | undefined): string {
  return (value ?? "").trim().replace(/^'/, "").trim();
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH_NAME = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";

/** How each format is written, and which part is which. */
const DATE_PATTERNS: Record<DateFormat, { re: RegExp; order: "DMY" | "MDY" | "YMD" }> = {
  "DD/MM/YYYY": { re: /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/, order: "DMY" },
  "DD-MM-YYYY": { re: /^(\d{1,2})-(\d{1,2})-(\d{4})$/, order: "DMY" },
  "DD.MM.YYYY": { re: /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/, order: "DMY" },
  "DD/MM/YY": { re: /^(\d{1,2})\/(\d{1,2})\/(\d{2})$/, order: "DMY" },
  "DD MMM YYYY": { re: new RegExp(`^(\\d{1,2})[ /-]${MONTH_NAME}[ /-](\\d{4}|\\d{2})$`, "i"), order: "DMY" },
  "YYYY-MM-DD": { re: /^(\d{4})-(\d{1,2})-(\d{1,2})$/, order: "YMD" },
  "YYYY/MM/DD": { re: /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/, order: "YMD" },
  YYYYMMDD: { re: /^(\d{4})(\d{2})(\d{2})$/, order: "YMD" },
  "MM/DD/YYYY": { re: /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/, order: "MDY" },
  "MM/DD/YY": { re: /^(\d{1,2})\/(\d{1,2})\/(\d{2})$/, order: "MDY" },
  "MMM DD YYYY": { re: new RegExp(`^${MONTH_NAME}[ /-](\\d{1,2}),?[ /-](\\d{4}|\\d{2})$`, "i"), order: "MDY" },
};
/** A time after the date is the bank's detail, not ours: the day is as the bank wrote it. */
const TIME = /[T ,]\s?\d{1,2}:\d{2}(:\d{2}(\.\d{1,9})?)?\s?([AP]M)?\s?(Z|UTC|GMT|[+-]\d{2}:?\d{2})?$/i;

/** A calendar date in the given format, as "YYYY-MM-DD", or null if it is not one. */
export function parseStatementDate(value: string, format: DateFormat): string | null {
  const v = clean(value);
  if (v.length > 60) return null;
  const { re, order } = DATE_PATTERNS[format];
  const m = re.exec(v.replace(TIME, "").trim());
  if (!m) return null;
  const part = (letter: string) => {
    const text = m[order.indexOf(letter) + 1];
    if (letter === "M" && !/^\d/.test(text)) return MONTHS.indexOf(text.slice(0, 3).toLowerCase()) + 1;
    return letter === "Y" && text.length === 2 ? 2000 + Number(text) : Number(text);
  };
  const [year, month, day] = [part("Y"), part("M"), part("D")];
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null; // 31/02 and friends
  }
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** The formats that read every one of these dates; more than one means the file cannot say which. */
export function dateFormatsThatFit(values: string[]): DateFormat[] {
  const filled = values.filter((v) => clean(v));
  return filled.length === 0 ? [] : DATE_FORMATS.filter((f) => filled.every((v) => parseStatementDate(v, f) !== null));
}

/**
 * An amount in the given number format to pence. Blank is null (no amount in
 * that column). The account's own currency mark ("£"), spaces and thousands separators are accepted only where
 * they belong to the chosen format; anything else is undefined (invalid).
 * Brackets and a minus written last are negatives: "(12.50)", "12.50-".
 */
export function parseStatementAmount(
  value: string,
  format: NumberFormat,
  currency: string = BASE_CURRENCY
): Pence | null | undefined {
  let v = clean(value).replace(/\u2212/g, "-");
  if (/^\(.*\)$/.test(v)) v = `-${v.slice(1, -1).trim()}`;
  else if (/\d\s*-$/.test(v)) v = `-${v.slice(0, -1).trim()}`;
  v = stripCurrency(v, currency).replace(/\s/g, "");
  if (v === "") return null;
  // Lloyds drops the leading zero on amounts under £1: ".47", "-.73".
  v = format === "UK" ? v.replace(/^(-?)\.(?=\d)/, "$10.") : v.replace(/^(-?),(?=\d)/, "$10,");
  // Noughts beyond the second place change nothing: "1250.5000".
  v = v.replace(format === "UK" ? /(\.\d\d)0+$/ : /(,\d\d)0+$/, "$1");
  if (format === "UK") {
    if (!/^-?\d{1,3}(,\d{3})*(\.\d{1,2})?$|^-?\d+(\.\d{1,2})?$/.test(v)) return undefined;
    v = v.replace(/,/g, "");
  } else {
    if (!/^-?\d{1,3}(\.\d{3})*(,\d{1,2})?$|^-?\d+(,\d{1,2})?$/.test(v)) return undefined;
    v = v.replace(/\./g, "").replace(",", ".");
  }
  const negative = v.startsWith("-");
  const [whole, fraction = ""] = v.replace("-", "").split(".");
  const pence = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(pence)) return undefined;
  return negative ? -pence : pence;
}

/** An amount with any DR or CR beside it, which says which way the money went. */
function readAmount(value: string, format: NumberFormat, currency?: string) {
  const v = clean(value);
  const m = /^(CR|DR)\b\.?\s*|\s*(CR|DR)\.?$/i.exec(v);
  const mark = m ? ((m[1] ?? m[2]).toUpperCase() as "CR" | "DR") : null;
  const parsed = parseStatementAmount(m ? v.replace(m[0], "") : v, format, currency);
  // "-5 DR" says it twice, and "DR" alone says nothing.
  return { value: mark && (parsed == null || parsed < 0) ? undefined : parsed, mark };
}

const OUT_WORDS = new Set(["D", "DR", "DBIT", "DEBIT", "OUT", "MONEY OUT", "WITHDRAWAL", "PAID OUT", "-"]);
const IN_WORDS = new Set(["C", "CR", "CRDT", "CREDIT", "IN", "MONEY IN", "DEPOSIT", "PAID IN", "+"]);

export function normaliseSortCode(value: string): string {
  return clean(value).replace(/[\s-]/g, "");
}

export function normaliseAccountNumber(value: string): string {
  return clean(value).replace(/\s/g, "");
}

/** The description as compared for duplicates: case and spacing do not count. */
export function normaliseDescription(value: string): string {
  return value.trim().replace(/\s+/g, " ").toUpperCase();
}

// ── Lines ───────────────────────────────────────────────────────────────────

export interface ParsedLine {
  /** 1-based row in the file, not counting blank rows. */
  row: number;
  date: string | null;
  type: string | null;
  description: string;
  /** Signed: money in positive, money out negative. */
  amount: Pence | null;
  balance: Pence | null;
  errors: string[];
}

export interface ColumnProblem {
  field: StatementField;
  message: string;
}

const isValue = (cell: string) =>
  (/\d/.test(cell) && !/[A-Za-z]/.test(cell)) || DATE_FORMATS.some((f) => parseStatementDate(cell, f) !== null);

const headingText = (cell: string) => cell.replace(/^\uFEFF/, "").trim();
const headingKey = (cell: string) => headingText(cell).toLowerCase();

/** A name for every column: blank headings are numbered and repeated ones told apart, so each can be chosen. */
export function columnNames(row: string[]): string[] {
  const used = new Set<string>();
  return row.map((cell, i) => {
    const text = headingText(cell) || `Column ${i + 1}`;
    let name = text;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${text} (${n})`;
    used.add(name.toLowerCase());
    return name;
  });
}

/**
 * Where the column headings are, or -1 when the profile says there are none.
 * A row someone chose is used as it is. Otherwise it is the first row holding
 * every column the profile needs; failing that the first row, unless it cannot
 * be headings (some banks print the customer, period and balances above them),
 * and then the first that can be and has a dated row under it. With no such
 * row it is the first again, whose columns then fail to match, loudly.
 */
export function headingRow(rows: string[][], profile?: ImportProfile): number {
  if (profile?.headingRow === 0) return -1;
  if (profile?.headingRow) return Math.min(profile.headingRow, rows.length) - 1;
  const top = rows.slice(0, HEADING_SEARCH_ROWS);
  if (profile) {
    const wanted = requiredFields(profile).map((f) => profile.columns[f]?.trim().toLowerCase());
    const at = wanted.every(Boolean)
      ? top.findIndex((row) => {
          const names = columnNames(row).map(headingKey);
          return wanted.every((w) => names.includes(w!));
        })
      : -1;
    if (at >= 0) return at;
  }
  const couldBe = (row: string[]) => {
    const filled = row.map(clean).filter(Boolean);
    return filled.length >= 3 && !filled.some(isValue);
  };
  if (rows.length === 0 || couldBe(rows[0])) return 0;
  const at = top.findIndex(
    (row, i) =>
      couldBe(row) && (rows[i + 1] ?? []).some((c) => DATE_FORMATS.some((f) => parseStatementDate(c, f) !== null))
  );
  return Math.max(at, 0);
}

/** Headings banks commonly use, most telling first. */
const COMMON_HEADINGS: Partial<Record<StatementField, string[]>> = {
  date: ["transaction date", "txn date", "trans date", "trans. date", "date", "posting date", "posted date", "booking date", "completed date", "value date"],
  description: ["transaction description", "description", "remarks", "narration", "narrative", "details", "transaction details", "particulars", "memo", "reference", "name"],
  debit: ["debit amount", "debit", "debits", "money out", "paid out", "withdrawal", "withdrawals", "out"],
  credit: ["credit amount", "credit", "credits", "money in", "paid in", "deposit", "deposits", "in"],
  amount: ["amount", "transaction amount"],
  balance: ["balance", "running balance", "closing balance", "available balance"],
};

/**
 * A first go at which column is which, from headings banks commonly use. Only
 * ever a starting point shown on the import screen for someone to check, and
 * never what a positive amount means: that has to be chosen.
 */
export function suggestColumns(header: string[]): ImportProfile["columns"] {
  const names = header.map(headingKey);
  const find = (field: StatementField) => {
    const known = COMMON_HEADINGS[field]?.find((h) => names.includes(h));
    return known === undefined ? null : header[names.indexOf(known)];
  };
  const [debit, credit] = [find("debit"), find("credit")];
  const both = debit !== null && credit !== null;
  return {
    ...UNKNOWN_PROFILE.columns,
    date: find("date"),
    description: find("description"),
    debit: both ? debit : null,
    credit: both ? credit : null,
    amount: both ? null : find("amount"),
    balance: find("balance"),
  };
}

/**
 * How many of the data rows are the statement's lines. Totals and small print
 * after the last dated row are not, but a row there with anything in an amount
 * column still counts, so that it is reported and never quietly lost.
 */
export function lineRowCount(
  rows: string[][],
  index: Partial<Record<StatementField, number>>,
  dateFormat: DateFormat
): number {
  const has = (row: string[], field: StatementField) => index[field] !== undefined && clean(row[index[field]!]) !== "";
  const dated = (row: string[]) => index.date !== undefined && parseStatementDate(row[index.date] ?? "", dateFormat) !== null;
  if (!rows.some(dated)) return rows.length;
  let count = rows.length;
  while (count > 0) {
    const row = rows[count - 1];
    if (dated(row) || has(row, "debit") || has(row, "credit") || has(row, "amount")) break;
    count--;
  }
  return count;
}

/** Optional columns that change what a line says or checks: once mapped, a file without one is a problem. */
const MUST_MATCH: readonly StatementField[] = ["details", "currency"];

/** Which header each field maps to, checking the required ones exist. */
export function resolveColumns(
  header: string[],
  profile: ImportProfile
): { index: Partial<Record<StatementField, number>>; problems: ColumnProblem[] } {
  const trimmed = columnNames(header).map(headingKey);
  const index: Partial<Record<StatementField, number>> = {};
  const problems: ColumnProblem[] = [];
  const required = requiredFields(profile);
  for (const field of STATEMENT_FIELDS) {
    const name = profile.columns[field];
    if (!name) continue;
    const at = trimmed.indexOf(name.trim().toLowerCase());
    if (at >= 0) index[field] = at;
    else if (required.includes(field) || MUST_MATCH.includes(field)) {
      problems.push({ field, message: `No "${name}" column for ${FIELD_LABEL[field].toLowerCase()}` });
    }
  }
  for (const field of required) {
    if (!profile.columns[field]) problems.push({ field, message: `Choose a column for ${FIELD_LABEL[field].toLowerCase()}` });
  }
  if (profile.columns.amount) {
    // Two ways of saying the amount could disagree; which one wins is not ours to pick.
    if (profile.columns.debit || profile.columns.credit) {
      problems.push({
        field: "amount",
        message: "Choose either one amount column or separate money out and money in columns, not both",
      });
    }
    if (!profile.amountSign) {
      problems.push({
        field: "amount",
        message: "Say what a positive amount means in this file: money spent or money received",
      });
    }
  }
  return { index, problems };
}

/**
 * Turns data rows into statement lines, each with its own errors. A row for
 * a different account is an error, not a skip: importing the wrong file
 * should be loud.
 */
export function buildLines(
  rows: string[][],
  index: Partial<Record<StatementField, number>>,
  profile: ImportProfile,
  account: { sortCode: string | null; accountNumber: string | null; currency?: string },
  /** The row the first of these is on. */
  firstRow = 2
): ParsedLine[] {
  if (rows.length > MAX_STATEMENT_LINES) {
    throw new StatementFileError(`The file has more than ${MAX_STATEMENT_LINES.toLocaleString("en-GB")} lines`);
  }
  const cell = (row: string[], field: StatementField) => (index[field] === undefined ? "" : row[index[field]!] ?? "");

  return rows.map((row, i) => {
    const errors: string[] = [];
    const rawDate = cell(row, "date");
    const date = parseStatementDate(rawDate, profile.dateFormat);
    if (!date) errors.push(`"${clean(rawDate)}" is not a ${profile.dateFormat} date`);

    const read = (field: StatementField) => readAmount(cell(row, field), profile.numberFormat, account.currency);
    let amount: Pence | null = null;
    if (index.amount !== undefined) {
      // One column: a DR or CR beside the amount, another column, or the
      // profile says which way round it is.
      const { value, mark } = read("amount");
      if (value === undefined) errors.push(`"${clean(cell(row, "amount"))}" is not an amount`);
      else if (value === null || value === 0) errors.push("Has no amount");
      else if (profile.amountSign === "BY_COLUMN") {
        const word = clean(cell(row, "direction")).toUpperCase();
        const out = OUT_WORDS.has(word);
        if (!out && !IN_WORDS.has(word)) errors.push(`"${clean(cell(row, "direction"))}" does not say money in or out`);
        else if ((value < 0 && !out) || (mark && (mark === "DR") !== out)) errors.push(`The amount's sign disagrees with "${word}"`);
        else amount = out ? -Math.abs(value) : value;
      } else if (mark) amount = mark === "DR" ? -value : value;
      else amount = profile.amountSign === "OUT_POSITIVE" ? -value : value;
    } else {
      const debit = read("debit");
      const credit = read("credit");
      if (debit.value === undefined) errors.push(`"${clean(cell(row, "debit"))}" is not an amount`);
      if (credit.value === undefined) errors.push(`"${clean(cell(row, "credit"))}" is not an amount`);
      if (debit.value !== undefined && credit.value !== undefined) {
        const out = debit.value ? (profile.outNegative ? -debit.value : debit.value) : 0;
        const into = credit.value ?? 0;
        if (out !== 0 && into !== 0) errors.push("Has both money in and money out");
        else if (out === 0 && into === 0) errors.push("Has no amount");
        else if (debit.mark === "CR" || credit.mark === "DR") errors.push("CR or DR is in the wrong column");
        else if (out < 0)
          errors.push(profile.outNegative ? "Money out has no minus sign" : "Money out has a minus sign");
        else if (into < 0) errors.push("Money in should not be negative");
        else amount = into > 0 ? into : -out;
      }
    }

    let balance: Pence | null = null;
    if (index.balance !== undefined) {
      const { value, mark } = read("balance");
      if (value === undefined) errors.push(`"${clean(cell(row, "balance"))}" is not a balance`);
      // What we owe is held negative, so each balance still follows from the last.
      // (Nothing owed is plain zero, not minus zero.)
      else if (value) balance = (mark ? mark === "DR" : profile.balanceOwed) ? -value : value;
      else balance = value;
    }

    if (index.currency !== undefined) {
      const currency = clean(cell(row, "currency")).toUpperCase();
      const own = account.currency ?? BASE_CURRENCY;
      if (currency && currency !== own) errors.push(`Is in ${currency}, and this account is in ${own}`);
    }

    if (index.sortCode !== undefined && account.sortCode !== null) {
      const sortCode = normaliseSortCode(cell(row, "sortCode"));
      if (sortCode && sortCode !== account.sortCode) errors.push(`Sort code ${sortCode} is not this account's`);
    }
    if (index.accountNumber !== undefined && account.accountNumber !== null) {
      const number = normaliseAccountNumber(cell(row, "accountNumber"));
      if (number && number !== account.accountNumber) errors.push("The account number is not this account's");
    }

    const description = [cell(row, "description").trim(), cell(row, "details").trim()].filter(Boolean).join(" ");
    if (!description) errors.push("Has no description");
    const type = clean(cell(row, "type")) || null;

    return { row: i + firstRow, date, type, description, amount, balance, errors };
  });
}

/**
 * Oldest first. Lloyds lists newest first, other banks oldest first; the
 * file's own order is kept within a day (reversed with it), which is the only
 * evidence of the order the bank applied same-day lines in. When the first and
 * last dates tie, the running balance decides.
 */
export function chronological<T extends { date: string | null; amount: Pence | null; balance: Pence | null }>(
  lines: T[]
): T[] {
  const dated = lines.filter((l) => l.date);
  if (dated.length < 2) return [...lines];
  const first = dated[0].date!;
  const last = dated[dated.length - 1].date!;
  let newestFirst = first > last;
  if (first === last) {
    // In file order, does each balance follow from the previous one?
    const followsForward = lines.every(
      (l, i) =>
        i === 0 || l.balance === null || lines[i - 1].balance === null || l.amount === null ||
        lines[i - 1].balance! + l.amount === l.balance
    );
    newestFirst = !followsForward;
  }
  return newestFirst ? [...lines].reverse() : [...lines];
}

export interface BalanceBreak {
  row: number;
  expected: Pence;
  stated: Pence;
}

/**
 * Checks each line against the bank's running balance: the previous balance
 * plus this line's amount must equal the balance printed on it. A break means
 * a missing, extra or altered line between the two.
 */
export function checkBalances(
  lines: { row: number; amount: Pence | null; balance: Pence | null }[]
): { breaks: BalanceBreak[]; opening: Pence | null; closing: Pence | null } {
  const breaks: BalanceBreak[] = [];
  let previous: Pence | null = null;
  let opening: Pence | null = null;
  let closing: Pence | null = null;
  for (const line of lines) {
    if (line.amount === null || line.balance === null) {
      previous = null;
      continue;
    }
    if (opening === null && closing === null) opening = line.balance - line.amount;
    if (previous !== null && previous + line.amount !== line.balance) {
      breaks.push({ row: line.row, expected: previous + line.amount, stated: line.balance });
    }
    previous = line.balance;
    closing = line.balance;
  }
  return { breaks, opening, closing };
}

/**
 * The identity of a line for duplicate detection, before hashing. With a
 * running balance the line is unique on its own; without one, identical lines
 * on the same day are told apart by their occurrence within the file.
 */
export function fingerprintKeys(
  bankAccountId: string,
  lines: { date: string | null; amount: Pence | null; description: string; balance: Pence | null }[]
): string[] {
  const seen = new Map<string, number>();
  return lines.map((line) => {
    const base = [bankAccountId, line.date, line.amount, normaliseDescription(line.description)].join("|");
    if (line.balance !== null) return `${base}|bal:${line.balance}`;
    const occurrence = (seen.get(base) ?? 0) + 1;
    seen.set(base, occurrence);
    return `${base}|occ:${occurrence}`;
  });
}
