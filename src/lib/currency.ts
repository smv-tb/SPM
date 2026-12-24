/**
 * Foreign currency for the books.
 *
 * The ledger is kept in sterling. A journal line may also say which currency
 * the money moved in, how much of it, and the rate used; this module holds the
 * arithmetic for that. Like `money.ts` it is integer-only and dependency-free,
 * so the forms work out exactly what the server will check.
 *
 * A rate is always **foreign units per £1** (₦2,000 per £1). The other way
 * round a naira is a tiny fraction of a pound and loses its precision.
 */

import { MoneyError, type MoneyInput, type Pence } from "./money";

export const BASE_CURRENCY = "GBP";

/**
 * Currencies that can be recorded beside sterling. All have two decimal
 * places, which the amount columns and `toPence` rely on: one without (JPY,
 * KWD) needs more than a new entry here.
 */
export const FOREIGN_CURRENCIES = ["NGN", "USD", "EUR"] as const;
export type ForeignCurrency = (typeof FOREIGN_CURRENCIES)[number];

export const CURRENCY_LABEL: Record<ForeignCurrency, string> = {
  NGN: "Nigerian naira",
  USD: "US dollar",
  EUR: "Euro",
};

const SYMBOL: Record<string, string> = { GBP: "£", NGN: "₦", USD: "US$", EUR: "€" };

/** How a bank's own file may mark an amount. Sterling keeps to what it always accepted. */
const MARKS: Record<string, readonly string[]> = {
  GBP: ["£"],
  NGN: ["₦", "NGN"],
  USD: ["US$", "USD", "$"],
  EUR: ["€", "EUR"],
};

/**
 * Takes this currency's own mark off the front of an amount, before or after a
 * minus sign. Any other currency's mark is left there, so the amount is then
 * refused rather than read as the wrong money.
 */
export function stripCurrency(value: string, currency: string): string {
  const text = value.trim();
  const minus = text.startsWith("-") ? "-" : "";
  const rest = minus ? text.slice(1) : text;
  const mark = (MARKS[currency] ?? []).find((m) => rest.toUpperCase().startsWith(m));
  return mark ? minus + rest.slice(mark.length).trimStart() : text;
}

export function isForeignCurrency(value: unknown): value is ForeignCurrency {
  return (FOREIGN_CURRENCIES as readonly unknown[]).includes(value);
}

/** A rate in millionths of a foreign unit per £1: 2,000 is 2_000_000_000. */
export type RateMicros = number;

const MICROS = 1_000_000;
/** The column is Decimal(18,6); this also keeps micros a safe integer. */
const MAX_RATE = 1_000_000_000;
const RATE_RE = /^(\d+)(?:\.(\d*))?$/;

/** Reads a rate exactly, refusing what it would have to round, guess or divide by zero. */
export function toRate(value: MoneyInput): RateMicros {
  const text =
    typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : value.toFixed();
  const match = RATE_RE.exec(text);
  if (!match) throw new MoneyError("Not a valid exchange rate: give foreign units per £1, such as 2000 or 1.27");
  const fraction = (match[2] ?? "").replace(/0+$/, "");
  if (fraction.length > 6) throw new MoneyError("An exchange rate has at most six decimal places");
  const whole = Number(match[1]);
  if (whole >= MAX_RATE) throw new MoneyError("That exchange rate is too large");
  const micros = whole * MICROS + Number(fraction.padEnd(6, "0"));
  if (micros === 0) throw new MoneyError("An exchange rate must be more than zero");
  return micros;
}

/** "2000", "1.2734": the form the Decimal column takes, without trailing zeros. */
export function fromRate(rate: RateMicros): string {
  const whole = Math.floor(rate / MICROS);
  const fraction = String(rate % MICROS).padStart(6, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : String(whole);
}

/**
 * A foreign amount (integer minor units) in sterling pence, rounded half away
 * from zero. BigInt, because kobo × millionths passes 2^53 at modest amounts.
 */
export function toSterling(amount: number, rate: RateMicros): Pence {
  if (!Number.isSafeInteger(amount)) throw new MoneyError("Amount is outside the supported range");
  if (!Number.isSafeInteger(rate) || rate <= 0) throw new MoneyError("An exchange rate must be more than zero");
  const size = BigInt(Math.abs(amount)) * BigInt(MICROS);
  const divisor = BigInt(rate);
  const pence = Number((size * BigInt(2) + divisor) / (divisor * BigInt(2)));
  if (!Number.isSafeInteger(pence)) throw new MoneyError("Amount is outside the supported range");
  return amount < 0 && pence !== 0 ? -pence : pence;
}

const NUMBER = new Intl.NumberFormat("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** "₦1,000,000.00", "-US$25.00". For sterling alone, `formatPence` stays the usual choice. */
export function formatMoney(minor: number, currency: string): string {
  return `${minor < 0 ? "-" : ""}${SYMBOL[currency] ?? `${currency} `}${NUMBER.format(Math.abs(minor) / 100)}`;
}

/** "1,000,000.00": for a column whose heading already names the currency, and for PDFs, whose fonts have no ₦. */
export function formatPlain(minor: number): string {
  return `${minor < 0 ? "-" : ""}${NUMBER.format(Math.abs(minor) / 100)}`;
}

/**
 * The rate two real amounts imply: what a bank actually gave for a transfer.
 * Rounded to the six places a rate holds, so the amounts stay the record.
 */
export function rateBetween(foreign: number, sterling: Pence): RateMicros {
  if (!Number.isSafeInteger(foreign) || !Number.isSafeInteger(sterling) || foreign <= 0 || sterling <= 0) {
    throw new MoneyError("Both amounts must be more than zero");
  }
  const divisor = BigInt(sterling);
  const micros = Number((BigInt(foreign) * BigInt(MICROS) * BigInt(2) + divisor) / (divisor * BigInt(2)));
  if (micros <= 0 || micros >= MAX_RATE * MICROS) throw new MoneyError("Those two amounts do not make a usable exchange rate");
  return micros;
}

/** "₦2,000 per £1" */
export function formatRate(rate: RateMicros, currency: string): string {
  const [whole, fraction] = fromRate(rate).split(".");
  const grouped = Number(whole).toLocaleString("en-GB");
  return `${SYMBOL[currency] ?? `${currency} `}${grouped}${fraction ? `.${fraction}` : ""} per £1`;
}
