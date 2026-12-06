/**
 * Pure helpers behind the compact filter pills (`components/ui/filter-bar`).
 * Dependency-free so they can be unit-tested without a DOM.
 */

export interface FilterOption {
  value: string;
  label: string;
  /** How many rows have this value; shown beside the option. */
  count?: number;
  /** A colour dot, e.g. a tag's colour. */
  color?: string;
}

/** Adds the value if absent, removes it if present. Never mutates. */
export function toggleFilterValue(selected: readonly string[], value: string): string[] {
  return selected.includes(value) ? selected.filter(v => v !== value) : [...selected, value];
}

/**
 * What an active pill says: the option's label for one value, "A, B" for two
 * short ones, otherwise the count ("3 selected"). Unknown values (an option
 * that has since gone) fall back to the raw value.
 */
export function filterSummary(options: readonly FilterOption[], selected: readonly string[]): string {
  if (selected.length === 0) return "";
  const labels = selected.map(v => options.find(o => o.value === v)?.label ?? v);
  if (labels.length === 1) return labels[0];
  if (labels.length === 2 && labels.join(", ").length <= 18) return labels.join(", ");
  return `${labels.length} selected`;
}

export function matchesOption(option: FilterOption, query: string): boolean {
  const q = query.trim().toLowerCase();
  return !q || option.label.toLowerCase().includes(q) || option.value.toLowerCase().includes(q);
}

/** True when the row's value passes a multi-select filter (empty = everything). */
export function inFilter(selected: readonly string[], value: string | null | undefined): boolean {
  return selected.length === 0 || (value != null && selected.includes(value));
}

/**
 * Counts rows per value, for the numbers beside each option.
 * `valuesOf` may return several values for one row (e.g. its tags).
 */
export function countBy<T>(rows: readonly T[], valuesOf: (row: T) => string | string[] | null | undefined): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const v = valuesOf(row);
    if (v == null) continue;
    for (const one of Array.isArray(v) ? new Set(v) : [v]) counts.set(one, (counts.get(one) ?? 0) + 1);
  }
  return counts;
}

/** "IN_PROGRESS" → "In progress". */
export function humaniseEnum(value: string): string {
  const words = value.toLowerCase().replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Task and milestone priorities: "MED" reads as "Medium". */
export function priorityLabel(value: string): string {
  return value === "MED" ? "Medium" : humaniseEnum(value);
}

/** Builds options from enum values, with counts when given. */
export function enumOptions(values: readonly string[], counts?: Map<string, number>, label: (v: string) => string = humaniseEnum): FilterOption[] {
  return values.filter(Boolean).map(v => ({ value: v, label: label(v), count: counts ? counts.get(v) ?? 0 : undefined }));
}
