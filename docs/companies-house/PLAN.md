# Companies House filing (SH01 and CS01): scoping plan

Status: **scoping, nothing built; filing in-house decided (D1).** This file is the
working design; decisions go in the Decisions section at the bottom once made.

## What this is (and isn't)

Two statutory forms, filed electronically from the app:

- **SH01 — return of allotment of shares.** Due within one month of an allotment
  (several allotments may share one form; the clock runs from the first). Carries a
  statement of capital as it stands after the last allotment. No fee.
- **CS01 — confirmation statement.** At least once every 12 months, due within 14 days
  of the review period ending. Confirms or updates SIC codes, statement of capital,
  shareholders (for a company whose shares are not traded), registered email address,
  the lawful purpose statement, and since ECCTA, director and PSC identity verification.

Both go to **Companies House**, not HMRC. Making Tax Digital is HMRC's programme
(VAT, income tax), and roadmap item 7.3 (MTD VAT submission) was dropped on
2026-09-15 in favour of the accountant's bridging software. This plan does not
reverse that decision. For these two Companies House forms it does replace the
broader stance that "the accountant files": they are filed in-house (D1).

SH01 and CS01 share almost everything: the share register, the statement of capital,
the gateway transport and the submission tracking. So they are designed as one
feature with two form builders, and SH01 comes first because it is the smaller form
and CS01's statement of capital depends on it.

## The filing route: XML Gateway (software filing)

Companies House's input gateway takes XML documents in a GovTalk envelope. From the
live schema list (xmlgw.companieshouse.gov.uk/SchemaStatus, read 2026-12-07):

| Purpose | Schema | Live since |
| --- | --- | --- |
| Envelope / wrapper | `FormSubmission-v2-11.xsd` | 2020-09-23 |
| SH01 | `ReturnofAllotmentShares-v3-0.xsd` | 2016-06-30 |
| CS01 (standard) | `ConfirmationStatement-v1-3.xsd` | 2024-03-05 |
| CS01 with identity verification | `ConfirmationAndVerificationStatement-v1-0.xsd` | 2025-11-18 |
| Status polling | `GetSubmissionStatus-v2-9.xsd`, `GetStatusAck-v1-1.xsd` | 2018 |
| Related (later) | `PSCVerificationStatement-v1-0.xsd`, `OfficerAppointment-v2-9.xsd` | 2025-11-18 |

What's known about the mechanics, from a third-party implementation, **to be confirmed
against the Technical Interface Specification (TIS)**. The official interface spec
page returned 403 to automated fetches, so we need a copy (C0):

- Endpoint `https://xmlgw.companieshouse.gov.uk/v1-0/xmlgw/Gateway`; `GatewayTest=1`
  routes to the test service.
- Presenter ID and presenter authentication code are sent as lower-case MD5 hashes.
- Each document also carries the **company authentication code**.
- `SubmissionNumber` is unique per presenter, exactly 6 characters.
- The result is asynchronous: submit → poll `GetSubmissionStatus` → acknowledge with
  `GetStatusAck`. A filing can sit at "pending" for some time, and a rejection comes back
  as numeric codes (e.g. 11686 for shareholder information on a non-traded company).

Companies House reported no schema change for CS01 for identity verification beyond
the new combined schema. The **standard** CS01 must not be used while director
verification details are outstanding. During the bedding-in period, a transitional/verification
CS01 with valid details is accepted even where the standard route was open. The
12-month transition for existing directors and PSCs ended **18 November 2026**, so
our next CS01 must carry verification details (personal codes) for every director and
PSC.

**Presenter / ACSP:** mandatory ACSP registration and presenter identity verification
for third-party filers is now "no earlier than November 2027" (Companies House
transition plan, revised 2026-08-05), with six months' notice promised. A company filing
**its own** forms is not a third-party filer, but whether a company can hold a software-filing
presenter account for itself, and on what terms, is the first thing to confirm with
Companies House (C0).

## Data the app needs and doesn't have

Today there is `CompanySettings.companyNumber`, `legalName`, `registeredAddress`,
and ledger account 3000 Share capital. Nothing models shares, members, officers or
PSCs. Proposed models (one migration, `_add_share_register`):

- **`ShareClass`**: name (e.g. "Ordinary"), currency, nominal value per share, and the
  prescribed particulars of rights (text, required by both forms), plus `archivedAt`.
  Nominal values can be fractions of a penny (£0.0001 is common), so store them as
  a `Decimal(18,6)` string and do exact arithmetic. The `toPence` pence integers in
  `money.ts` are not fine enough. Aggregate nominal and amounts paid are rounded to pence only when they
  are printed on the statement of capital.
- **`Member`** (shareholder): an individual or a corporate body, with name and
  service address. Kept separate from `Contact` because shareholders are not customers
  or suppliers, and they have their own retention and privacy rules. Could link to a
  `User` for directors.
- **`ShareAllotment`**: date, class, member, number of shares, amount paid and unpaid per
  share, consideration (CASH | NON_CASH, with a description for non-cash), the authority
  (resolution or articles reference), an optional `journalId`, and `sh01FilingId`.
  Immutable once filed, so corrections are a new event, like posted journals.
- **`ShareTransfer`**: date, class, from member, to member, number. CS01 needs the
  transfers in the review period for a non-traded company.
- **`Officer`** and **`Psc`**: name, role/nature of control, appointed/ceased dates, and
  the **Companies House personal code** with a verified flag. The personal code is
  identity data, so treat it like other sealed fields (`encryptField`, never logged).
- **`CompaniesHouseFiling`**: form type (SH01 | CS01), schema version, period /
  review date, status (DRAFT → READY → SUBMITTED → PENDING → ACCEPTED | REJECTED),
  `submissionNumber` (allocated from a counter on `CompanySettings` under the row lock,
  like journal numbers, and never reused), the exact XML sent (as evidence), the
  gateway responses, rejection codes, and who prepared, submitted and accepted it.
- **Credentials**: presenter ID, presenter authentication code and company authentication
  code, sealed with `encryptField` and bound to `company_settings:default:ch_*`. Only
  masked values are shown or audited, and changing them is a step-up action.

The **register of members** (Companies Act s113) and the statement of capital at any
date are *derived* from allotments and transfers. That gives the app a statutory
register as a by-product, and it means SH01 and CS01 print the same numbers by construction.
This is the same idea as the financial statements, which all print from one `ReportRow[]`.

## Code layout (following the books conventions)

- `src/lib/companies-house/share-register.ts`: pure rules: holdings at a date,
  statement of capital per class, validation (no negative holdings, transfers within
  holdings, unpaid ≤ nominal + premium). Unit tested.
- `src/lib/companies-house/share-register-service.ts`: the only code that writes the
  register models. It takes the caller's transaction and audits every change. An allotment
  for cash can post through `posting.ts`: Dr bank (or a called-up-not-paid debtor) /
  Cr 3000 Share capital, plus Cr a new **3010 Share premium** system account for any
  amount above nominal. This needs a chart change, and `DEFAULT_CHART` must stay in step
  with the seed migration.
- `src/lib/companies-house/xml/`: pure builders: `envelope.ts` (GovTalk +
  FormSubmission, MD5 credential hashing), `sh01.ts`, `cs01.ts` (standard and
  verification variants). Input is a plain snapshot object, output is a string. No Prisma.
- `src/lib/companies-house/gateway.ts`: transport only: submit, poll, ack, parse
  errors. `fetch` with a timeout. The endpoint and the test flag come from env, so a
  test filing can never go to the live service by accident.
- `src/lib/companies-house/filings.ts`: the only code that writes
  `CompaniesHouseFiling`: prepare (snapshot + build + validate), submit, record status.
- Routes under `/api/companies-house/…` and a **Company → Statutory** area in the
  app: share classes, members, allotments, transfers, officers/PSCs, filings.
- Hermes: read tools (register, statement of capital, filing status), and later
  draft tools. No submit tool, matching the decision that Hermes doesn't reverse journals.

## Permissions and safety

- New capabilities: `company:register` (edit the register, PM+) and
  `company:file` (prepare and submit, ADMIN). **Submitting a filing is a step-up action.** It
  is rare, it is public, and it can't be withdrawn, which is exactly the bar the security
  roadmap sets. It goes on the list in `step-up-routes.test.ts`.
- Every route has guards (`api-route-guards.test.ts`), and every mutation is audited in the
  same transaction. The filed XML is kept as evidence and never edited.
- Personal codes, authentication codes and home addresses never go in a URL, a log,
  an audit snapshot or a security alert.
- Shareholders and officers count toward privacy (subject-access export, retention).
  Filed public-register data cannot be anonymised away, so that needs a rule in `PRIVACY.md`.
- Validate generated XML against the vendored XSDs in tests. That needs a validator: `xmllint`
  in CI, or a JS dependency (D4). Nothing is submitted that fails local validation.

## Ordering rule between the two forms

The CS01 statement of capital must agree with the register on the review date. The
app refuses to mark a CS01 READY while any allotment in or before the period has no
**accepted** SH01. This is the usual cause of CS01 rejections and queries.

Reminders on the dashboard: an SH01 is due one month after an unfiled allotment, and a CS01
is due 14 days after the review date (from `CompanySettings`, a new `confirmationDate` field).

## Phases

- **C0 — Access and spec (no code).** Confirm with Companies House that the company
  can hold a software-filing presenter account for its own filings. Apply for it (the
  "Presenter Account Application (Non-Fee Bearing Documents)" form linked from the schema
  page) and get test credentials. Get the current TIS and the XSDs. Confirm every director
  and PSC has a personal code.
- **C1 — Share register.** Models, service, ledger posting with 3010, screens, register of
  members and statement of capital at a date (CSV/PDF through the existing report renderer),
  plus opening data for the existing shareholding. Useful on its own, even before any filing.
- **C2 — Gateway and tracking.** Envelope, transport, `CompaniesHouseFiling`, submission
  numbers, polling and ack, all against the **test** gateway only. Done when a
  test submission round-trips to a status.
- **C3 — SH01.** Builder, prepare, review, submit (step-up), and an allotment marked filed on
  acceptance.
- **C4 — CS01.** Officers and PSCs with personal codes, a verification-statement CS01, the
  SH01-first rule and reminders. The standard schema is used only when nothing is outstanding.
- **C5 — Hermes read tools, dashboard reminders, and docs in AGENTS.md.**

## Decisions

- **D1 — File in-house (2026-12-07).** SH01 and CS01 are filed by the company from the
  app, not by the accountant. This applies to Companies House forms only; HMRC
  submissions (VAT, CT600) stay with the accountant per the roadmap.

## Open questions
- **D2** — Presenter eligibility for a company filing its own forms through software (C0).
- **D3** — Post allotments to the ledger from the register, or leave the ledger to
  ordinary journals and only reconcile 3000 against the register? (Recommended: post,
  so 3000 can never disagree with the register.)
- **D4** — XSD validation: `xmllint` in CI or a vendored JS validator.
- **D5** — Where credentials live: sealed in the database (editable in Books settings,
  step-up) or env vars only. (Recommended: database, sealed, like bank numbers.)

## Sources

- Companies House XML Gateway schema status: https://xmlgw.companieshouse.gov.uk/SchemaStatus
- GOV.UK, Life of a company part 2 (event-driven filings, SH01 and statement of capital):
  https://www.gov.uk/government/publications/life-of-a-company-event-driven-filings/life-of-a-company-part-2-event-driven-filings
- CS01 form v7.0: https://assets.publishing.service.gov.uk/media/696f5ef05b6060ca6736a07e/CS01_v7.0-FINAL.pdf
- SH01 form: https://assets.publishing.service.gov.uk/media/62c2e041e90e07748cc352c6/SH01_V7.0.pdf
- CH XML Gateway developer forum: https://xmlforum.companieshouse.gov.uk
- Presenter verification / ACSP delayed to no earlier than Nov 2027 (secondary):
  https://www.kudocs.co.uk/presenter-verification-and-acsp-registration-companies-house-confirms-no-sooner-than-november-2027/
- Third-party CS01 gateway implementation (unverified, used only for mechanics to check
  against the TIS): https://github.com/kenny000666-apps/ch-filing-portal
