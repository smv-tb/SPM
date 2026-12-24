import { readFileSync } from 'node:fs';
import { test, expect, type Page } from '@playwright/test';
import { login, getTestCredentials, skipWithout } from './helpers';

/**
 * The VAT return screen, end to end: documents with VAT, the boxes and their
 * drill-down, the CSV, filing, and a late entry landing on the next return.
 *
 * Registers the company for VAT while it runs and files a return, which is
 * permanent: use a throwaway database, and run this spec on its own
 * (registration changes what every other document screen accepts).
 */

const admin = getTestCredentials();

function roleCredentials(role: 'PM' | 'CONTRIBUTOR') {
  const email = process.env[`E2E_${role}_EMAIL`];
  const password = process.env[`E2E_${role}_PASSWORD`];
  return email && password ? { email, password } : null;
}

const headers = { 'X-Requested-By': 'smartvie-pm' };
const nextDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
const money = (pence: number) =>
  `${pence < 0 ? '-' : ''}£${(Math.abs(pence) / 100).toLocaleString('en-GB', { minimumFractionDigits: 2 })}`;
const pounds = (n: number) => `${n < 0 ? '-' : ''}£${Math.abs(n).toLocaleString('en-GB')}`;

async function register(page: Page, vatRegistered: boolean) {
  const res = await page.request.put('/api/books/settings', {
    headers,
    data: { vatRegistered, vatNumber: vatRegistered ? 'GB123456789' : null },
  });
  expect(res.status()).toBe(200);
}

async function contact(page: Page, name: string, type: 'CUSTOMER' | 'SUPPLIER') {
  const res = await page.request.post('/api/books/contacts', { headers, data: { name, type } });
  expect(res.status()).toBe(201);
  return (await res.json()).id as string;
}

async function raiseInvoice(page: Page, day: string, contactId: string, unitPrice: string) {
  const res = await page.request.post('/api/books/invoices', {
    headers,
    data: {
      contactId,
      issueDate: day,
      lines: [{ name: 'Consultation', unit: 'day', quantity: '1', unitPrice, vatCode: 'S20' }],
      approve: true,
    },
  });
  expect(res.status()).toBe(201);
  return (await res.json()).number as string;
}

/** The value cell of one of the nine boxes. */
const box = (page: Page, n: number) =>
  page
    .locator('main table')
    .first()
    .locator('tbody > tr')
    .filter({ has: page.locator(`:scope > td:first-child:text-is("${n}")`) })
    .locator(':scope > td')
    .last();

test.describe('VAT return', () => {
  test.describe.configure({ mode: 'serial' });
  skipWithout(!admin, 'No seeded test user available', test.skip);

  test.afterAll(async ({ browser }) => {
    if (!admin) return;
    const page = await browser.newPage();
    await login(page, admin.email, admin.password);
    await register(page, false);
    await page.close();
  });

  test('documents reach the boxes, the return is filed, and a late invoice goes on the next one', async ({ page }) => {
    test.setTimeout(90_000);
    await login(page, admin!.email, admin!.password);
    await register(page, true);

    // A filed return is permanent, so each run takes the day after the last one.
    const listed = await (await page.request.get('/api/books/vat-returns')).json();
    const day: string = listed.context.filedTo ? nextDay(listed.context.filedTo) : '2026-01-01';
    const before = (await (await page.request.get(`/api/books/vat-returns/preview?from=${day}&to=${day}`)).json()).boxes;

    const stamp = Date.now();
    const customer = await contact(page, `E2E VAT customer ${stamp}`, 'CUSTOMER');
    const supplier = await contact(page, `E2E VAT supplier ${stamp}`, 'SUPPLIER');
    const invoiceNumber = await raiseInvoice(page, day, customer, '1000.00');
    const accounts: { id: string; code: string }[] = await (await page.request.get('/api/books/accounts')).json();
    const bill = await page.request.post('/api/books/bills', {
      headers,
      data: {
        contactId: supplier,
        supplierReference: `E2E-VAT-${stamp}`,
        issueDate: day,
        lines: [{ name: 'Office', description: 'Office', quantity: '1', unitPrice: '200.00', accountId: accounts.find((a) => a.code === '6100')!.id, vatCode: 'S20' }],
        approve: true,
      },
    });
    expect(bill.status()).toBe(201);

    await page.goto('/books/vat-return');
    // Typed before React hydrates, the first date is lost: React never saw the
    // change and puts its own value back when the second field re-renders the
    // form. A dev server hydrates late enough to lose it every time, so retry.
    await expect(async () => {
      await page.getByLabel('Period from').fill(day);
      await page.getByLabel('To', { exact: true }).fill(day);
      await page.getByRole('button', { name: 'Show' }).click();
      await expect(page).toHaveURL(`/books/vat-return?from=${day}&to=${day}`, { timeout: 2000 });
    }).toPass({ timeout: 20_000 });

    await expect(box(page, 1)).toHaveText(money(before.box1 + 20000));
    await expect(box(page, 4)).toHaveText(money(before.box4 + 4000));
    await expect(box(page, 5)).toHaveText(money(before.box5 + 16000));
    await expect(box(page, 6)).toHaveText(pounds(before.box6 + 1000));
    await expect(box(page, 7)).toHaveText(pounds(before.box7 + 200));

    // Drill into box 1: the invoice's journal is there, with its code and VAT.
    const toggle = page.getByRole('button', { name: 'VAT due on sales and other outputs' });
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const entry = page.getByRole('row').filter({ hasText: invoiceNumber }).last();
    await expect(entry).toContainText('S20');
    await expect(entry).toContainText('£200.00');

    const download = page.waitForEvent('download');
    await page.getByRole('link', { name: 'CSV' }).click();
    const file = await download;
    expect(file.suggestedFilename()).toBe(`VAT-return-${day}-to-${day}.csv`);
    const csv = readFileSync(await file.path(), 'utf8');
    expect(csv).toContain('Not filed (preview)');
    expect(csv).toContain(invoiceNumber);

    const reference = `E2E-${stamp}`;
    await page.getByLabel('Submission reference (optional)').fill(reference);
    await page.getByRole('button', { name: 'Mark as filed' }).click();
    await page.getByRole('dialog').or(page.getByRole('alertdialog')).getByRole('button', { name: 'Mark as filed' }).click();

    await expect(page).toHaveURL(/\/books\/vat-return\?id=/);
    await expect(page.getByText(`reference ${reference}`, { exact: false })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Mark as filed' })).not.toBeVisible();
    await expect(box(page, 1)).toHaveText(money(before.box1 + 20000));
    const filedUrl = page.url();

    // An invoice dated inside the filed period, raised afterwards.
    const lateNumber = await raiseInvoice(page, day, customer, '50.00');

    await page.goto(filedUrl);
    await expect(box(page, 1)).toHaveText(money(before.box1 + 20000));

    const following = nextDay(day);
    await page.goto(`/books/vat-return?from=${following}&to=${following}`);
    await expect(page.getByText(/dated before this period, posted after its return was filed/)).toBeVisible();
    await page.getByRole('button', { name: 'VAT due on sales and other outputs' }).click();
    const late = page.getByRole('row').filter({ hasText: lateNumber }).last();
    await expect(late).toContainText('(late)');
    await expect(late).toContainText('£10.00');
    await expect(page.getByRole('row').filter({ hasText: invoiceNumber })).toHaveCount(0);
  });

  test('a PM sees the return but cannot mark it filed', async ({ page }) => {
    const pm = roleCredentials('PM');
    skipWithout(!pm, 'No PM credentials', test.skip);
    await login(page, admin!.email, admin!.password);
    await register(page, true);
    await page.context().clearCookies();
    await login(page, pm!.email, pm!.password);
    await page.goto('/books/vat-return');
    await expect(box(page, 5)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Mark as filed' })).toHaveCount(0);
  });

  test('a Contributor is turned away', async ({ page }) => {
    const contributor = roleCredentials('CONTRIBUTOR');
    skipWithout(!contributor, 'No Contributor credentials', test.skip);
    await login(page, contributor!.email, contributor!.password);
    await page.goto('/books/vat-return');
    await expect(page).toHaveURL('/dashboard');
  });
});
