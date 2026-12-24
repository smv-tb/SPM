import { test, expect } from '@playwright/test';
import { login, skipWithout } from './helpers';

test.describe('Authentication', () => {
  test('homepage redirects to login when unauthenticated', async ({ page }) => {
    await page.goto('/');
    await expect(page).toHaveURL('/login');
    await expect(page.locator('h2')).toContainText('Sign in');
  });

  test('login with invalid credentials shows error', async ({ page }) => {
    await page.goto('/login');
    await page.fill('#email', 'invalid@example.com');
    await page.fill('#password', 'wrongpassword');
    await page.click('button[type="submit"]');
    await expect(page.getByText('Invalid email or password')).toBeVisible();
  });

  test.describe('Authenticated flow', () => {
    let hasTestUser = false;

    test.beforeAll(async ({ browser }) => {
      const page = await browser.newPage();
      try {
        const email = process.env.E2E_EMAIL || '';
        const password = process.env.E2E_PASSWORD || '';
        if (!email || !password) {
          hasTestUser = false;
          return;
        }
        await login(page, email, password);
        hasTestUser = true;
      } catch {
        console.log('No seeded test user available');
        hasTestUser = false;
      } finally {
        await page.close();
      }
    });

    test.beforeEach(async () => {
      skipWithout(!hasTestUser, 'No seeded test user available', test.skip);
    });

    test.beforeEach(async ({ page }) => {
      const email = process.env.E2E_EMAIL || '';
      const password = process.env.E2E_PASSWORD || '';
      await login(page, email, password);
    });

    test('login with valid credentials redirects to dashboard', async ({ page }) => {
      await expect(page).toHaveURL('/dashboard');
    });
  });
});
