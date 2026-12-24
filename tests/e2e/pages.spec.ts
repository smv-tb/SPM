import { test, expect } from '@playwright/test';

const protectedRoutes = [
  '/dashboard',
  '/milestones',
  '/tasks',
  '/gantt',
  '/funding',
  '/resources',
  '/living-labs',
  '/reports',
  '/settings',
];

test.describe('Page Auth Redirects', () => {
  for (const route of protectedRoutes) {
    test(`unauthenticated user is redirected to login from ${route}`, async ({ page }) => {
      await page.goto(route);
      await expect(page).toHaveURL('/login');
    });
  }
});
