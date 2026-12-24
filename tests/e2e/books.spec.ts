import { readFileSync } from 'node:fs';
import { test, expect } from '@playwright/test';
import { login, getTestCredentials, skipWithout } from './helpers';

/**
 * The Books screens, end to end.
 *
 * Uses the Admin from E2E_EMAIL / E2E_PASSWORD. Role checks run when
 * E2E_PM_EMAIL / E2E_PM_PASSWORD and E2E_CONTRIBUTOR_EMAIL /
 * E2E_CONTRIBUTOR_PASSWORD are also set (see prisma/checks/seed-users.ts).
 *
 * These tests post journals and change the lock date: run them against a
 * throwaway database, never a real one.
 */

const admin = getTestCredentials();

function roleCredentials(role: 'PM' | 'CONTRIBUTOR') {
  const email = process.env[`E2E_${role}_EMAIL`];
  const password = process.env[`E2E_${role}_PASSWORD`];
  return email && password ? { email, password } : null;
}

test.describe('Books', () => {
  test.describe.configure({ mode: 'serial' });
  skipWithout(!admin, 'No seeded test user available', test.skip);
  // Desktop accounting workflows driven through the sidebar, which a phone
  // keeps behind the "Open navigation" button.
  test.skip(({ isMobile }) => isMobile, 'Desktop workflows: the sidebar is behind a menu on phones');

  test.beforeEach(async ({ page }) => {
    await login(page, admin!.email, admin!.password);
  });

  test('the sidebar leads to the Books overview', async ({ page }) => {
    await page.getByRole('navigation', { name: 'Areas' }).getByRole('link', { name: 'Accounting' }).click();
    await expect(page).toHaveURL('/books');
    await expect(page.getByRole('heading', { name: 'Needs attention today' })).toBeVisible();
  });

  test('a menu section opens its first page and shows its other pages as tabs', async ({ page }) => {
    await page.getByRole('navigation', { name: 'Areas' }).getByRole('link', { name: 'Accounting' }).click();
    await expect(page).toHaveURL('/books');
    const main = page.getByRole('navigation', { name: 'Main' });
    // Only the current area's links are listed.
    await expect(main.getByRole('link', { name: 'Funding' })).toHaveCount(0);
    await main.getByRole('link', { name: 'Sales' }).click();
    await expect(page).toHaveURL('/books/invoices');
    await expect(main.getByRole('link', { name: 'Sales' })).toHaveAttribute('aria-current', 'page');

    const tabs = page.getByRole('navigation', { name: 'Sales' });
    await expect(tabs.getByRole('link', { name: 'Invoices' })).toHaveAttribute('aria-current', 'page');
    await tabs.getByRole('link', { name: 'Credit notes' }).click();
    await expect(page).toHaveURL('/books/credit-notes');
    await expect(main.getByRole('link', { name: 'Sales' })).toHaveAttribute('aria-current', 'page');
  });

  test('Ctrl+K jumps to a page by name', async ({ page }) => {
    await page.keyboard.press('Control+k');
    await page.getByRole('combobox', { name: 'Page name' }).fill('trial');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL('/books/trial-balance');
  });

  test('a journal is drafted out of balance, corrected, posted and reversed', async ({ page }) => {
    const memo = `E2E journal ${Date.now()}`;
    await page.goto('/books/journals');

    // The top-bar button: an empty ledger also shows one in its empty state.
    await page.getByRole('banner').getByRole('button', { name: 'New journal' }).click();
    const form = page.getByRole('dialog');
    await form.getByLabel('Description', { exact: true }).fill(memo);
    await form.getByLabel('Account for line 1').selectOption({ label: '6100 — Rent and rates' });
    await form.getByLabel('Debit for line 1').fill('120.00');
    await form.getByLabel('Account for line 2').selectOption({ label: '1200 — Business bank account' });
    await form.getByLabel('Credit for line 2').fill('100.00');
    await expect(form.getByText(/Out by £20\.00/)).toBeVisible();

    // An unbalanced journal can be kept as a draft...
    await form.getByRole('button', { name: 'Save draft' }).click();
    await expect(form).not.toBeVisible();

    await page.getByRole('link', { name: memo }).click();
    await expect(page.getByRole('heading', { name: 'Draft journal' })).toBeVisible();

    // ...and corrected before it is posted.
    await page.getByRole('button', { name: 'Edit' }).click();
    const edit = page.getByRole('dialog');
    await edit.getByLabel('Credit for line 2').fill('120.00');
    await expect(edit.getByText(/Out by/)).not.toBeVisible();
    await edit.getByRole('button', { name: 'Post' }).click();
    await expect(edit).not.toBeVisible();

    await expect(page.getByRole('heading', { name: /Journal #\d+/ })).toBeVisible();
    await expect(page.getByText('Posted journals cannot be edited or deleted.', { exact: false })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Edit' })).not.toBeVisible();

    await page.getByRole('button', { name: 'Reverse' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Post reversal' }).click();
    await expect(page.getByText(/Reversed by/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Reverse' })).not.toBeVisible();
  });

  test('the trial balance balances and exports to CSV', async ({ page }) => {
    // Post a balance of our own. On a fresh ledger — or straight after the
    // reversal above — every account nets to zero, the trial balance is
    // (correctly) empty, and there is nothing to export.
    const accounts: { id: string; code: string }[] = await (await page.request.get('/api/books/accounts')).json();
    const accountId = (code: string) => accounts.find((a) => a.code === code)!.id;
    const posted = await page.request.post('/api/books/journals', {
      headers: { 'X-Requested-By': 'smartvie-pm' },
      data: {
        date: '2026-05-01',
        memo: `E2E trial balance ${Date.now()}`,
        post: true,
        lines: [
          { accountId: accountId('6100'), debit: '75.00' },
          { accountId: accountId('1200'), credit: '75.00' },
        ],
      },
    });
    expect(posted.status()).toBe(201);

    await page.goto('/books/trial-balance');
    await expect(page.getByText(/^✓\s*Balanced$/)).toBeVisible();

    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export CSV' }).click();
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/^trial-balance-\d{4}-\d{2}-\d{2}\.csv$/);

    const csv = readFileSync(await file.path(), 'utf8').replace(/^﻿/, '').trimEnd().split('\n');
    expect(csv[0]).toBe('Code,Account,Type,Debit,Credit');
    const total = csv[csv.length - 1].split(',');
    expect(total[1]).toBe('Total');
    // Debit and credit totals are equal, written as exact decimals.
    expect(total[3]).toMatch(/^\d+\.\d{2}$/);
    expect(total[3]).toBe(total[4]);
  });

  test('an account is added, renamed, archived and deleted', async ({ page }) => {
    const code = `74${String(Date.now() % 100).padStart(2, '0')}`;
    const name = `E2E account ${code}`;
    await page.goto('/books/accounts');

    await page.getByRole('button', { name: 'Add account' }).click();
    const add = page.getByRole('dialog');
    await add.getByLabel('Type').selectOption('EXPENSE');
    await add.getByLabel('Code').fill(code);
    await add.getByLabel('Name').fill(name);
    await add.getByRole('button', { name: 'Add account' }).click();
    await expect(add).not.toBeVisible();
    await expect(page.getByRole('link', { name })).toBeVisible();

    const rowFor = (label: string) => page.getByRole('row', { name: new RegExp(label) });

    await rowFor(name).getByRole('button', { name: 'Edit' }).click();
    await page.getByRole('dialog').getByLabel('Name').fill(`${name} renamed`);
    await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('link', { name: `${name} renamed` })).toBeVisible();

    await rowFor(`${name} renamed`).getByRole('button', { name: 'Edit' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Archive' }).click();
    await expect(page.getByRole('link', { name: `${name} renamed` })).not.toBeVisible();

    await page.getByLabel('Show archived accounts').check();
    await expect(rowFor(`${name} renamed`)).toContainText('Archived');

    await rowFor(`${name} renamed`).getByRole('button', { name: 'Edit' }).click();
    page.once('dialog', (d) => d.accept());
    await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
    await expect(page.getByRole('link', { name: `${name} renamed` })).not.toBeVisible();
  });

  test('the lock date refuses postings until re-opened with a reason', async ({ page }) => {
    await page.goto('/books/settings', { waitUntil: 'networkidle' });
    await page.getByLabel('Lock up to and including').fill('2026-01-31');
    await page.getByRole('button', { name: 'Lock', exact: true }).click();
    await expect(page.getByText('Books locked up to 31 Jan 2026.')).toBeVisible();

    await page.goto('/books/journals');
    // The top-bar button: an empty ledger also shows one in its empty state.
    await page.getByRole('banner').getByRole('button', { name: 'New journal' }).click();
    const form = page.getByRole('dialog');
    await form.getByLabel('Date').fill('2026-01-15');
    await form.getByLabel('Description', { exact: true }).fill('Inside the locked period');
    await form.getByLabel('Account for line 1').selectOption({ label: '6100 — Rent and rates' });
    await form.getByLabel('Debit for line 1').fill('10.00');
    await form.getByLabel('Account for line 2').selectOption({ label: '1200 — Business bank account' });
    await form.getByLabel('Credit for line 2').fill('10.00');
    await form.getByRole('button', { name: 'Post' }).click();
    await expect(form.getByText(/locked up to 2026-01-31/)).toBeVisible();
    await form.getByRole('button', { name: 'Cancel' }).click();

    await page.goto('/books/settings', { waitUntil: 'networkidle' });
    await page.getByLabel('Lock up to and including').fill('');
    const reopen = page.getByRole('button', { name: 'Re-open' });
    await expect(reopen).toBeDisabled();
    await page.getByLabel(/Why are you re-opening/).fill('E2E check: re-opening after the test');
    await reopen.click();
    await expect(page.getByText('Lock date cleared.')).toBeVisible();
  });

  test('a customer is added, refused as a duplicate, edited and deleted', async ({ page }) => {
    const name = `E2E customer ${Date.now()}`;
    await page.goto('/books/contacts');

    await page.getByRole('button', { name: 'Add contact' }).click();
    const add = page.getByRole('dialog');
    await add.getByLabel('Name').fill(name);
    await add.getByLabel('Taxpayer ID').fill('GB164369978');
    await add.getByLabel('Billing address').fill("Saint Nicholas' Street\nNewcastle upon Tyne NE1 1RF");
    await expect(add.getByText('Invoices will say “Due on receipt”.')).toBeVisible();
    await add.getByRole('button', { name: 'Add contact' }).click();
    await expect(add).not.toBeVisible();

    const row = page.getByRole('row', { name: new RegExp(name) });
    await expect(row).toContainText('Due on receipt');
    await expect(row).toContainText('GB164369978');

    // The same name in a different case is the duplicate that matters at import.
    await page.getByRole('button', { name: 'Add contact' }).click();
    const again = page.getByRole('dialog');
    await again.getByLabel('Name').fill(name.toUpperCase());
    await again.getByRole('button', { name: 'Add contact' }).click();
    await expect(again.getByText(/already a contact called/)).toBeVisible();
    await again.getByRole('button', { name: 'Cancel' }).click();

    await row.getByRole('button', { name: 'Edit' }).click();
    const edit = page.getByRole('dialog');
    await edit.getByLabel('Payment terms (days)').fill('30');
    await expect(edit.getByText('Invoices will say “At 30 days”.')).toBeVisible();
    await edit.getByRole('button', { name: 'Save' }).click();
    await expect(row).toContainText('At 30 days');

    await row.getByRole('button', { name: 'Edit' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Archive' }).click();
    await expect(row).toHaveCount(0);
    await page.getByRole('button', { name: 'Show archived' }).click();
    await expect(page.getByRole('button', { name: 'Show archived' })).toHaveAttribute('aria-pressed', 'true');
    await expect(row).toContainText('Archived');

    await row.getByRole('button', { name: 'Edit' }).click();
    page.once('dialog', (d) => d.accept());
    await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
    await expect(row).toHaveCount(0);
  });

  test('a service keeps its code, unit and price', async ({ page }) => {
    const code = `E2E${Date.now() % 100000}`;
    const name = `E2E service ${code}`;
    await page.goto('/books/products');

    await page.getByRole('button', { name: 'Add item' }).click();
    const add = page.getByRole('dialog');
    // Typed in lower case: the code is normalised before it is sent.
    await add.getByLabel('Code').fill(code.toLowerCase());
    await add.getByLabel('Name').fill(name);
    await add.getByLabel('Unit price (£)').fill('500.00');
    await add.getByLabel('Per').selectOption('day');
    await add.getByRole('button', { name: 'Add item' }).click();
    await expect(add).not.toBeVisible();

    const row = page.getByRole('row', { name: new RegExp(name) });
    await expect(row).toContainText(code);
    await expect(row).toContainText('£500.00 /day');
    // No account chosen, so lines fall back to 4000 Sales.
    await expect(row).toContainText('4000 (default)');

    await row.getByRole('button', { name: 'Edit' }).click();
    const edit = page.getByRole('dialog');
    await edit.getByLabel('Income account').selectOption({ label: '4100 Other income' });
    await edit.getByRole('button', { name: 'Save' }).click();
    await expect(row).toContainText('4100 Other income');

    await row.getByRole('button', { name: 'Edit' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Archive' }).click();
    await expect(row).toHaveCount(0);
  });

  test('an invoice is drafted, approved, sent and voided', async ({ page }) => {
    const customer = `E2E invoice customer ${Date.now()}`;
    await page.goto('/books/contacts');
    await page.getByRole('button', { name: 'Add contact' }).click();
    const contact = page.getByRole('dialog');
    await contact.getByLabel('Name').fill(customer);
    await contact.getByLabel('Billing address').fill('1 Test Street\nNewcastle NE1 1AA');
    await contact.getByRole('button', { name: 'Add contact' }).click();
    await expect(contact).not.toBeVisible();

    await page.goto('/books/invoices/new');
    await page.getByLabel('Customer').selectOption({ label: customer });
    await page.getByLabel('Issue date').fill('2026-08-23');
    await page.getByLabel('Payment terms (days)').fill('0');
    await expect(page.getByText('Due on receipt')).toBeVisible();

    // The half-day line from the real invoice: 0.5 × £500.00 = £250.00.
    await page.getByLabel('Name for line 1').fill('BI Consultation');
    await page.getByLabel('Quantity for line 1').fill('0.5');
    await page.getByLabel('Unit for line 1').fill('day');
    await page.getByLabel('Unit price for line 1').fill('500.00');
    await expect(page.getByText('£250.00').first()).toBeVisible();

    await page.getByRole('button', { name: 'Save draft' }).click();
    await expect(page).toHaveURL(/\/books\/invoices\/[0-9a-f-]+$/);
    await expect(page.getByRole('heading', { name: 'Draft invoice' })).toBeVisible();

    await page.getByRole('button', { name: 'Approve' }).click();
    const number = page.getByRole('heading', { name: /^INV\d+$/ });
    await expect(number).toBeVisible();
    // Approval posts the sale; the journal is linked from the invoice.
    await expect(page.getByRole('link', { name: /journal #\d+/ })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0);

    await page.getByRole('button', { name: 'Mark sent' }).click();
    await expect(page.getByText(/^\W?\s*Sent$/).first()).toBeVisible();

    // The PDF is what actually goes to the customer.
    const pdfHref = await page.getByRole('link', { name: 'PDF' }).getAttribute('href');
    const pdf = await page.request.get(pdfHref!);
    expect(pdf.status()).toBe(200);
    expect(pdf.headers()['content-type']).toContain('application/pdf');
    expect(pdf.headers()['content-disposition']).toMatch(/filename="Invoice-INV\d+\.pdf"/);
    expect((await pdf.body()).subarray(0, 5).toString()).toBe('%PDF-');

    await page.getByRole('button', { name: 'Void' }).click();
    const voidDialog = page.getByRole('dialog');
    await voidDialog.getByLabel('Reason').fill('E2E check');
    await voidDialog.getByRole('button', { name: 'Void invoice' }).click();
    await expect(voidDialog).not.toBeVisible();
    await expect(page.getByText(/^\W?\s*Void$/).first()).toBeVisible();
  });

  test('an invoice is credited in part, then in full, and credit is re-allocated after a void', async ({ page }) => {
    const customer = `E2E credit customer ${Date.now()}`;
    await page.goto('/books/contacts');
    await page.getByRole('button', { name: 'Add contact' }).click();
    const contact = page.getByRole('dialog');
    await contact.getByLabel('Name').fill(customer);
    await contact.getByRole('button', { name: 'Add contact' }).click();
    await expect(contact).not.toBeVisible();

    // INV018's shape: 2.5 days at £500.00 = £1,250.00, approved straight away.
    await page.goto('/books/invoices/new');
    await page.getByLabel('Customer').selectOption({ label: customer });
    await page.getByLabel('Issue date').fill('2026-05-26');
    await page.getByLabel('Name for line 1').fill('BI Consultation');
    await page.getByLabel('Quantity for line 1').fill('2.5');
    await page.getByLabel('Unit for line 1').fill('day');
    await page.getByLabel('Unit price for line 1').fill('500.00');
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByRole('heading', { name: /^INV\d+$/ })).toBeVisible();
    const invoiceUrl = page.url();

    // A partial credit: the note starts as a copy of the invoice's lines.
    await page.getByRole('button', { name: 'Credit note' }).click();
    await expect(page).toHaveURL(/\/books\/credit-notes\/new\?invoice=/);
    await expect(page.getByLabel('Quantity for line 1')).toHaveValue('2.5');
    await expect(page.getByLabel('Customer')).toBeDisabled();
    await page.getByLabel('Issue date').fill('2026-06-01');
    await page.getByLabel('Quantity for line 1').fill('0.5');
    await expect(page.getByText(/still has £1,250\.00 owing; approving applies/)).toBeVisible();
    await page.getByRole('button', { name: 'Approve' }).click();

    await expect(page.getByRole('heading', { name: /^CN\d+$/ })).toBeVisible();
    const firstCreditUrl = page.url();
    await expect(page.getByRole('link', { name: /journal #\d+/ })).toBeVisible();
    const pdfHref = await page.getByRole('link', { name: 'PDF' }).getAttribute('href');
    const pdf = await page.request.get(pdfHref!);
    expect(pdf.status()).toBe(200);
    expect(pdf.headers()['content-disposition']).toMatch(/filename="CreditNote-CN\d+\.pdf"/);

    await page.goto(invoiceUrl);
    await expect(page.getByText(/^\W?\s*Part paid$/)).toBeVisible();
    await expect(page.getByRole('row', { name: /Amount due £1,000\.00/ })).toBeVisible();
    // Credited already: a void would credit the customer twice.
    await expect(page.getByRole('button', { name: 'Void' })).toHaveCount(0);

    // A second, larger credit settles the rest and leaves £500 with the customer.
    await page.getByRole('button', { name: 'Credit note' }).click();
    await page.getByLabel('Issue date').fill('2026-06-02');
    await page.getByLabel('Quantity for line 1').fill('3');
    await expect(page.getByText(/the other £500\.00 stays with the customer as credit/)).toBeVisible();
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByRole('heading', { name: /^CN\d+$/ })).toBeVisible();
    const secondCreditUrl = page.url();
    await expect(page.getByText('Unallocated credit')).toBeVisible();

    await page.goto(invoiceUrl);
    await expect(page.getByText(/^\W?\s*Paid$/)).toBeVisible();

    // Voiding the first credit makes £250 owed again…
    await page.goto(firstCreditUrl);
    await page.getByRole('button', { name: 'Void' }).click();
    const voidDialog = page.getByRole('dialog');
    await voidDialog.getByLabel('Reason').fill('E2E check');
    await voidDialog.getByRole('button', { name: 'Void credit note' }).click();
    await expect(voidDialog).not.toBeVisible();
    // The allocation stays on record, marked released, rather than vanishing.
    await expect(page.getByText(/Voiding released these allocations/)).toBeVisible();
    await expect(page.getByText(/— released /)).toBeVisible();

    await page.goto(invoiceUrl);
    await expect(page.getByText(/^\W?\s*Part paid$/)).toBeVisible();
    await expect(page.getByRole('row', { name: /Amount due £250\.00/ })).toBeVisible();

    // …which the second note's unallocated credit then settles.
    await page.goto(secondCreditUrl);
    await page.getByRole('button', { name: 'Allocate credit' }).click();
    const allocate = page.getByRole('dialog');
    await expect(allocate.getByLabel('Invoice')).toContainText('£250.00 due');
    await allocate.getByRole('button', { name: 'Allocate' }).click();
    await expect(allocate).not.toBeVisible();
    await expect(page.getByText('Unallocated credit')).toBeVisible();
    await expect(page.getByText('£250.00', { exact: true }).last()).toBeVisible();

    await page.goto(invoiceUrl);
    await expect(page.getByText(/^\W?\s*Paid$/)).toBeVisible();
  });

  test('an invoice is part paid, overpaid, shows on aged debtors and the overpayment is refunded', async ({ page }) => {
    const customer = `E2E paying customer ${Date.now()}`;
    await page.goto('/books/contacts');
    await page.getByRole('button', { name: 'Add contact' }).click();
    const contact = page.getByRole('dialog');
    await contact.getByLabel('Name').fill(customer);
    await contact.getByRole('button', { name: 'Add contact' }).click();
    await expect(contact).not.toBeVisible();

    await page.goto('/books/invoices/new');
    await page.getByLabel('Customer').selectOption({ label: customer });
    await page.getByLabel('Issue date').fill('2026-05-26');
    await page.getByLabel('Name for line 1').fill('BI Consultation');
    await page.getByLabel('Quantity for line 1').fill('2.5');
    await page.getByLabel('Unit for line 1').fill('day');
    await page.getByLabel('Unit price for line 1').fill('500.00');
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByRole('heading', { name: /^INV\d+$/ })).toBeVisible();
    const invoiceUrl = page.url();

    // A part payment: the dialog starts at what is due.
    await page.getByRole('button', { name: 'Record payment' }).click();
    let dialog = page.getByRole('dialog');
    await expect(dialog.getByLabel('Amount')).toHaveValue('1250.00');
    await dialog.getByLabel('Date received').fill('2026-06-10');
    await dialog.getByLabel('Amount').fill('1000.00');
    await dialog.getByLabel('Reference').fill('BACS SMARTVIE');
    await expect(dialog.getByText('A part payment: £250.00 will still be owed.')).toBeVisible();
    await dialog.getByRole('button', { name: 'Record payment' }).click();
    await expect(dialog).not.toBeVisible();
    await expect(page.getByText(/^\W?\s*Part paid$/)).toBeVisible();
    await expect(page.getByRole('row', { name: /Amount due £250\.00/ })).toBeVisible();
    await expect(page.getByRole('link', { name: /payment received/ })).toBeVisible();

    // An overpayment: the extra £50 is kept as the customer's credit.
    await page.getByRole('button', { name: 'Record payment' }).click();
    dialog = page.getByRole('dialog');
    await dialog.getByLabel('Date received').fill('2026-06-20');
    await dialog.getByLabel('Amount').fill('300.00');
    await expect(dialog.getByText(/£50\.00 more than INV\d+ owes/)).toBeVisible();
    await dialog.getByRole('button', { name: 'Record payment' }).click();
    await expect(dialog).not.toBeVisible();
    await expect(page.getByText(/^\W?\s*Paid$/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Record payment' })).toHaveCount(0);

    // Aged debtors as at the end of June: nothing owed, £50 in credit.
    await page.goto('/books/aged-debtors?asAt=2026-06-30', { waitUntil: 'networkidle' });
    const row = page.getByRole('row', { name: new RegExp(customer) });
    await expect(row).toContainText('-£50.00');
    // As at the first payment's day, £250 was still owed and not yet late.
    await page.getByLabel('As at').fill('2026-06-15');
    await page.getByRole('button', { name: 'Show' }).click();
    await expect(page).toHaveURL(/asAt=2026-06-15/);
    await expect(page.getByRole('row', { name: new RegExp(customer) })).toContainText('£250.00');

    // Refund the overpayment from the second payment.
    await page.goto(invoiceUrl);
    await page.getByRole('link', { name: /payment received/ }).last().click();
    await expect(page.getByText(/^\W?\s*Unallocated$/)).toBeVisible();
    await page.getByRole('button', { name: 'Refund' }).click();
    dialog = page.getByRole('dialog');
    await expect(dialog.getByLabel('Amount')).toHaveValue('50.00');
    await dialog.getByLabel('Date paid').fill('2026-06-25');
    await dialog.getByRole('button', { name: 'Record refund' }).click();
    await expect(page.getByRole('heading', { name: 'Refund £50.00' })).toBeVisible();
    await expect(page.getByRole('link', { name: /journal #\d+/ })).toBeVisible();

    // Voiding the refund gives the credit back.
    await page.getByRole('button', { name: 'Void' }).click();
    dialog = page.getByRole('dialog');
    await dialog.getByLabel('Reason').fill('E2E check');
    await dialog.getByRole('button', { name: 'Void refund' }).click();
    await expect(dialog).not.toBeVisible();
    await expect(page.getByText(/^\W?\s*Void$/).first()).toBeVisible();
  });

  test('a Lloyds statement is previewed, imported, recognised on re-import and undone', async ({ page }) => {
    // The account is set up once per database; later runs reuse it.
    await page.goto('/books/bank');
    const existing = page.getByRole('link', { name: /E2E Lloyds/ });
    if ((await existing.count()) === 0) {
      await page.getByRole('button', { name: 'Add bank account' }).first().click();
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('Name').fill('E2E Lloyds');
      await dialog.getByLabel('Books to').selectOption({ label: '1210 Savings account' });
      await dialog.getByLabel('Sort code').fill('30-99-50');
      await dialog.getByLabel('Account number').fill('12345678');
      await dialog.getByRole('button', { name: 'Add account' }).click();
      await expect(page.getByRole('heading', { name: 'E2E Lloyds' })).toBeVisible();
    } else {
      await existing.first().click();
    }
    await expect(page).toHaveURL(/\/books\/bank\/[0-9a-f-]+$/);
    const accountUrl = page.url();

    // Newest first, Excel's apostrophe on the sort code, a comma inside a
    // quoted description — the Lloyds export as it arrives.
    const run = Date.now();
    const csv = [
      'Transaction Date,Transaction Type,Sort Code,Account Number,Transaction Description,Debit Amount,Credit Amount,Balance',
      `03/10/2026,DEB,'30-99-50,12345678,AMAZON ${run},12.99,,2487.01`,
      `02/10/2026,FPI,'30-99-50,12345678,"MAISON FRANK, ${run}",,1250.00,2500.00`,
      `01/10/2026,DD,'30-99-50,12345678,HMRC ${run},250.00,,1250.00`,
    ].join('\r\n');
    const file = { name: `lloyds-${run}.csv`, mimeType: 'text/csv', buffer: Buffer.from(csv) };

    await page.getByRole('button', { name: 'Import statement' }).click();
    await page.getByLabel('Statement file (CSV)').setInputFiles(file);
    await expect(page.getByText(/3 lines, 01 Oct 2026 to 03 Oct 2026: 3 to import/)).toBeVisible();
    await expect(page.getByText(/The running balance follows on every line: £1,500\.00 to £2,487\.01/)).toBeVisible();
    await expect(page.getByRole('cell', { name: `MAISON FRANK, ${run}` })).toBeVisible();
    await page.getByRole('button', { name: 'Import 3 lines' }).click();

    await expect(page).toHaveURL(accountUrl);
    await expect(page.getByRole('cell', { name: `MAISON FRANK, ${run}` })).toBeVisible();
    await expect(page.getByRole('cell', { name: file.name })).toBeVisible();

    // The same file again: every line is recognised, nothing to import.
    await page.getByRole('button', { name: 'Import statement' }).click();
    await page.getByLabel('Statement file (CSV)').setInputFiles(file);
    await expect(page.getByText(/0 to import, 3 already imported/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Import 0 lines' })).toBeDisabled();

    // Undo the import: its lines go, the record of it stays.
    await page.goto(accountUrl);
    await page.getByRole('row', { name: new RegExp(file.name) }).getByRole('button', { name: 'Undo' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Undo import' }).click();
    await expect(page.getByRole('cell', { name: `MAISON FRANK, ${run}` })).toHaveCount(0);
    await expect(page.getByRole('row', { name: new RegExp(file.name) })).toContainText('Undone');
  });

  test('auto-reconcile records an invoice payment from the statement, and bank charges are posted and matched', async ({ page }) => {
    const run = Date.now();
    const customer = `E2E reconcile ${run}`;
    await page.goto('/books/contacts');
    await page.getByRole('button', { name: 'Add contact' }).click();
    const contact = page.getByRole('dialog');
    await contact.getByLabel('Name').fill(customer);
    await contact.getByRole('button', { name: 'Add contact' }).click();
    await expect(contact).not.toBeVisible();

    await page.goto('/books/invoices/new');
    await page.getByLabel('Customer').selectOption({ label: customer });
    await page.getByLabel('Issue date').fill('2026-06-01');
    await page.getByLabel('Name for line 1').fill('BI Consultation');
    await page.getByLabel('Quantity for line 1').fill('1');
    await page.getByLabel('Unit for line 1').fill('day');
    await page.getByLabel('Unit price for line 1').fill('500.00');
    await page.getByRole('button', { name: 'Approve' }).click();
    const heading = page.getByRole('heading', { name: /^INV\d+$/ });
    await expect(heading).toBeVisible();
    const number = (await heading.textContent())!.trim();
    const invoiceUrl = page.url();

    // The bank account the statement tests use (set up there if not yet).
    await page.goto('/books/bank');
    const existing = page.getByRole('link', { name: /E2E Lloyds/ });
    if ((await existing.count()) === 0) {
      await page.getByRole('button', { name: 'Add bank account' }).first().click();
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('Name').fill('E2E Lloyds');
      await dialog.getByLabel('Books to').selectOption({ label: '1210 Savings account' });
      await dialog.getByLabel('Sort code').fill('30-99-50');
      await dialog.getByLabel('Account number').fill('12345678');
      await dialog.getByRole('button', { name: 'Add account' }).click();
    } else {
      await existing.first().click();
    }
    await expect(page).toHaveURL(/\/books\/bank\/[0-9a-f-]+$/);
    const accountUrl = page.url();

    // The customer pays, quoting the invoice; the bank charges us £7.50.
    const csv = [
      'Transaction Date,Transaction Type,Sort Code,Account Number,Transaction Description,Debit Amount,Credit Amount,Balance',
      `12/06/2026,CHG,'30-99-50,12345678,SERVICE CHARGES ${run},7.50,,492.50`,
      `10/06/2026,FPI,'30-99-50,12345678,"${customer.toUpperCase()}, ${number}",,500.00,500.00`,
    ].join('\r\n');
    await page.getByRole('button', { name: 'Import statement' }).click();
    await page.getByLabel('Statement file (CSV)').setInputFiles({
      name: `june-${run}.csv`,
      mimeType: 'text/csv',
      buffer: Buffer.from(csv),
    });
    await page.getByRole('button', { name: 'Import 2 lines' }).click();
    await expect(page).toHaveURL(accountUrl);

    await page.getByRole('button', { name: 'Reconcile' }).click();
    await expect(page.getByText(`Payment for ${number} — ${customer}`)).toBeVisible();
    await expect(page.getByText('Sure').first()).toBeVisible();
    await page.getByRole('button', { name: /Auto-reconcile \d+/ }).click();
    await expect(page.getByText(/recording \d+ (invoice )?payments?/)).toBeVisible();
    await expect(page.getByText(`Payment for ${number} — ${customer}`)).toHaveCount(0);

    // Bank charges: nothing to match, so post them to 6700 and match in one go.
    // This run's line: an earlier, interrupted run may have left its own behind.
    await page.locator('div').filter({ hasText: `SERVICE CHARGES ${run}` }).filter({ has: page.getByRole('button', { name: 'Spend money…' }) }).last().getByRole('button', { name: 'Spend money…' }).click();
    await page.getByLabel(`Account for SERVICE CHARGES ${run}`).selectOption({ label: '6700 Bank charges' });
    await page.getByRole('button', { name: 'Post and match' }).click();
    await expect(page.getByText(`SERVICE CHARGES ${run}`).first()).toBeVisible(); // now under "Recently reconciled"
    await expect(page.getByLabel(`Account for SERVICE CHARGES ${run}`)).toHaveCount(0);

    // The invoice is paid, by a payment dated on the statement day.
    await page.goto(invoiceUrl);
    await expect(page.getByText(/^\W?\s*Paid$/)).toBeVisible();
    await expect(page.getByRole('link', { name: /payment received 10 Jun 2026/ })).toBeVisible();
  });

  test('the balance sheet balances, compares two dates and exports to CSV and PDF', async ({ page }) => {
    await page.goto('/books/balance-sheet', { waitUntil: 'networkidle' });
    await expect(page.getByRole('heading', { name: 'Balance sheet' })).toBeVisible();
    await expect(page.getByText('Assets equal liabilities plus equity.', { exact: false })).toBeVisible();
    await expect(page.getByRole('row', { name: /Total liabilities and equity/ })).toBeVisible();

    await page.getByLabel('As at').fill('2026-12-31');
    await page.getByLabel('Compare with (optional)').fill('2026-06-30');
    await page.getByRole('button', { name: 'Show' }).click();
    await expect(page).toHaveURL(/asAt=2026-12-31&compare=2026-06-30/);
    await expect(page.getByRole('columnheader', { name: '31 Dec 2026' })).toBeVisible();
    await expect(page.getByRole('columnheader', { name: '30 Jun 2026' })).toBeVisible();

    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'CSV' }).click();
    const csv = await download;
    expect(csv.suggestedFilename()).toBe('balance-sheet-2026-12-31-vs-2026-06-30.csv');
    const text = (await readFileSync(await csv.path())).toString('utf8');
    expect(text).toContain('Total liabilities and equity');

    const pdfHref = await page.getByRole('link', { name: 'PDF' }).getAttribute('href');
    const pdf = await page.request.get(pdfHref!);
    expect(pdf.status()).toBe(200);
    expect(pdf.headers()['content-disposition']).toContain('Balance-sheet-2026-12-31.pdf');
    expect((await pdf.body()).subarray(0, 5).toString()).toBe('%PDF-');
  });

  test("the funding tracker's In Bank is the bank's own balance, linked to Books → Bank", async ({ page }) => {
    await page.goto('/funding');
    const inBank = page.getByRole('link', { name: 'In Bank: open Books → Bank' });
    await expect(inBank).toBeVisible();
    // The bank accounts set up by the statement tests have statements imported.
    await expect(inBank).toContainText(/Bank statement/);
    await expect(page.getByText('Funding received', { exact: true }).first()).toBeVisible();
    await inBank.click();
    await expect(page).toHaveURL('/books/bank');
  });

  test('the journals list pages through long ledgers', async ({ page }) => {
    await page.goto('/books/journals');
    const range = page.getByText(/^\d+–\d+ of \d+$/);
    test.skip((await range.count()) === 0, 'Fewer than 51 journals — nothing to page');

    await expect(range).toHaveText(/^1–50 of \d+$/);
    // exact: role names otherwise match substrings, and "Next" would also hit
    // the "Open Next.js Dev Tools" button in development.
    await expect(page.getByRole('button', { name: 'Previous', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(page).toHaveURL(/page=2/);
    await expect(page.getByText(/^51–\d+ of \d+$/)).toBeVisible();
  });
});

test.describe('Books access by role', () => {
  test('a Contributor has no Books entry and is turned away from the pages', async ({ page }) => {
    const contributor = roleCredentials('CONTRIBUTOR');
    skipWithout(!contributor, 'No Contributor credentials', test.skip);
    await login(page, contributor!.email, contributor!.password);

    await expect(page.getByRole('link', { name: 'Books', exact: true })).toHaveCount(0);
    await page.goto('/books');
    await expect(page).toHaveURL('/dashboard');
  });

  test('a PM can keep the books but not change company settings or the lock', async ({ page }) => {
    const pm = roleCredentials('PM');
    skipWithout(!pm, 'No PM credentials', test.skip);
    await login(page, pm!.email, pm!.password);

    await page.goto('/books/accounts');
    await expect(page.getByRole('button', { name: 'Add account' })).toBeVisible();

    await page.goto('/books/settings');
    await expect(page.getByLabel('Legal name')).toBeDisabled();
    await expect(page.getByText('Only an Admin can change these.')).toBeVisible();
    await expect(page.getByText('Only an Admin can lock the books.')).toBeVisible();

    // Contacts and products are everyday bookkeeping; deleting one is not.
    const name = `E2E PM customer ${Date.now()}`;
    await page.goto('/books/contacts');
    await page.getByRole('button', { name: 'Add contact' }).click();
    const add = page.getByRole('dialog');
    await add.getByLabel('Name').fill(name);
    await add.getByRole('button', { name: 'Add contact' }).click();
    await expect(add).not.toBeVisible();

    const row = page.getByRole('row', { name: new RegExp(name) });
    await row.getByRole('button', { name: 'Edit' }).click();
    const edit = page.getByRole('dialog');
    await expect(edit.getByRole('button', { name: 'Archive' })).toBeVisible();
    await expect(edit.getByRole('button', { name: 'Delete' })).toHaveCount(0);
    await edit.getByRole('button', { name: 'Archive' }).click();
    await expect(row).toHaveCount(0);

    // A PM raises invoices but does not approve them: allocating a number and
    // posting the sale is separation of duties.
    await page.goto('/books/invoices/new');
    await expect(page.getByRole('button', { name: 'Save draft' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);

    const refused = await page.request.post('/api/books/invoices/does-not-matter/approve', {
      headers: { 'X-Requested-By': 'smartvie-pm' },
    });
    expect(refused.status()).toBe(403);
  });
});
