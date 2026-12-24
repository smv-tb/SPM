import { BASE_CURRENCY, formatMoney, formatRate, toSterling, type RateMicros } from "@/lib/currency";
import { formatPence, sumPence, type Pence } from "@/lib/money";

/**
 * The year-end checklist (Phase 9.1): pure rules over facts loaded by
 * `year-end-query.ts`, so every rule is unit-tested without a database.
 *
 * A FAIL blocks closing the year. A WARN blocks it until someone has looked
 * and acknowledged it with a note (audited). A PASS needs nothing.
 *
 * Dates are YYYY-MM-DD keys throughout; they compare as strings.
 */

export type CheckStatus = "PASS" | "WARN" | "FAIL";

export const CHECK_KEYS = [
  "year_ended",
  "trial_balance",
  "bank_reconciled",
  "foreign_balances_revalued",
  "no_drafts",
  "suspense_zero",
  "opening_adjustments_zero",
  "debtors_agree",
  "creditors_agree",
  "depreciation_posted",
  "grant_release_posted",
  "corporation_tax_accrued",
  "vat_returns_filed",
  "old_debtors_reviewed",
  "connected_balances_agreed",
  "connected_loan_agreements",
  "connected_values_reviewed",
  "connected_details_given",
] as const;
export type CheckKey = (typeof CHECK_KEYS)[number];

export interface CheckItem {
  label: string;
  amount?: Pence;
  link?: string | null;
}

export interface YearEndCheck {
  key: CheckKey;
  label: string;
  status: CheckStatus;
  detail: string;
  /** Where to go to put it right. */
  link: string | null;
  items?: CheckItem[];
  /** Files that help with it. */
  downloads?: { label: string; href: string }[];
}

/** A connected company as at the year end, and how much was recorded with it in the year. */
export interface ConnectedFact {
  id: string;
  name: string;
  invested: Pence;
  owedToUs: Pence;
  owedByUs: Pence;
  /** The same two in the loan's own currency; null when that is sterling. */
  foreign?: { currency: string; owedToUs: number; owedByUs: number } | null;
  agreementOnFile: boolean;
  /** Posted journals naming it, and invoices, credit notes and bills with its contact. */
  entries: number;
  documents: number;
}

export interface BankAccountFact {
  id: string;
  name: string;
  /** What `difference` is in; omitted means sterling. */
  currency?: string;
  /** From the reconciliation report as at year end. */
  status: "AGREES" | "ITEMS_TO_POST" | "DIFFERENCE" | "NO_BALANCE";
  difference: Pence | null;
  /** Statement lines up to the year end that are not in the books. */
  notInBooks: number;
  lastLineDate: string | null;
}

/** A balance held in another currency at the year end, and the closing rate last recorded for that day. */
export interface ForeignFact {
  name: string;
  currency: string;
  foreign: number;
  sterling: Pence;
  rate: RateMicros | null;
}

export interface YearEndFacts {
  year: { start: string; end: string };
  today: string;
  trialBalance: { balanced: boolean; totalDebit: Pence; totalCredit: Pence };
  /** Live (not archived) bank accounts and cards. */
  bankAccounts: BankAccountFact[];
  /** Every balance in another currency, live or archived, that is not zero in both. */
  foreignBalances: ForeignFact[];
  /** Drafts dated in the year. */
  drafts: { journals: number; invoices: number; creditNotes: number; bills: number };
  /** Net debit − credit at year end. */
  suspense: Pence;
  openingAdjustments: Pence;
  /** Aged report total against the control account, both on its natural side. */
  debtors: { aged: Pence; ledger: Pence };
  creditors: { aged: Pence; ledger: Pence };
  /** Fixed assets held at some point in the year, and whether its depreciation run is posted. */
  fixedAssetsInYear: number;
  depreciationPosted: boolean;
  /** Grant schedules running in the year with no release posted for it. */
  grantsInYear: number;
  grantsUnreleased: { fundingRecordId: string; name: string }[];
  /** A posted credit to 2220 Corporation tax dated in the year. */
  corporationTaxPosted: boolean;
  vat: { registered: boolean; filedTo: string | null };
  /** Customers with debt over 90 days late at year end. */
  debtorsOver90: { contactName: string; amount: Pence }[];
  /** Those connected during the year, or with anything in the books for it. */
  connected: ConnectedFact[];
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The day three calendar months after `key`, clamped to the month's end. */
export function addMonthsKey(key: string, months: number): string {
  const [y, m, d] = key.split("-").map(Number);
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, last));
  return target.toISOString().slice(0, 10);
}

export function yearEndChecks(f: YearEndFacts): YearEndCheck[] {
  const { year } = f;
  const checks: YearEndCheck[] = [];
  const add = (c: YearEndCheck) => checks.push(c);

  add({
    key: "year_ended",
    label: "The year has ended",
    status: f.today > year.end ? "PASS" : "FAIL",
    detail: f.today > year.end ? `Ended ${year.end}.` : `The year runs to ${year.end}; it can be closed from the day after.`,
    link: null,
  });

  add({
    key: "trial_balance",
    label: "Trial balance balances at year end",
    status: f.trialBalance.balanced ? "PASS" : "FAIL",
    detail: f.trialBalance.balanced
      ? `Debits and credits are both ${formatPence(f.trialBalance.totalDebit)}.`
      : `Out by ${formatPence(f.trialBalance.totalDebit - f.trialBalance.totalCredit)}: investigate before closing.`,
    link: `/books/trial-balance?asAt=${year.end}`,
  });

  const unreconciled = f.bankAccounts.filter((b) => b.status !== "AGREES");
  const why = (b: BankAccountFact): string => {
    switch (b.status) {
      case "NO_BALANCE":
        return b.lastLineDate ? "no statement balance at year end" : "no statement imported up to year end";
      case "ITEMS_TO_POST":
        return `${plural(b.notInBooks, "statement line")} not in the books`;
      default:
        return `differs from the statement by ${formatMoney(b.difference ?? 0, b.currency ?? BASE_CURRENCY)}`;
    }
  };
  add({
    key: "bank_reconciled",
    label: "Every bank account reconciled to its statement at year end",
    status: unreconciled.length ? "FAIL" : "PASS",
    detail: unreconciled.length
      ? `${plural(unreconciled.length, "account")} not reconciled at ${year.end}.`
      : f.bankAccounts.length
        ? `${plural(f.bankAccounts.length, "account")} agree with the statement.`
        : "No bank accounts.",
    link: "/books/bank",
    items: unreconciled.map((b) => ({ label: `${b.name}: ${why(b)}`, link: `/books/bank/${b.id}/report?asAt=${year.end}` })),
  });

  const revalued = (b: ForeignFact) => b.rate !== null && toSterling(b.foreign, b.rate) === b.sterling;
  const stale = f.foreignBalances.filter((b) => !revalued(b));
  const held = (b: ForeignFact) => `${b.name}: ${formatMoney(b.foreign, b.currency)}`;
  add({
    key: "foreign_balances_revalued",
    label: "Foreign balances restated at the year-end exchange rate",
    status: stale.length ? "FAIL" : "PASS",
    detail: stale.length
      ? `${plural(stale.length, "balance")} not at the closing rate for ${year.end}.`
      : f.foreignBalances.length
        ? `${f.foreignBalances.map((b) => `${held(b)} at ${formatRate(b.rate!, b.currency)}`).join("; ")}.`
        : "No balances in another currency.",
    link: f.foreignBalances.length ? `/books/bank/revaluation?date=${year.end}` : null,
    items: stale.map((b) => ({
      label: `${held(b)} ${b.rate === null ? "has no closing rate" : "has changed since it was restated"}, in the books at`,
      amount: b.sterling,
    })),
  });

  const d = f.drafts;
  const draftItems: CheckItem[] = (
    [
      [d.journals, "draft journal", "/books/journals?status=DRAFT"],
      [d.invoices, "draft invoice", "/books/invoices?status=DRAFT"],
      [d.creditNotes, "draft credit note", "/books/credit-notes?status=DRAFT"],
      [d.bills, "draft bill", "/books/bills?status=DRAFT"],
    ] as const
  )
    .filter(([n]) => n > 0)
    .map(([n, what, link]) => ({ label: plural(n, what), link }));
  add({
    key: "no_drafts",
    label: "No drafts dated in the year",
    status: draftItems.length ? "FAIL" : "PASS",
    detail: draftItems.length
      ? "Post, approve or delete them: a draft left in a closed year could never be posted."
      : "No draft journals, invoices, credit notes or bills.",
    link: null,
    items: draftItems,
  });

  add({
    key: "suspense_zero",
    label: "2999 Suspense is zero",
    status: f.suspense === 0 ? "PASS" : "FAIL",
    detail: f.suspense === 0 ? "Nothing left in suspense." : `${formatPence(Math.abs(f.suspense))} still in suspense: post it to the right account.`,
    link: null,
  });

  add({
    key: "opening_adjustments_zero",
    label: "3900 Opening balance adjustments is cleared",
    status: f.openingAdjustments === 0 ? "PASS" : "WARN",
    detail:
      f.openingAdjustments === 0
        ? "Cleared."
        : `${formatPence(Math.abs(f.openingAdjustments))} left. Clear it to 3100 once the accountant's final trial balance is in.`,
    link: null,
  });

  const agree = (key: "debtors_agree" | "creditors_agree", what: string, code: string, aged: Pence, ledger: Pence, link: string) => {
    const difference = sumPence([ledger, -aged]);
    add({
      key,
      label: `${code} ${what} equals the aged ${key === "debtors_agree" ? "debtors" : "creditors"} report`,
      status: difference === 0 ? "PASS" : "FAIL",
      detail:
        difference === 0
          ? `Both ${formatPence(ledger)}.`
          : `The ledger says ${formatPence(ledger)}, the report ${formatPence(aged)}: a manual journal has probably touched ${code}.`,
      link,
    });
  };
  agree("debtors_agree", "Trade debtors", "1100", f.debtors.aged, f.debtors.ledger, `/books/aged-debtors?asAt=${year.end}`);
  agree("creditors_agree", "Trade creditors", "2100", f.creditors.aged, f.creditors.ledger, `/books/aged-creditors?asAt=${year.end}`);

  add({
    key: "depreciation_posted",
    label: "Depreciation run posted",
    status: f.fixedAssetsInYear === 0 || f.depreciationPosted ? "PASS" : "WARN",
    detail:
      f.fixedAssetsInYear === 0
        ? "No fixed assets in the register for the year."
        : f.depreciationPosted
          ? "Posted."
          : `${plural(f.fixedAssetsInYear, "fixed asset")} in the year and no depreciation posted for it.`,
    link: null,
  });

  add({
    key: "grant_release_posted",
    label: "Deferred grant income released",
    status: f.grantsUnreleased.length ? "WARN" : "PASS",
    detail:
      f.grantsInYear === 0
        ? "No grant release schedules run in the year."
        : f.grantsUnreleased.length
          ? `${plural(f.grantsUnreleased.length, "grant")} with nothing released for the year.`
          : "Released for every grant.",
    link: null,
    items: f.grantsUnreleased.map((g) => ({ label: g.name })),
  });

  add({
    key: "corporation_tax_accrued",
    label: "Corporation tax accrued (2220)",
    status: f.corporationTaxPosted ? "PASS" : "WARN",
    detail: f.corporationTaxPosted
      ? "A charge is posted to 2220 in the year."
      : "Nothing posted to 2220 in the year. Post the accountant's figure, or acknowledge if there is no tax to pay.",
    link: "/books/journals",
  });

  if (f.vat.registered) {
    const filedTo = f.vat.filedTo;
    // The return whose period runs over the year end is filed after it; a
    // whole quarter or more unfiled inside the year is not.
    const covered = filedTo !== null && (filedTo >= year.end || addMonthsKey(filedTo, 3) > year.end);
    add({
      key: "vat_returns_filed",
      label: "VAT returns filed for the year",
      status: covered ? "PASS" : "FAIL",
      detail: filedTo
        ? covered
          ? `Filed to ${filedTo}.`
          : `Filed only to ${filedTo}: returns for the rest of the year are missing.`
        : "No VAT return has been filed.",
      link: "/books/vat-return",
    });
  } else {
    add({
      key: "vat_returns_filed",
      label: "VAT returns filed for the year",
      status: "PASS",
      detail: "Not VAT registered.",
      link: null,
    });
  }

  const old = f.debtorsOver90;
  add({
    key: "old_debtors_reviewed",
    label: "Debts over 90 days reviewed",
    status: old.length ? "WARN" : "PASS",
    detail: old.length
      ? `${plural(old.length, "customer")} owe ${formatPence(sumPence(old.map((o) => o.amount)))} more than 90 days late. Decide whether each is still collectable.`
      : "No debts over 90 days late.",
    link: `/books/aged-debtors?asAt=${year.end}`,
    items: old.map((o) => ({ label: o.contactName, amount: o.amount })),
  });

  connectedChecks(f).forEach(add);

  return checks;
}

/**
 * Money with connected companies is where a small company's accounts most often
 * go wrong, and nothing in the books can prove any of it, so these ask rather
 * than fail. Each names its companies and amounts in the detail, because an
 * acknowledgement lapses when the detail changes.
 */
function connectedChecks({ connected, year }: YearEndFacts): YearEndCheck[] {
  const none = "No connected companies in the year.";
  const page = "/company/connected";
  const statement = (c: ConnectedFact) => `${page}/${c.id}?from=${year.start}&to=${year.end}`;

  // In both currencies: the other company's books are in the one the loan was agreed in.
  const money = (c: ConnectedFact, key: "owedToUs" | "owedByUs") =>
    formatPence(c[key]) + (c.foreign ? ` (${formatMoney(c.foreign[key], c.foreign.currency)})` : "");

  const owing = connected.filter((c) => c.owedToUs !== 0 || c.owedByUs !== 0);
  const owed = (c: ConnectedFact) =>
    [
      c.owedToUs !== 0 && `${c.name} owes us ${money(c, "owedToUs")}`,
      c.owedByUs !== 0 && `we owe ${c.name} ${money(c, "owedByUs")}`,
    ].filter(Boolean);
  const unsigned = owing.filter((c) => !c.agreementOnFile);
  const held = connected.filter((c) => c.invested !== 0 || c.owedToUs !== 0);
  const worth = (c: ConnectedFact) =>
    `${c.name} (${[
      c.invested !== 0 && `shares ${formatPence(c.invested)}`,
      c.owedToUs !== 0 && `loan ${money(c, "owedToUs")}`,
    ]
      .filter(Boolean)
      .join(", ")})`;

  return [
    {
      key: "connected_balances_agreed",
      label: "Balances agreed with connected companies",
      status: owing.length ? "WARN" : "PASS",
      detail: owing.length
        ? `At ${year.end}: ${owing.flatMap(owed).join("; ")}. Send each its statement and check that its books say the same.`
        : connected.length
          ? "Nothing owed either way at the year end."
          : none,
      link: page,
      items: owing.map((c) => ({ label: `Statement with ${c.name}`, link: statement(c) })),
    },
    {
      key: "connected_loan_agreements",
      label: "Loan agreements with connected companies on file",
      status: unsigned.length ? "WARN" : "PASS",
      detail: unsigned.length
        ? `No signed agreement on file for ${unsigned.map((c) => c.name).join(", ")}. Attach it on the company's page.`
        : owing.length
          ? "On file for every company with a loan."
          : connected.length
            ? "No loans at the year end."
            : none,
      link: page,
      items: unsigned.map((c) => ({ label: c.name, link: statement(c) })),
    },
    {
      key: "connected_values_reviewed",
      label: "Investments in and loans to connected companies still worth their book value",
      status: held.length ? "WARN" : "PASS",
      detail: held.length
        ? `${held.map(worth).join("; ")}. Decide with the accountant whether each could be recovered in full; if not, the value has to be written down.`
        : connected.length
          ? "No shares in or loans to connected companies at the year end."
          : none,
      link: page,
    },
    {
      key: "connected_details_given",
      label: "Connected company details given to the accountant",
      status: connected.length ? "WARN" : "PASS",
      detail: connected.length
        ? `${connected
            .map((c) => `${c.name} (${plural(c.entries, "journal")}, ${plural(c.documents, "invoice or bill", "invoices and bills")})`)
            .join("; ")}. Send the schedule: some of it may have to be disclosed in the accounts.`
        : none,
      link: page,
      downloads: connected.length
        ? (["pdf", "csv"] as const).map((type) => ({
            label: `Schedule (${type.toUpperCase()})`,
            href: `/api/books/year-end/${year.end}/connected-companies/${type}`,
          }))
        : undefined,
    },
  ];
}

export interface Acknowledgement {
  checkKey: string;
  note: string;
  detail: string;
  byName: string | null;
  at: string;
}

export type ChecklistEntry = YearEndCheck & {
  acknowledgement: Acknowledgement | null;
  /** True for a WARN acknowledged since it last changed what it said. */
  acknowledged: boolean;
};

export interface Checklist {
  entries: ChecklistEntry[];
  failures: number;
  /** WARNs not (or no longer) acknowledged. */
  openWarnings: number;
  canClose: boolean;
}

/**
 * Joins the checks to their acknowledgements. An acknowledgement holds only
 * while the check still says what it said then: if the warning has grown (a
 * new old debt, a bigger 3900 balance) it needs looking at again.
 */
export function buildChecklist(checks: YearEndCheck[], acknowledgements: Acknowledgement[]): Checklist {
  const byKey = new Map(acknowledgements.map((a) => [a.checkKey, a]));
  const entries = checks.map<ChecklistEntry>((c) => {
    const acknowledgement = byKey.get(c.key) ?? null;
    return {
      ...c,
      acknowledgement,
      acknowledged: c.status === "WARN" && acknowledgement !== null && acknowledgement.detail === c.detail,
    };
  });
  const failures = entries.filter((e) => e.status === "FAIL").length;
  const openWarnings = entries.filter((e) => e.status === "WARN" && !e.acknowledged).length;
  return { entries, failures, openWarnings, canClose: failures === 0 && openWarnings === 0 };
}

/**
 * The years the year-end screen lists, newest first: from the first year the
 * books cover to the one containing today. Years ending on or before the
 * switchover (the opening balances' date) were closed outside the app.
 */
export function yearsToList(
  firstEntryYear: { start: string; end: string } | null,
  currentYear: { start: string; end: string },
  yearAfter: (y: { start: string; end: string }) => { start: string; end: string },
  openingBalanceDate: string | null
): { start: string; end: string }[] {
  const years: { start: string; end: string }[] = [];
  let y = firstEntryYear ?? currentYear;
  while (y.start <= currentYear.start && years.length < 100) {
    if (!openingBalanceDate || y.end > openingBalanceDate) years.push(y);
    y = yearAfter(y);
  }
  return years.reverse();
}
