import { test, expect } from '@playwright/test';
import { login, getTestCredentials, skipWithout } from './helpers';

let hasUser = false;
let email = '';
let password = '';

test.describe('Dashboard', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async ({ browser }) => {
    const creds = getTestCredentials();
    if (!creds) return;
    email = creds.email;
    password = creds.password;

    const page = await browser.newPage();
    try {
      await login(page, email, password);
      hasUser = true;
    } catch {
      hasUser = false;
    } finally {
      await page.close();
    }
  });

  test('shows Project Dashboard heading and KPI cards', async ({ page }) => {
    skipWithout(!hasUser, 'No seeded test user available', test.skip);
    await login(page, email, password);

    await expect(page.getByRole('heading', { name: 'Project Dashboard' })).toBeVisible();
    await expect(page.getByText('Overall Progress')).toBeVisible();
    await expect(page.getByText('Project Budget')).toBeVisible();
    await expect(page.getByText('Verified Funding')).toBeVisible();
    await expect(page.getByText('Budget by Milestone')).toBeVisible();
    await expect(page.getByText('Milestone Progress')).toBeVisible();
  });
});
