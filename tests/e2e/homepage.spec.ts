import { test, expect } from '@playwright/test';

test.describe('Homepage', () => {
  test('should load the homepage successfully', async ({ page }) => {
    // Navigate to the base URL
    await page.goto('/');

    // Check if the page title or a key element is present
    // Adjust the selector based on your actual homepage content
    await expect(page).toHaveTitle(/.*SmartVie.*/i);
  });
});