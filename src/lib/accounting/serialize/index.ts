/**
 * Wire format for the books API.
 *
 * Amounts go out as integer pence, not pounds: the browser cannot represent
 * 0.1 + 0.2 exactly either, and every books screen formats through
 * `formatPence`. Ledger dates go out as "YYYY-MM-DD" — they are calendar days,
 * and an ISO timestamp would invite a timezone to shift them.
 */
export * from "./journal";
export * from "./sales";
export * from "./bank";
export * from "./purchases";
