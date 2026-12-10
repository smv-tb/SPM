import { compareVersions } from "@/lib/version";

export interface Release {
  version: string;
  /** Calendar day, YYYY-MM-DD. */
  date: string;
  /** Plain-language bullets for the people who use the tool, not for developers. */
  highlights: string[];
}

/**
 * Release notes, newest first. `yarn release <version>` refuses to run until the
 * top entry is the version being released, so notes are written before the tag.
 */
export const RELEASES: Release[] = [
  {
    version: "0.3.2",
    date: "2026-12-10",
    highlights: [
      "Receipts: spending that has no bill of its own — card and bank payments posted straight to a cost, and manual journals — can now carry its receipt (PDF, PNG or JPEG). Attach it on the journal, or when you use \"Post and match\" on the Reconcile screen.",
      "Books → Receipts lists posted spending that still has no receipt, so you can attach one or mark it \"No receipt needed\" with a reason (bank charges, payroll, depreciation). The Books overview shows how many are missing, and the list downloads as a CSV.",
      "A receipt can be removed while the journal is a draft, or by the person who uploaded it within 24 hours; after that it is kept as evidence.",
      "Security and dependency updates behind the scenes, including tighter limits on what the Hermes assistant may change in the books.",
    ],
  },
  {
    version: "0.3.1",
    date: "2026-12-08",
    highlights: [
      "VAT return: Books → VAT return works out the nine boxes for any period from what is in the books, lets you see which documents make up each box, and downloads them as a CSV for the accountant. Once the return is sent to HMRC, mark it as filed: it is kept exactly as filed, and anything posted into that period later goes on the next return.",
    ],
  },
  {
    version: "0.3.0",
    date: "2026-12-07",
    highlights: [
      "VAT: once the company is VAT registered, every invoice, credit note and bill line takes a VAT code, VAT is added to the total, and the invoice PDF shows a VAT column and a row per rate. Bills keep the supplier's own VAT figure.",
      "Bank reconciliation report: see what is reconciled and what is still outstanding as at any date. Matches inside a locked period can no longer be undone.",
      "Importing a bank statement works again: the last step was refused with \"The column settings are not valid\" for bank accounts (credit cards were not affected).",
      "Tasks now have a kanban board view alongside the list.",
      "List screens use compact filter pills, so more of the list fits on screen.",
      "Security and dependency updates behind the scenes.",
    ],
  },
  {
    version: "0.2.0",
    date: "2026-11-16",
    highlights: [
      "Supplier bills: enter the bills you receive, attach the PDF or photo, and approve them into the books.",
      "Supplier payments: record what you pay against each bill, and see who you still owe on the new Aged creditors report.",
      "Company credit cards: add a card under Books → Bank, import its statements and reconcile them like a bank account. Only the last four digits are kept.",
      "Reconciliation learns from what you matched before, so lines that repeat each month are suggested, and matched automatically once the pattern is clear.",
      "Security improvements behind the scenes.",
    ],
  },
  {
    version: "0.1.0",
    date: "2026-10-21",
    highlights: ["First numbered release. From now on you will be told here when something new arrives."],
  },
];

/** Releases newer than `seen` up to and including `current`, newest first. */
export function releasesSince(seen: string, current: string, releases: Release[] = RELEASES): Release[] {
  return releases.filter((r) => compareVersions(r.version, seen) > 0 && compareVersions(r.version, current) <= 0);
}
