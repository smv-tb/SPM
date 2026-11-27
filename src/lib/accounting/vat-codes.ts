/**
 * UK VAT codes (roadmap 7.1). A line's `vatCode` may only hold one of these,
 * checked here for the message and by CHECK constraints in the
 * `_add_vat_codes` migration so nothing can bypass it; a unit test fails if
 * the two lists drift.
 *
 * This is the catalogue only. No VAT is worked out or posted yet — that, and
 * the nine-box return that reads `netBoxes` / `vatBoxes`, is roadmap 7.2.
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
