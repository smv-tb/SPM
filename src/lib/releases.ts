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
    version: "0.6.0",
    date: "2026-12-26",
    highlights: [
      "Accruals and prepayments: Accounting → Journals has a new option, \"Accrual or prepayment: reverse it on the first day of the next year\". Posting a journal with it dated the last day of a financial year also posts its reversal on the first day of the next, in one step, so a cost or income lands in the right year without touching the bank. The Year end page links straight to the form at that date. A correction is another accrual or prepayment journal for the difference. Bank and card accounts, debtors, creditors, corporation tax, VAT (2200), suspense, equity and connected-company accounts are refused, and no line may carry a VAT code, because the reversal would claim VAT before a bill or invoice exists. The database refuses a posted accrual or prepayment whose reversal on the next day is missing.",
      "Security alerts: the server can now tell administrators about security events as they happen, including a new administrator, a second factor switched off, company or bank details changed, a locked period re-opened, a Hermes token issued or revoked, an account locked after repeated failed sign-ins, an administrator signing in from a new address, and Hermes changing a user. Point SECURITY_ALERT_WEBHOOK_URL at a webhook (each alert is signed with X-Smartvie-Signature when a secret is set) and/or set TOWNCRYER_API_KEY and TOWNCRYER_ORG_ID to send them through Towncryer. Alerts are queued in the database and sent after the change has committed, a failed delivery is retried for about a day, and finished entries are cleared after 30 days. Towncryer gets only a fixed sentence per event, the event code, severity, time and the app's hostname, never the summary, person or address, and at most 20 messages a minute. With neither channel set, alerts go to the server log only.",
      "Backups: the backup installer now schedules a nightly backup by default (keeping 7 daily and 4 weekly copies). Passing --schedule monthly keeps the monthly arrangement, and switching between the two changes retention only where it was the other schedule's default and takes one backup straight away so the morning freshness check does not raise a false alarm.",
    ],
  },
  {
    version: "0.5.0",
    date: "2026-12-26",
    highlights: [
      "Equity model: the Shares page has a new Equity model tab for planning who should hold what, kept apart from the statutory share register. A model holds any number of scenarios (for example today, before an investment round and after it), each with the number of shares it divides up and a row for every holder or purpose. Each row says whether the shares are issued, promised, offered, reserved, a placeholder or planned, and the page works out each percentage and warns when a scenario holds more than its base. Nothing in the equity model creates or changes a statutory share: the register, its history and the ledger are untouched, and only a board resolution, an allotment and a register entry can make a share exist.",
      "Hermes can now read the share register: the register with a statement of capital at any date, share classes, holders and share events. These are read-only, and holders' addresses are left out.",
    ],
  },
  {
    version: "0.4.1",
    date: "2026-12-24",
    highlights: [
      "Bank reconciliation: when a bank line cannot be recorded, such as a loan to a connected company dated before the books' lock date, the message now says why instead of only \"Journal cannot be posted\".",
    ],
  },
  {
    version: "0.4.0",
    date: "2026-12-24",
    highlights: [
      "Other currencies: a bank account can now be kept in naira, dollars or euros, with its statement, matching and reconciliation report in that currency while the books stay in pounds. Journals can record the foreign amount and rate of each line, and moving money between a sterling and a foreign account is matched on both statements. Posting a foreign line always asks for the rate; the last one used is offered, never applied without asking.",
      "Period-end rates: \"Restate foreign balances\", linked from the Bank accounts page, brings money held or owed in other currencies to a closing rate, posting only the difference to Exchange gains and losses and reversing it the next day. The year-end checklist fails until every foreign balance is at the year-end rate.",
      "Connected companies: list the companies this one owns, is owned by or shares an owner with. Bank lines with them are recorded as loans, repayments, shares or dividends, each company has a statement to agree balances (page, CSV and PDF), loan terms and the signed agreement can be kept on file, and a loan can be held in another currency. The year end adds checks for them and a schedule for the accountant.",
      "Paid personally: Accounting → Journals can post a company cost the director paid themselves against the director's loan account, with its receipt.",
      "Statements in any layout: the import screen lets you choose the heading row, separator, date style, signs and description columns for each bank or card account, and remembers them. Title blocks and totals around the lines are left out, and lines already held are refused unless you confirm them.",
      "Share subdivisions: the share register can record a split of every share in a class, and the register and statement of capital use the nominal value in force on each date.",
      "Account ledgers show the currency, amount and rate of money that moved in another currency, and a foreign bank account shows its own running balance.",
      "Hermes can now read the trial balance, profit and loss, balance sheet, account ledgers, aged debtors and creditors, the VAT preview, contacts, invoices, bills, cash flow, budget against actual, foreign balances, exchange rates, connected companies and (with its own permission) the audit log.",
      "Security: tighter checks on requests and user changes, invoice PDFs no longer fail on names in other scripts or the naira sign, and a dependency update for a security advisory.",
    ],
  },
  {
    version: "0.3.4",
    date: "2026-12-22",
    highlights: [
      "New menu: the sidebar now shows one area at a time (Projects, Accounting or Company), and related pages sit together as tabs, such as Invoices, Credit notes and Payments received under Sales. Press Ctrl+K (⌘K on a Mac) or use \"Jump to\" to go straight to any page by name.",
      "Share register: Company → Share register keeps the company's share classes, shareholders, allotments, transfers and cancellations, and shows who holds what, with the statement of capital, as at any date. Shares allotted for cash can be posted to the books as they are recorded. Project managers and administrators only.",
      "Year end: Accounting → Reports → Year end runs 13 checks on a financial year and shows what to put right, such as unreconciled bank accounts, drafts and unfiled VAT returns. An administrator can acknowledge a warning with a note. Closing a year in the app comes in a later release.",
      "The ledger for a single account can now be downloaded as a CSV or a PDF, for the dates you choose.",
      "Easier to use on phones: buttons and page titles no longer run off the edge or disappear, the New Task form can be used, and the settings menu is no longer hidden behind the menu button.",
      "Behind the scenes: fewer third-party packages and simpler accounting code, with no change to how it works.",
    ],
  },
  {
    version: "0.3.3",
    date: "2026-12-15",
    highlights: [
      "Hermes tokens: administrators can now issue separate tokens for the Hermes assistant under Settings → API tokens. Each one has a name, an expiry date and only the permissions it needs (read, edit project data, edit or delete funding, draft or post journals, manage users), can be limited to the addresses it connects from, and can be revoked at once. Changes the assistant makes now show which token made them. The old shared token still works for now, but can no longer delete funding, post to the books or manage users: create a scoped token and then remove it.",
      "Hermes can no longer create, change or delete users unless the server is explicitly set to allow it, so a leaked token cannot make an administrator.",
      "Projects are kept apart more strictly: a task, resource, milestone or funding record can no longer be linked to another project's phases, milestones, resources or tags, and custom field values of a project you cannot open are no longer returned.",
      "Task owners' email addresses are no longer shown to people who may not see them when a task is created or edited.",
      "VAT registration warning: until the company is VAT registered, the Books overview and the dashboard now warn when the last 12 months of sales (grant income left out) reach 80% of the £90,000 threshold, so there is time to register.",
      "Dependency updates for two security advisories (they affect Windows only).",
    ],
  },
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
