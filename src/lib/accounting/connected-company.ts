import type { Pence } from "@/lib/money";

/**
 * Money with a company connected to this one, as pure rules: what it can be,
 * which way each kind moves, and spotting such a company's name on a bank
 * statement. No database, so the import and reconcile screens share it.
 */

export const RELATIONSHIPS = ["SUBSIDIARY", "PARENT", "COMMON_OWNER"] as const;
export type Relationship = (typeof RELATIONSHIPS)[number];

export const RELATIONSHIP_LABEL: Record<Relationship, string> = {
  SUBSIDIARY: "We own it",
  PARENT: "It owns us",
  COMMON_OWNER: "Same owner as us",
};

/** "We own it · 51.5%" */
export const describeConnection = (c: { relationship: Relationship; percentHeld: string | null }) =>
  `${RELATIONSHIP_LABEL[c.relationship]}${c.percentHeld ? ` · ${c.percentHeld}%` : ""}`;

export const MONEY_KINDS = [
  "LOAN_GIVEN",
  "LOAN_REPAID_TO_US",
  "LOAN_RECEIVED",
  "LOAN_REPAID_BY_US",
  "SHARES_BOUGHT",
  "DIVIDEND",
] as const;
export type MoneyKind = (typeof MONEY_KINDS)[number];

export type ConnectedRole = "INVESTMENT" | "OWED_BY" | "OWED_TO";

interface KindRule {
  label: string;
  /** What recording it does, in a sentence. */
  effect: string;
  direction: "IN" | "OUT";
  /** The account it goes to; a dividend goes to other income. */
  role: ConnectedRole | null;
  /** Reduces what is owed, so it cannot be more than that. */
  repays?: boolean;
  /** Only for a company we own. */
  ownedOnly?: boolean;
}

export const KIND_RULES: Record<MoneyKind, KindRule> = {
  LOAN_GIVEN: { label: "A loan to them", effect: "They owe it back to us.", direction: "OUT", role: "OWED_BY" },
  LOAN_REPAID_BY_US: {
    label: "Paying back what we owe them",
    effect: "We owe them less.",
    direction: "OUT",
    role: "OWED_TO",
    repays: true,
  },
  SHARES_BOUGHT: {
    label: "Buying shares in them",
    effect: "It adds to our investment in them, and is not owed back.",
    direction: "OUT",
    role: "INVESTMENT",
    ownedOnly: true,
  },
  LOAN_REPAID_TO_US: {
    label: "Paying back what they owe us",
    effect: "They owe us less.",
    direction: "IN",
    role: "OWED_BY",
    repays: true,
  },
  LOAN_RECEIVED: { label: "A loan from them", effect: "We owe it back to them.", direction: "IN", role: "OWED_TO" },
  DIVIDEND: {
    label: "A dividend from them",
    effect: "It is income from our shares in them.",
    direction: "IN",
    role: null,
    ownedOnly: true,
  },
};

/** Whether a kind changes a loan, and so is in the currency loans with the company are agreed in. */
export const isLoanKind = (kind: MoneyKind): boolean => KIND_RULES[kind].role === "OWED_BY" || KIND_RULES[kind].role === "OWED_TO";

/**
 * The pounds a repayment takes off a loan held in another currency: its share
 * of what the books hold the loan at, whatever it is worth today. The last one
 * takes what is left, so a loan repaid in full leaves nothing behind.
 */
export function releasedSterling(owed: { foreign: number; sterling: Pence }, repaid: number): Pence {
  if (repaid === owed.foreign) return owed.sterling;
  const whole = BigInt(owed.foreign);
  return Number((BigInt(owed.sterling) * BigInt(repaid) * BigInt(2) + whole) / (whole * BigInt(2)));
}

export const DOCUMENT_KINDS = ["LOAN_AGREEMENT", "OTHER"] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

export const DOCUMENT_KIND_LABEL: Record<DocumentKind, string> = {
  LOAN_AGREEMENT: "Loan agreement",
  OTHER: "Other paperwork",
};

export const MAX_DOCUMENTS_PER_COMPANY = 20;
export const MAX_LOAN_TERMS = 1000;

/** The kinds a line of this sign can be, for a company of this relationship. */
export function kindsFor(amount: number, relationship: Relationship): MoneyKind[] {
  const direction = amount < 0 ? "OUT" : "IN";
  return MONEY_KINDS.filter(
    (k) => KIND_RULES[k].direction === direction && (!KIND_RULES[k].ownedOnly || relationship === "SUBSIDIARY")
  );
}

const ENDINGS = new Set(["LTD", "LIMITED", "PLC", "LLP", "LLC", "INC", "CORP", "GMBH", "BV", "SA", "SARL", "PTY", "THE"]);

/** Capital letters, digits and single spaces, without "Ltd" and its like. */
function nameKey(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/&/g, " AND ")
    .replace(/['’]/g, "")
    .replace(/[^A-Z0-9]+/g, " ")
    .split(" ")
    .filter((w) => w && !ENDINGS.has(w))
    .join(" ");
}

const SHORTEST_NAME = 4;
/** Banks cut long names off; this much of one is enough to ask about. */
const SHORTEST_CUT = 10;

/**
 * The connected company a statement description seems to name, if any. Whole
 * words only, or a long name cut off where the description ends. It only ever
 * prompts someone to look: it decides nothing.
 */
export function companyNamedIn<T extends { names: string[] }>(description: string, companies: readonly T[]): T | null {
  const text = ` ${nameKey(description)} `;
  for (const company of companies) {
    for (const name of company.names) {
      const key = nameKey(name);
      if (key.length < SHORTEST_NAME) continue;
      if (text.includes(` ${key} `)) return company;
      for (let n = key.length - 1; n >= SHORTEST_CUT; n--) {
        if (text.endsWith(` ${key.slice(0, n).trimEnd()} `)) return company;
      }
    }
  }
  return null;
}
