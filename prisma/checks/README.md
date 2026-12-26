# Ledger checks

Checks that need a real PostgreSQL database, because they test rules that only
exist in the database: triggers, constraints and row locking.

**Never run these against production — they write journals.** Use a throwaway
cluster.

## Throwaway cluster

macOS note: the socket path must be short, and `LC_ALL` must be set or the
postmaster refuses to start ("became multithreaded during startup").

```bash
export LC_ALL=C PGHOST=127.0.0.1 PGPORT=55432 PGUSER=postgres
initdb -D /tmp/svpg/data -U postgres --auth=trust
mkdir -p /tmp/svpg/sock
pg_ctl -D /tmp/svpg/data -l /tmp/svpg/log \
  -o "-p 55432 -c listen_addresses=127.0.0.1 -c unix_socket_directories=/tmp/svpg/sock" -w start
createdb books_test
DATABASE_URL="postgresql://postgres@127.0.0.1:55432/books_test" npx prisma migrate deploy
```

## 1. Database rules — `ledger-rules.sql`

Checks the constraints and triggers directly: one side per line, the single
settings row, posted entries and lines immutable, posting refused unless it
balances and is dated after the lock date, system accounts protected, and the
audit log append-only.

```bash
psql -d books_test -q -v ON_ERROR_STOP=1 -f prisma/checks/ledger-rules.sql
```

Expects a fresh database (it asserts the seeded chart of accounts). It posts
entries with hand-written numbers and leaves the numbering counter above them,
so the posting-service check below can run against the same database. It also
puts back what it changed to prove a rule — the renamed account, the retyped
one and the lock date — because the later checks and the browser tests read
them.

## 2. Contact and product rules — `sales-rules.sql`

Checks the constraints and the trigger added with contacts and products: a
contact needs a name, its payment terms are whole days from 0 (due on receipt)
to a year, and the same name cannot arrive twice in different capitals; a
product code is uppercase and unique, its price is not negative, and its income
account must be a live income account that cannot then be deleted.

```bash
psql -d books_test -q -v ON_ERROR_STOP=1 -f prisma/checks/sales-rules.sql
```

Re-runnable: it deletes the rows it created.

## 3. Invoice rules — `invoice-rules.sql`

Checks what the sales-invoice migration enforces: a draft has no number and
anything further along has one, a line's amount really is quantity × price
rounded half away from zero, an approved invoice cannot be edited, deleted or
re-lined (only sent, paid or voided), a used number cannot be reused, and
imported history can be loaded but not then altered.

```bash
psql -d books_test -q -v ON_ERROR_STOP=1 -f prisma/checks/invoice-rules.sql
```

Re-runnable: it clears its own fixtures first, and leaves the journal it
posted behind (under a fresh id each run), because posted journals are never
deleted.

## 3b. Credit note rules — `credit-note-rules.sql`

Checks what the credit-note migration enforces: the same document rules as
invoices (draft without a number, line arithmetic, a live income account,
fixed once approved, a void is final), that a credit note belongs to the
invoice's customer, and the allocation rules — only an approved credit note,
only a live invoice of the same customer, never past either total, never
edited, released only by voiding the credit note — and that a credited
invoice cannot be voided.

```bash
psql -d books_test -q -v ON_ERROR_STOP=1 -f prisma/checks/credit-note-rules.sql
```

Re-runnable: fixtures are cleared first, and the journals it posts get fresh
ids each run (posted journals are never deleted).

## 3c. Payment rules — `payment-rules.sql`

Checks what the customer-payment migration enforces: a payment is recorded
posted, into a live 12xx bank account, backed by its own journal, and is
never edited or deleted, only voided; allocations name an invoice or a refund,
never settle an invoice past its total (counting credit notes too) or spend
more than the payment; allocations are never deleted, only released once
their document is void, never dated before themselves; and a refund must be
fully drawn from unused credit by commit.

```bash
psql -d books_test -q -v ON_ERROR_STOP=1 -f prisma/checks/payment-rules.sql
```

Re-runnable, like the credit-note rules.

## 3d. Statement rules — `statement-rules.sql`

Bank account details are digits and book to a live 12xx account (never trade
debtors); a company credit card holds only its last four digits, books to a
live 20xx liability account and cannot turn into a bank account, nor a bank
account into a card; a statement line is never edited, may only be marked reconciled,
can be removed only while unreconciled, and the same fingerprint cannot be
held twice on one account; an import is never deleted and is marked undone
only once its lines are gone.

```bash
psql -d books_test -q -v ON_ERROR_STOP=1 -f prisma/checks/statement-rules.sql
```

## 3e. Share register rules — `share-register-rules.sql`

A share class keeps its nominal value and currency once it has events and is
archived, never deleted; every event has the shape its kind needs (allotment,
transfer, cancellation, subdivision); an allotment is never below the nominal value
of its day; a subdivision keeps the aggregate nominal, covers every share in issue
and is the only thing that moves the class's nominal value; events are
insert-only; no member's holding, and no class's unpaid amount, can go negative,
including through a backdated event (the check runs at commit over the class's
whole history, after locking the class row); only a cash allotment may carry a
journal; and 3010 Share premium is a protected system account.

```bash
psql -d books_test -q -v ON_ERROR_STOP=1 -f prisma/checks/share-register-rules.sql
```

Re-runnable: earlier fixtures (ids starting `shr-`) are cleared first with the
guards lifted inside one transaction.

## 4. Posting service — `posting-service.ts`

Drives `src/lib/accounting/posting.ts` end to end: drafts, posting, gapless
numbering (including that a refused posting consumes no number), immutability,
reversals, the lock date, and a trial balance over what it posted.

```bash
DATABASE_URL="postgresql://postgres@127.0.0.1:55432/books_test" npx tsx prisma/checks/posting-service.ts
```

Safe to re-run: it tags its journals with a timestamp and asserts relative
numbers. Posted journals and audit rows are never removed — that is the point.

## 5. HTTP routes — against a dev server on the throwaway database

`.claude/` is gitignored, so the dev-server entry cannot live in the repo. Start
one by hand, pointed at the throwaway database rather than your real one:

```bash
DATABASE_URL=postgresql://postgres@127.0.0.1:55432/books_fresh \
AUTH_SECRET=books-check-secret-not-for-production \
NEXTAUTH_URL=http://localhost:3100 AUTH_TRUST_HOST=true \
npx next dev --port 3100
```

Start it with `MFA_REQUIRED_ROLES=none` and a **fixed** `DATA_ENCRYPTION_KEYS` (generate one and reuse it every time you restart the server on the same database — bank account numbers are sealed with it, so a new key makes earlier rows unreadable) as well. The seeded admin and PM have no
authenticator, and the secure default (Admin and PM must set up two-factor)
would stop every one of their requests at the setup step. The same applies to
the Playwright suite (section 9): a server you start by hand needs it too.

Seed one user per role first — the script refuses any non-local database:

```bash
DATABASE_URL=postgresql://postgres@127.0.0.1:55432/books_fresh npx tsx prisma/checks/seed-users.ts
```

`npx next dev` rather than `yarn dev`: Corepack needs a writable cache under
`~/.cache/node/corepack`, which is not always available.

Run it with `DATABASE_URL` set to the same throwaway database as well:

```bash
DATABASE_URL=postgresql://postgres@127.0.0.1:55432/books_fresh \
BOOKS_BASE_URL=http://localhost:3100 npx tsx prisma/checks/http-routes.ts
```

Without it the "Login throttling" section is skipped — those checks lock an
account on purpose (`books-lockout@example.test`) and need to clear and age the
lock counters in `rate_limits`. They stand in for several attackers by varying
`X-Forwarded-For`, which the app only believes when no production wrapper
sits in front of it, so run them against `next dev`, never a deployed server.
The "Two-factor enrolment" checks also need the server started with
`DATA_ENCRYPTION_KEYS="k1:$(openssl rand -base64 32)"` (they reset
`books-mfa@example.test` through `DATABASE_URL`, so they can be re-run). Start
the dev server with `API_RATE_LIMIT_MAX_REQUESTS=5000` and restart it
between runs, or the 100-a-minute limit answers some requests with 429.

## 6. Funding audit trail — `funding-audit.ts`

Verifies the Phase 0 changes to Funding over HTTP and through the real Hermes
tool handlers: every write is audited against the right actor, edits record
only changed fields, deletions snapshot the tranches that cascade with them,
Contributors can create and edit but not delete, and a write that fails
part-way leaves no audit row. Needs one project in the database (the Funding
schema requires a project id).

```bash
DATABASE_URL=postgresql://postgres@127.0.0.1:55432/books_fresh \
BOOKS_BASE_URL=http://localhost:3000 npx tsx prisma/checks/funding-audit.ts
```

## 6b. Tranche receipt — `tranche-receive.ts`

A tranche is received once, through the receive action only (pentest F-11): a
repeat receipt is 409 and leaves the stored date alone, create and edit cannot
set `RECEIVED` or a receipt date, and a burst of concurrent receipts gives one
200. Covers the web routes and the Hermes tools. Same setup as section 6.

```bash
DATABASE_URL=postgresql://postgres@127.0.0.1:55432/books_fresh \
BOOKS_BASE_URL=http://localhost:3100 npx tsx prisma/checks/tranche-receive.ts
```

## 7. Concurrency — `concurrency.ts`

Fires postings and reversals in parallel: numbers must stay unique and
gapless, refused postings must not consume a number mid-race, and a journal
must be reversed at most once. Re-runnable; each run posts about 30 journals.

```bash
DATABASE_URL=postgresql://postgres@127.0.0.1:55432/books_fresh npx tsx prisma/checks/concurrency.ts
```

## 8. Invoice service — `invoice-service.ts`

Drives `src/lib/accounting/invoices.ts` end to end against real Postgres:
terms and addresses taken from the customer, the number the sequence
allocates, the balanced journal an approval posts (dated on the issue date,
traceable back through `sourceId`), the refusals afterwards, the separate
"sent on" date, and a void that reverses the journal so debtors net to zero.

```bash
DATABASE_URL="postgresql://postgres@127.0.0.1:55432/books_test" npx tsx prisma/checks/invoice-service.ts
```

Safe to re-run: each run makes its own customer and asserts relative numbers.

## 8b. Credit note service — `credit-note-service.ts`

Drives `src/lib/accounting/credit-notes.ts` against real Postgres: the CN
number, the Dr income / Cr debtors journal, approval applying the credit to
its invoice and the invoice's status following, the refusals (draft or void
invoices, another customer's, over-allocating, voiding a credited invoice),
a void releasing its allocations, and debtors netting to zero afterwards. It
also races five approvals (consecutive numbers) and five allocations against
one invoice (credited exactly its total, the losers refused cleanly).

```bash
DATABASE_URL="postgresql://postgres@127.0.0.1:55432/books_test" npx tsx prisma/checks/credit-note-service.ts
```

Safe to re-run: each run makes its own customer.

## 8c. Payment service — `payment-service.ts`

Drives `src/lib/accounting/payments.ts` against real Postgres: the receipt
journal, part payments and overpayments across invoices, credits and
payments settling one invoice together, refunds from a receipt and from a
credit note, voids releasing what they settled, and the aged debtors report
as at past dates — before and after documents dated before them are voided.
Races three receipts and two credit notes for one invoice, and checks the
report stays in step with the 1100 ledger throughout.

```bash
DATABASE_URL="postgresql://postgres@127.0.0.1:55432/books_test" npx tsx prisma/checks/payment-service.ts
```

Safe to re-run: each run makes its own customer. On a database the SQL rule
checks have run against, aged debtors and the ledger differ by the journals
those checks post directly (their documents are deleted afterwards); the
service check compares before and after, so that does not affect it.

## 8d. Statement import — `statement-service.ts`

Drives `src/lib/accounting/statements.ts` with Lloyds-shaped files: account
set-up and its refusals, preview writing nothing, import (oldest first,
signed amounts, quoted descriptions, opening and closing balance), the same
file twice, an overlapping export (only new lines written, continuity
confirmed), a gap, a file for another account, a broken running balance with
and without the audited override, an EU-format file, immutability, undo, and
three simultaneous imports of one file.

```bash
DATABASE_URL="postgresql://postgres@127.0.0.1:55432/books_test" npx tsx prisma/checks/statement-service.ts
```

Safe to re-run: each run sets up its own ledger account and bank account.

## 8d-2. Company credit cards — `card-statement-service.ts`

A card set up beside the bank accounts (its refusals: a 12xx ledger account,
a whole card number, a sort code), a card statement with one signed amount
column — the preview asking which way round the sign is before it reads a
line — imported with what is owed held as a negative balance, then
reconciled: purchases posted to their cost, a supplier's bill paid by card,
a refund, no customer receipt however the line is worded, and the repayment
posted once from the bank statement and matched on the card's. Ends with the
card's ledger balance equal to the statement's.

```bash
DATABASE_URL="postgresql://postgres@127.0.0.1:55432/books_test" npx tsx prisma/checks/card-statement-service.ts
```

Safe to re-run: each run has its own ledger accounts, card, bank account and contacts.

## 8e-1. Statement layouts — `statement-layouts.ts`

Files with title blocks, no headings, other separators and DR/CR columns; settings
remembered per account; the same lines read twice under another description. In
`yarn test:db`; re-runnable (it creates its own accounts).

## 8e-2. Foreign bank accounts — `foreign-bank-service.ts`

A naira account set up, imported, reconciled and reported on, with transfers from
a sterling one. In `yarn test:db`; re-runnable (it creates its own accounts).
`currency-service.ts` covers foreign amounts on journal lines, on a fresh database.

## 8e-3. Connected companies — `connected-companies.ts`

Loans both ways, a part repayment, shares and a dividend from the bank; each
account equal to the sum of its companies; refusals by the service and by the
database; the Hermes tool. In `yarn test:db`; re-runnable.

## 8e. Reconciliation — `reconciliation-service.ts`

A month of Lloyds statement for its own bank account, run through
`src/lib/accounting/reconciliation.ts`: the suggestions (an invoice quoted
with its exact amount, a payment already recorded, one transfer for two
invoices, a payment that only names the customer, bank charges, two
identical card payments), auto-reconcile applying exactly the obvious three
and recording the invoice payments, the rest matched by hand or posted to an
expense account, unmatching, and the refusals — unbalanced matches, an entry
matched twice, voiding what the bank has confirmed, and the database's own
checks at commit.

```bash
DATABASE_URL="postgresql://postgres@127.0.0.1:55432/books_test" npx tsx prisma/checks/reconciliation-service.ts
```

Safe to re-run: each run has its own ledger account, bank account and customer.

## 8f. Balance sheet — `balance-sheet.ts`

Run after the other checks, over whatever they left behind (invoices,
credits, payments, voids, reconciliations): the balance sheet must balance at
six dates, every account line must equal that account's ledger balance, the
trade debtors breakdown must add up to the account, a comparative must line
up row for row, and it must print as a PDF.

```bash
DATABASE_URL="postgresql://postgres@127.0.0.1:55432/books_test" npx tsx prisma/checks/balance-sheet.ts
```

## 8g. Profit and loss — `profit-and-loss.ts`

Run after the other checks: adjacent periods must add up to the whole, net
profit must equal the trial balance's income less expense accounts and the
balance sheet's profit lines, a comparative must line up row for row, and it
must print as a PDF. The project / phase filter needs tagged lines, which the
rule checks don't post, so it is exercised through the screen.

```bash
DATABASE_URL="postgresql://postgres@127.0.0.1:55432/books_test" npx tsx prisma/checks/profit-and-loss.ts
```

The HTTP check (5.) logs in at three roles and makes many requests; run it
and the browser suite a minute apart, or the app's own rate limit (100 a
minute per IP) answers some requests with 429.

## 9. Browser — `tests/e2e/books.spec.ts`

The Playwright suite reuses a server already running on port 3000, so start
one on the throwaway database first, then pass the seeded users. On a fresh
database `seed-users.ts` also creates "Example Project" with one milestone,
because the dashboard and task tests need a project. The Books spec runs on
desktop projects only, and `security.spec.ts` on chromium only; Firefox and
WebKit need `npx playwright install` first. The role
tests run only when the PM and Contributor credentials are set:

```bash
E2E_EMAIL=books-admin@example.test E2E_PASSWORD=horse-staple-lamp-cloud-seven \
E2E_PM_EMAIL=books-pm@example.test E2E_PM_PASSWORD=horse-staple-lamp-cloud-seven \
E2E_CONTRIBUTOR_EMAIL=books-contributor@example.test E2E_CONTRIBUTOR_PASSWORD=horse-staple-lamp-cloud-seven \
npx playwright test --project=chromium --reporter=list
```

The paging test skips itself below 51 journals; run the concurrency check
first to get past that.

### 9b. Security — `tests/e2e/security.spec.ts`

HTTP only, runs once on the chromium project (S6.4). Sweeps every API handler
and page without a session, checks CSRF, the headers and CSP, both lockouts,
that a Contributor is kept out of the books, and the whole two-factor path
(enrol, replay refused, recovery codes single-use, password change ends other
sessions). It locks accounts and changes a password, so throwaway database
only. The server needs `DATA_ENCRYPTION_KEYS` (enrolment) and
`MFA_REQUIRED_ROLES=none`; leave the API rate limit at its default, since each
request claims its own client IP. Re-run `seed-users.ts` before each run: it
clears `books-e2e-security@example.test`'s two-factor (under `E2E_STRICT=1` an
un-reseeded run fails rather than skipping that test).

```bash
DATABASE_URL=… npx tsx prisma/checks/seed-users.ts
E2E_STRICT=1 E2E_CONTRIBUTOR_EMAIL=books-contributor@example.test \
E2E_CONTRIBUTOR_PASSWORD=horse-staple-lamp-cloud-seven \
npx playwright test tests/e2e/security.spec.ts --project=chromium --reporter=list
```

## Tear down

```bash
pg_ctl -D /tmp/svpg/data stop && rm -rf /tmp/svpg
```

## 10. Second factor — `mfa-service.ts`

```bash
DATABASE_URL=postgresql://postgres@127.0.0.1:55432/books_fresh \
DATA_ENCRYPTION_KEYS="k1:$(openssl rand -base64 32)" npx tsx prisma/checks/mfa-service.ts
```

Enrolment, one-time use of authenticator and recovery codes (including six
requests racing one code), the secret being stored encrypted and bound to its
owner, key rotation re-saving on use, and disabling ending sessions. It creates
users with unique emails and refuses a non-local database.

## 11. Two-factor enforcement — `mfa-enforcement.ts`

Enforcement changes what every request does, so it is checked against servers
started with each policy (one dev server at a time: Next allows one per
directory). Seed the users first (`seed-users.ts`); the script resets their
two-factor state itself, so it can be re-run.

```bash
# 1. Admin and PM required (the default; MFA_REQUIRED_ROLES unset), contributor not
DATA_ENCRYPTION_KEYS="k1:$(openssl rand -base64 32)" npx next dev --port 3201   # + DATABASE_URL etc.
DATABASE_URL=… MODE=default BOOKS_BASE_URL=http://localhost:3201 npx tsx prisma/checks/mfa-enforcement.ts

# 2. Grace period over: MFA_ENFORCE_ALL_FROM=2000-01-01 → even a contributor is required
DATABASE_URL=… MODE=past   BOOKS_BASE_URL=http://localhost:3202 npx tsx prisma/checks/mfa-enforcement.ts

# 3. Grace period ahead: MFA_ENFORCE_ALL_FROM=2099-01-01 → contributor sees the countdown, is not forced
DATABASE_URL=… MODE=future BOOKS_BASE_URL=http://localhost:3203 npx tsx prisma/checks/mfa-enforcement.ts
```

It checks that a required user without two-factor gets exactly the answer a
caller with no session gets from every API route, is redirected to setup, can
enrol and then carries on in the same session, and that removing the second
factor (or a temporary password) takes effect on the very next request.

## 10. Least-privilege database role — `app-role-privileges.sh`

Proves the application's role (S3.2, `deploy/db/app-role.sql`) can do its job and
nothing more: it can read and write rows, take row locks and append to the audit
log, and cannot drop, alter, create or truncate, switch off a trigger, change the
audit log or forge migration history; and a table added by a later migration is
usable by it. Needs a throwaway database migrated **as the owner role**, with
`app-role.sql` run against it:

```bash
OWNER_URL=postgresql://svp_owner:pw@127.0.0.1:55432/books_lp \
APP_URL=postgresql://svp_app:pw@127.0.0.1:55432/books_lp \
bash prisma/checks/app-role-privileges.sh
```

To prove the *app* works under it, start the dev server with `DATABASE_URL` set to the
app role and run section 5 (with `DATABASE_URL` for the check script itself set to a
superuser, since the harness edits fixtures directly). The service checks (sections
4, 8 and the like) also run as the app role, except those that deliberately lift
triggers to prove a guard — lifting triggers is exactly what the role must refuse.

## 11. Contact privacy and retention — `contact-anonymisation.sql`, `contact-privacy-service.ts`

Proves S3.6. The SQL file checks the database rules directly: the retention date
(six years after the end of the financial year of a contact's latest document,
for April, January and mid-month year starts), what holds a contact back (an
unpaid or draft document, a recent one), that the frozen customer snapshot on an
approved invoice cannot be edited — directly, or by setting the
`smartvie.anonymising` flag by hand on a contact still inside its period — and
that `anonymise_contact()` scrubs the contact and its documents' snapshots while
leaving the number, status and dates alone. The service check drives
`src/lib/accounting/contact-privacy.ts`: the refusals as accounting errors, the
audit row (reason, no personal details), and the subject-access export.

```bash
psql -d books_test -q -v ON_ERROR_STOP=1 -f prisma/checks/contact-anonymisation.sql
DATABASE_URL="postgresql://postgres@127.0.0.1:55432/books_test" npx tsx prisma/checks/contact-privacy-service.ts
```

Both clean up after themselves (the SQL file) or use run-stamped ids (the service
check). The SQL file temporarily sets the financial year start and puts it back
to April.

## Journal receipts — `journal-receipts-service.ts`

Receipts on journals and "no receipt needed": the missing-receipts list and
overview sum, file checks, the 24-hour removal window (it ages one receipt by
lifting `journal_attachments_guard` inside a transaction), refusals on drafts,
reversals and a bill's journal, and the same rules tried with raw SQL. In
`yarn test:db`; re-runnable (it creates its own rows).

```bash
npx tsx prisma/checks/journal-receipts-service.ts
```

## Accruals and prepayments — `adjustment-service.ts`

An auto-reversing journal and its reversal post together, at once or from a
draft; the balance is there at the year end and gone the next day; and one that
is refused (not a year end, a bank account, corporation tax) writes nothing and
uses no number. In `yarn test:db`; re-runnable.

## Year end — `year-end-service.ts`

Works out a year's checklist, acknowledges a warning through the service
(audited; it lapses when the warning changes), then tries raw SQL against the
`_add_year_end` rules: overlapping or moved years, closed years and their
acknowledgements, R&D tags frozen with their year, fixed-asset and grant
schedule shapes. Needs the posting-service check's journals; puts back the
year-start settings and removes what it made.

```bash
DATABASE_URL=postgresql://postgres@127.0.0.1:55432/books_test npx tsx prisma/checks/year-end-service.ts
```

## Notifications — `notifications-service.ts`

The security-alert queue: a row per channel and per active administrator, six
senders at once sending each row once, retries and giving up, a deactivated or
demoted recipient skipped, an expired claim picked up again, the Towncryer
per-minute cap, the direct-webhook fallback, and pruning. `fetch` is replaced, so nothing is sent. In
`yarn test:db`; it empties `notification_deliveries` and removes its own users.

```bash
DATABASE_URL=postgresql://postgres@127.0.0.1:55432/books_test npx tsx prisma/checks/notifications-service.ts
```
