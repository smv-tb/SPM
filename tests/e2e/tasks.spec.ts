import { test, expect } from '@playwright/test';
import { login, getTestCredentials, skipWithout } from './helpers';

let hasUser = false;
let email = '';
let password = '';

test.describe('Task modal & completion behavior', () => {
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

  test('% Done auto-derives from Status with no manual entry', async ({ page }) => {
    skipWithout(!hasUser, 'No seeded test user available', test.skip);
    await login(page, email, password);
    await page.goto('/tasks');

    await page.getByRole('button', { name: 'New Task' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();

    const statusSelect = dialog.getByTestId('task-status-select');
    const percentDisplay = dialog.getByTestId('percent-done-display');

    // Read-only display, not an editable input
    expect(await percentDisplay.evaluate(el => el.tagName)).toBe('DIV');

    await statusSelect.selectOption('BACKLOG');
    await expect(percentDisplay).toHaveText('0%');

    await statusSelect.selectOption('IN_PROGRESS');
    await expect(percentDisplay).toHaveText('50%');

    await statusSelect.selectOption('DONE');
    await expect(percentDisplay).toHaveText('100%');

    // Blocked/On Hold/Overdue freeze the last computed value
    await statusSelect.selectOption('BLOCKED');
    await expect(percentDisplay).toHaveText('100%');

    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).not.toBeVisible();
  });

  test('a completed task stops showing a day countdown', async ({ page }) => {
    skipWithout(!hasUser, 'No seeded test user available', test.skip);
    await login(page, email, password);
    await page.goto('/tasks');

    const title = `E2E Completion Check ${Date.now()}`;

    await page.getByRole('button', { name: 'New Task' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByTestId('task-title-input').fill(title);
    await dialog.getByTestId('task-status-select').selectOption('DONE');
    await expect(dialog.getByTestId('percent-done-display')).toHaveText('100%');
    await page.getByRole('button', { name: 'Create Task' }).click();
    await expect(dialog).not.toBeVisible();

    const row = page.getByRole('row', { name: new RegExp(title) });
    await expect(row).toBeVisible();
    await expect(row).toContainText('Done');
    await expect(row).not.toContainText('d over');

    // Cleanup: delete the task this test created
    page.once('dialog', d => d.accept());
    await row.getByTitle('Delete task').click();
    await expect(row).not.toBeVisible();
  });
});
