import { test, expect } from '@playwright/test';

test.describe('Navigation', () => {
  test('unauthenticated user sees login page', async ({ page }) => {
    await page.goto('/dashboard');
    await expect(page).toHaveURL('/login');
  });

  test('login page has correct elements', async ({ page }) => {
    await page.goto('/login');
    await expect(page.locator('#email')).toBeVisible();
    await expect(page.locator('#password')).toBeVisible();
    await expect(page.locator('button[type="submit"]')).toBeVisible();
    await expect(page.getByText('Smartvie')).toBeVisible();
  });
});
