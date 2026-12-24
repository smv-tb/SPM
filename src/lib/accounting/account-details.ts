import { BASE_CURRENCY } from "@/lib/currency";

/**
 * What identifies a bank account, by currency. Pure, so the form's schema and
 * the service give the same answer.
 *
 * A UK account is a sort code and eight digits. A naira account is a NUBAN,
 * ten digits, at a named bank. Dollar and euro accounts differ too much from
 * country to country for one rule, so theirs is only a shape: an IBAN or a
 * plain account number.
 */
export const cleanAccountNumber = (value: string): string => value.replace(/\s/g, "").toUpperCase();

/** Why this is not an account number in that currency, or null. */
export function accountNumberProblem(currency: string, value: string | null | undefined): string | null {
  const number = cleanAccountNumber(value ?? "");
  if (currency === BASE_CURRENCY) return /^\d{8}$/.test(number) ? null : "An account number is eight digits";
  if (currency === "NGN") return /^\d{10}$/.test(number) ? null : "A Nigerian account number (NUBAN) is ten digits";
  return /^[A-Z0-9]{5,34}$/.test(number) ? null : "Give the IBAN or account number, letters and digits only";
}
