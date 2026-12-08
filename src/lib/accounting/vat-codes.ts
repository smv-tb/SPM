/**
 * UK VAT codes (roadmap 7.1). A line's `vatCode` may only hold one of these,
 * checked here for the message and by CHECK constraints in the
 * `_add_vat_codes` migration so nothing can bypass it; a unit test fails if
 * the two lists drift.
 *
 * `lineVatPence` works out the VAT a line charges (roadmap 7.2); the
 * `_add_vat_amounts` migration repeats it as a CHECK. The nine-box return
 * (`vat-return.ts`) reads `netBoxes` / `vatBoxes` from the journal lines.
 *
 * Box placement follows HMRC VAT Notice 700/12. EC (Northern Ireland goods)
 * codes for boxes 2, 8 and 9 are left out until there is a reason for them.
 *
 * Dependency-free so client components can use it.
 */

export type VatSide = "sales" | "purchases";

/** Where a line's figures land on the VAT return, for one side of the books. */
export interface VatTreatment {
  /** Boxes the net (VAT-exclusive) amount counts toward: 6 sales, 7 purchases. */
  netBoxes: readonly (6 | 7)[];
  /** Boxes the VAT amount counts toward: 1 output, 4 input. Empty when none. */
  vatBoxes: readonly (1 | 4)[];
}

export interface VatCode {
  code: string;
  label: string;
  /** Rate in basis points (2000 = 20%). 0 for zero-rated, exempt and outside scope. */
  rateBp: number;
  /**
   * The VAT is not on the document's total: the buyer accounts for it
   * (reverse charge, postponed import VAT) in boxes 1 and 4 at once.
   */
  reverseCharge: boolean;
  /** Present for each side of the books the code may be used on. */
  sales?: VatTreatment;
  purchases?: VatTreatment;
}

const OUTPUT: VatTreatment = { netBoxes: [6], vatBoxes: [1] };
const INPUT: VatTreatment = { netBoxes: [7], vatBoxes: [4] };
const SALES_NET: VatTreatment = { netBoxes: [6], vatBoxes: [] };
const PURCHASES_NET: VatTreatment = { netBoxes: [7], vatBoxes: [] };
const NOWHERE: VatTreatment = { netBoxes: [], vatBoxes: [] };

export const VAT_CODES: readonly VatCode[] = [
  { code: "S20", label: "Standard rate 20%", rateBp: 2000, reverseCharge: false, sales: OUTPUT, purchases: INPUT },
  { code: "R5", label: "Reduced rate 5%", rateBp: 500, reverseCharge: false, sales: OUTPUT, purchases: INPUT },
  { code: "Z0", label: "Zero rated", rateBp: 0, reverseCharge: false, sales: SALES_NET, purchases: PURCHASES_NET },
  { code: "EX", label: "Exempt", rateBp: 0, reverseCharge: false, sales: SALES_NET, purchases: PURCHASES_NET },
  { code: "OS", label: "Outside the scope of VAT", rateBp: 0, reverseCharge: false, sales: NOWHERE, purchases: NOWHERE },
  {
    // Construction (CIS) and specified goods: the customer accounts for the VAT.
    code: "DRC20S",
    label: "Domestic reverse charge 20% (customer pays the VAT)",
    rateBp: 2000,
    reverseCharge: true,
    sales: SALES_NET,
  },
  {
    code: "DRC20",
    label: "Domestic reverse charge 20%",
    rateBp: 2000,
    reverseCharge: true,
    purchases: { netBoxes: [7], vatBoxes: [1, 4] },
  },
  {
    // Services bought from outside the UK: the net also counts as a supply (box 6).
    code: "RC20",
    label: "Reverse charge 20% (services from abroad)",
    rateBp: 2000,
    reverseCharge: true,
    purchases: { netBoxes: [6, 7], vatBoxes: [1, 4] },
  },
  {
    code: "PVA20",
    label: "Postponed import VAT 20%",
    rateBp: 2000,
    reverseCharge: true,
    purchases: { netBoxes: [7], vatBoxes: [1, 4] },
  },
  {
    code: "PVA5",
    label: "Postponed import VAT 5%",
    rateBp: 500,
    reverseCharge: true,
    purchases: { netBoxes: [7], vatBoxes: [1, 4] },
  },
];

const BY_CODE = new Map(VAT_CODES.map((c) => [c.code, c]));

export function vatCode(code: string): VatCode | undefined {
  return BY_CODE.get(code);
}

/** Codes usable on one side of the books, in catalogue order. */
export function vatCodesFor(side: VatSide): VatCode[] {
  return VAT_CODES.filter((c) => c[side] !== undefined);
}

/** Blank means no code; anything else is kept exactly as written for checking. */
export function normaliseVatCode(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length === 0 ? null : trimmed;
}

/**
 * The VAT rate the document itself charges, in basis points: 0 with no code,
 * an unknown code, a zero/exempt/outside-scope code, and under the reverse
 * charge (there the buyer accounts for the VAT; the document shows none).
 */
export function chargedRateBp(code: string | null | undefined): number {
  const known = code == null ? undefined : BY_CODE.get(code);
  if (!known || known.reverseCharge) return 0;
  return known.rateBp;
}

/**
 * The VAT a line charges: its net amount × the rate, rounded half away from
 * zero to the penny — HMRC's line-level rule (VAT Notice 700, section 17),
 * and what Postgres `round(numeric, 2)` gives, which the migration's CHECK
 * uses. Worked in BigInt so a large line cannot lose precision.
 */
export function lineVatPence(amount: number, code: string | null | undefined): number {
  return vatAtRate(amount, chargedRateBp(code));
}

/**
 * The VAT a line's code implies whoever accounts for it: under the reverse
 * charge this is the VAT the buyer declares (and the seller's invoice must
 * state), though no one pays it to the seller.
 */
export function notionalVatPence(amount: number, code: string | null | undefined): number {
  const known = code == null ? undefined : BY_CODE.get(code);
  return vatAtRate(amount, known?.rateBp ?? 0);
}

function vatAtRate(amount: number, rateBp: number): number {
  if (!Number.isSafeInteger(amount)) throw new RangeError("A line amount must be whole pence");
  if (rateBp === 0 || amount === 0) return 0;
  const scaled = BigInt(Math.abs(amount)) * BigInt(rateBp);
  const pence = scaled / 10000n + (scaled % 10000n >= 5000n ? 1n : 0n);
  const result = Number(pence);
  return amount < 0 ? -result : result;
}

/**
 * A supplier may round its VAT differently (per invoice rather than per
 * line), and the bill must match what they charged. Their figure is accepted
 * within a penny of ours on a line that charges VAT; a line that charges none
 * must say none. The migration's CHECK on `bill_lines` is the same rule.
 */
export const SUPPLIER_VAT_TOLERANCE = 1;

export function supplierVatProblem(
  amount: number,
  code: string | null | undefined,
  vatAmount: number
): string | null {
  if (!Number.isSafeInteger(vatAmount) || vatAmount < 0) return "VAT cannot be negative";
  if (chargedRateBp(code) === 0) {
    return vatAmount === 0 ? null : "This line's VAT code charges no VAT";
  }
  const expected = lineVatPence(amount, code);
  return Math.abs(vatAmount - expected) <= SUPPLIER_VAT_TOLERANCE
    ? null
    : `VAT at this rate is ${(expected / 100).toFixed(2)}; a supplier's rounding can differ by a penny at most`;
}

export interface VatRateTotal {
  code: string;
  label: string;
  rateBp: number;
  reverseCharge: boolean;
  net: number;
  vat: number;
}

/**
 * Net and VAT per code, in catalogue order, for a document's totals block and
 * its PDF. Lines with no code are left out.
 */
export function vatTotalsByCode(lines: { amount: number; vatAmount: number; vatCode?: string | null }[]): VatRateTotal[] {
  const byCode = new Map<string, { net: number; vat: number }>();
  for (const line of lines) {
    if (line.vatCode == null || !BY_CODE.has(line.vatCode)) continue;
    const sum = byCode.get(line.vatCode) ?? { net: 0, vat: 0 };
    sum.net += line.amount;
    sum.vat += line.vatAmount;
    byCode.set(line.vatCode, sum);
  }
  return VAT_CODES.filter((c) => byCode.has(c.code)).map((c) => ({
    code: c.code,
    label: c.label,
    rateBp: c.rateBp,
    reverseCharge: c.reverseCharge,
    ...byCode.get(c.code)!,
  }));
}

/**
 * Whether a document's VAT codes fit the company's registration: a company
 * that is not registered must not charge VAT, so its lines carry no code; a
 * registered one needs a code on every line before approval, or the return
 * cannot place it. Returns the line numbers (1-based) that break the rule.
 */
export function vatRegistrationProblems(
  lines: { vatCode?: string | null }[],
  mode: "draft" | "approve",
  vatRegistered: boolean
): { code: string; message: string; line: number }[] {
  const problems: { code: string; message: string; line: number }[] = [];
  lines.forEach((line, i) => {
    const has = line.vatCode != null && line.vatCode !== "";
    if (!vatRegistered && has) {
      problems.push({
        code: "VAT_NOT_REGISTERED",
        message: "The company is not VAT registered: remove the VAT code",
        line: i + 1,
      });
    } else if (vatRegistered && mode === "approve" && !has) {
      problems.push({ code: "LINE_VAT_CODE", message: "Choose a VAT code for every line", line: i + 1 });
    }
  });
  return problems;
}

/** Why `code` cannot go on a line on `side`, or null when it can (or is empty). */
export function vatCodeProblem(code: string | null | undefined, side: VatSide): string | null {
  if (code == null) return null;
  const known = BY_CODE.get(code);
  if (!known) return `"${code}" is not a VAT code`;
  if (!known[side]) {
    return `${known.label} is for ${side === "sales" ? "purchases" : "sales"} only`;
  }
  return null;
}
