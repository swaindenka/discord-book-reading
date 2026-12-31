import { expect, test as base, type Browser, type BrowserContextOptions, type Page } from '@playwright/test';
import type { TestBook } from './books';

let counter = 0;

export const test = base.extend<{ person: (name: string, options?: BrowserContextOptions) => Promise<Page> }>({
  /** Opens a separate browser for each person and fails the test if their page crashes. */
  person: async ({ browser, baseURL }, use, info) => {
    const problems: string[] = [];
    const open: Awaited<ReturnType<Browser['newContext']>>[] = [];
    await use(async (name, options = {}) => {
      const context = await browser.newContext({ baseURL, viewport: { width: 1280, height: 800 }, permissions: ['clipboard-read', 'clipboard-write'], ...options });
      open.push(context);
      const res = await context.request.post('/auth/dev', { headers: { 'x-requested-with': 'reading-room' }, data: { name } });
      expect(res.ok()).toBe(true);
      const page = await context.newPage();
      page.on('pageerror', (err) => problems.push(`${name}: ${err.message}`));
      page.on('dialog', (dialog) => void dialog.accept());
      return page;
    });
    await Promise.all(open.map((c) => c.close()));
    if (info.status === info.expectedStatus) expect(problems).toEqual([]);
  },
});

/** Names have to be unique: all tests share one server. */
export const unique = (name: string) => `${name} ${process.pid % 10000}${counter++}`;

export async function createRoom(page: Page, name: string, file?: TestBook, { isPrivate = false } = {}) {
  await page.goto('/');
  await page.getByRole('button', { name: /new room|create.*room/i }).first().click();
  const dialog = page.getByRole('dialog');
  if (file) {
    await dialog.locator('input[type=file]').setInputFiles(file);
    await expect(dialog.getByText('click to change')).toBeVisible();
  }
  await dialog.getByLabel('Room name').fill(name);
  if (isPrivate) await dialog.getByText('Private room').click();
  await dialog.getByRole('button', { name: /^create/i }).click();
  await page.waitForURL(/\/room\//);
  return page.url();
}

export const tab = (page: Page, name: string) => page.getByRole('tab', { name: new RegExp(`^${name}`) }).click();

/** The text inside the EPUB's frame. */
export const epubPage = (page: Page) => page.frameLocator('.epub-host iframe').first();

export { expect };
