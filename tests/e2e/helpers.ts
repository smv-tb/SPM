import type { Page } from '@playwright/test';

export async function login(page: Page, email: string, password: string) {
  await page.goto('/login');
  await page.fill('#email', email);
  await page.fill('#password', password);
  await page.click('button[type="submit"]');
  await page.waitForURL('/dashboard', { timeout: 10000 });
}

export function getTestCredentials(): { email: string; password: string } | null {
  const email = process.env.E2E_EMAIL;
  const password = process.env.E2E_PASSWORD;
  if (!email || !password) return null;
  return { email, password };
}

/**
 * Skip a test that needs credentials the environment does not have. With
 * `E2E_STRICT=1` a missing credential fails instead, so a run that was meant
 * to cover those tests cannot pass by silently skipping them.
 */
export function skipWithout(missing: boolean, reason: string, skip: (cond: boolean, reason: string) => void) {
  if (missing && process.env.E2E_STRICT === '1') throw new Error(`E2E_STRICT: ${reason}`);
  skip(missing, reason);
}
