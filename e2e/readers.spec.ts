import { devices } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { epub, mobi, pdf, text } from './books';
import { createRoom, epubPage, expect, tab, test, unique } from './helpers';

type Person = Awaited<ReturnType<Parameters<Parameters<typeof test>[2]>[0]['person']>>;

async function search(page: Person, words: string) {
  await page.getByRole('button', { name: 'Search in this book' }).click();
  await page.getByRole('searchbox').fill(words);
  await page.getByRole('searchbox').press('Enter');
}

test('EPUB: contents, search, bookmarks and following', async ({ person }) => {
  const alice = await person(unique('Alice'));
  const bob = await person(unique('Bob'));
  const url = await createRoom(alice, 'EPUB', await epub());
  await bob.goto(url);
  await expect(epubPage(alice).getByRole('heading', { name: 'The Harbour' })).toBeVisible();
  await expect(epubPage(bob).getByRole('heading', { name: 'The Harbour' })).toBeVisible();

  // Accents, curly quotes and capitals don't matter.
  await search(alice, "KEEPER'S CAFE");
  const result = alice.locator('.search-menu .hl-item');
  await expect(result).toHaveCount(1);
  await expect(result).toContainText('The Lighthouse');
  await result.click();
  // Alice leads the page, so Bob arrives there too.
  await expect(epubPage(alice).getByText('a zebra looked out')).toBeInViewport();
  await expect(epubPage(bob).getByText('a zebra looked out')).toBeInViewport();
  await expect(alice.locator('.rr-found')).not.toHaveCount(0);

  await alice.getByRole('button', { name: /^Your bookmarks/ }).click();
  await alice.getByRole('button', { name: 'Bookmark this page' }).click();
  await expect(alice.locator('.hl-menu')).toContainText('The Lighthouse');
  await alice.keyboard.press('Escape');
  await alice.getByRole('button', { name: 'Contents' }).click();
  await alice.getByRole('button', { name: 'The Harbour' }).click();
  await expect(epubPage(alice).getByRole('heading', { name: 'The Harbour' })).toBeInViewport();
  await alice.getByRole('button', { name: /^Your bookmarks/ }).click();
  await alice.locator('.hl-menu .hl-item-main').click();
  await expect(epubPage(alice).getByText('a zebra looked out')).toBeInViewport();
  // Bookmarks are private.
  await bob.getByRole('button', { name: /^Your bookmarks/ }).click();
  await expect(bob.locator('.hl-menu .hl-item')).toHaveCount(0);
});

test('PDF: search marks the words on the right page', async ({ person }) => {
  const alice = await person(unique('Alice'));
  await createRoom(alice, 'PDF', pdf());
  await expect(alice.getByText('Line 1 about the calm sea')).toBeVisible();
  await search(alice, 'zebra');
  await alice.locator('.search-menu .hl-item').click();
  await expect(alice.getByLabel('Page number')).toHaveValue('3');
  await expect(alice.locator('.found-box')).toHaveCount(1);
  await expect(alice.locator('.found-box')).toBeInViewport();
  const mark = (await alice.locator('.found-box').boundingBox())!;
  const line = (await alice.locator('.textLayer span', { hasText: 'zebra' }).boundingBox())!;
  expect(Math.abs(mark.y - line.y)).toBeLessThan(6);
  expect(mark.width).toBeLessThan(line.width / 3);

  await search(alice, 'calm sea');
  await expect(alice.locator('.search-status')).toContainText('89 results');
});

test('text: highlights carry notes and can be exported', async ({ person }) => {
  const alice = await person(unique('Alice'));
  const bob = await person(unique('Bob'));
  const url = await createRoom(alice, 'Text', text());
  await bob.goto(url);
  await expect(bob.getByText('Chapter 1: The Harbour')).toBeVisible();
  const paragraph = alice.getByText('Paragraph 2 of chapter 1.');
  await paragraph.click({ clickCount: 3, position: { x: 60, y: 10 } });
  await alice.getByRole('button', { name: 'Highlight in green' }).click();
  await expect(bob.getByRole('button', { name: 'Highlights (1)' })).toBeVisible();

  await alice.getByText('Paragraph 2 of chapter 1.').click({ position: { x: 60, y: 10 } });
  await alice.getByRole('button', { name: 'Add a note for everyone' }).click();
  await alice.getByLabel('Note for everyone').fill('Compare with the last chapter');
  await alice.getByRole('button', { name: 'Save note' }).click();

  // Listeners can read the note but not change it.
  await bob.getByText('Paragraph 2 of chapter 1.').click({ position: { x: 60, y: 10 } });
  await expect(bob.getByRole('dialog', { name: 'Highlight' })).toContainText('Compare with the last chapter');
  await expect(bob.getByRole('button', { name: /remove highlight|edit note/i })).toHaveCount(0);
  await bob.keyboard.press('Escape');
  await bob.getByRole('button', { name: 'Highlights (1)' }).click();
  const download = bob.waitForEvent('download');
  await bob.getByRole('button', { name: 'Export' }).click();
  const markdown = await readFile(await (await download).path(), 'utf8');
  expect(markdown).toContain('> Paragraph 2 of chapter 1.');
  expect(markdown).toContain('Compare with the last chapter');

  // Selecting text also offers a personal bookmark with the quote.
  await bob.keyboard.press('Escape');
  await bob.getByText('Paragraph 3 of chapter 1.').click({ clickCount: 3, position: { x: 60, y: 10 } });
  await bob.getByRole('button', { name: 'Save to my bookmarks' }).click();
  await bob.getByRole('button', { name: 'Your bookmarks (1)' }).click();
  await expect(bob.locator('.hl-menu')).toContainText('Paragraph 3 of chapter 1.');
});

test('Kindle books are converted while uploading', async ({ person }) => {
  const alice = await person(unique('Alice'));
  await createRoom(alice, 'Kindle', mobi());
  await expect(epubPage(alice).getByRole('heading', { name: 'The Harbour' })).toBeVisible();
  await tab(alice, 'Library');
  await expect(alice.locator('.book-row')).toContainText('Sea Story');
  await expect(alice.locator('.book-row')).toContainText('Ada Writer');
  await search(alice, 'zebra');
  await alice.locator('.search-menu .hl-item').click();
  await expect(epubPage(alice).getByText('a zebra looked out')).toBeInViewport();
});

test('phone: everything fits and pages turn', async ({ person }) => {
  const { defaultBrowserType: _, ...iphone } = devices['iPhone 13'];
  const alice = await person(unique('Alice'), iphone);
  await createRoom(alice, 'Phone', text());
  await expect(alice.getByText('Chapter 1: The Harbour')).toBeVisible();
  await alice.getByRole('button', { name: 'Next page' }).tap();
  await expect(alice.getByLabel('Page number')).toHaveValue('2');
  const fits = () => alice.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  expect(await fits()).toBe(true);
  await alice.getByRole('button', { name: 'Search in this book' }).tap();
  const menu = (await alice.locator('.search-menu').boundingBox())!;
  expect(menu.x).toBeGreaterThanOrEqual(0);
  expect(menu.x + menu.width).toBeLessThanOrEqual(390);
  await alice.getByRole('searchbox').fill('zebra');
  await alice.getByRole('button', { name: 'Search', exact: true }).tap();
  await alice.locator('.search-menu .hl-item').tap();
  await expect(alice.getByText('a zebra looked out')).toBeInViewport();
  expect(await fits()).toBe(true);
});
