import { text } from './books';
import { createRoom, expect, tab, test, unique } from './helpers';

test('people follow the reader and take turns', async ({ person }) => {
  const alice = await person(unique('Alice'));
  const bobName = unique('Bob');
  const bob = await person(bobName);
  const url = await createRoom(alice, 'Turns', text());
  await bob.goto(url);
  await expect(bob.getByText('Chapter 1: The Harbour')).toBeVisible();

  await alice.getByRole('button', { name: 'Join queue' }).click();
  await alice.getByRole('button', { name: 'Next page' }).click();
  await expect(alice.getByLabel('Page number')).toHaveValue('2');
  await expect(bob.getByLabel('Page number')).toHaveValue('2');

  // Bob looks around on his own and comes back.
  await bob.getByRole('button', { name: 'Next page' }).click();
  await expect(bob.getByText('Browsing on your own')).toBeVisible();
  await expect(alice.getByLabel('Page number')).toHaveValue('2');
  await bob.getByRole('button', { name: /^Back to/ }).first().click();
  await expect(bob.getByLabel('Page number')).toHaveValue('2');

  await bob.getByRole('button', { name: 'Join queue' }).click();
  await alice.getByRole('button', { name: 'Finish turn' }).click();
  await expect(bob.getByText('Your turn to read', { exact: true })).toBeVisible();
  await expect(alice.getByText(`${bobName} is reading`)).toBeVisible();
});

test('chat keeps drafts, counts only new messages, and supports replies and edits', async ({ person }) => {
  const alice = await person(unique('Alice'));
  const bob = await person(unique('Bob'));
  const url = await createRoom(alice, 'Chat');
  await tab(alice, 'Chat');
  const input = (p: typeof alice) => p.getByLabel('Chat message');
  await input(alice).fill('First message');
  await input(alice).press('Enter');
  // Typing on while a message is being sent doesn't lose anything.
  await input(alice).fill('Typed quickly');
  await input(alice).press('Enter');
  await expect(alice.locator('.chat-body')).toHaveText(['First message', 'Typed quickly']);

  await bob.goto(url);
  await expect(bob.getByRole('tab', { name: /^Queue/ })).toBeVisible();
  // Old messages aren't unread for someone who just arrived …
  await expect(bob.getByRole('tab', { name: /^Chat/ }).locator('.badge')).toHaveCount(0);
  // … but new ones are, also after a reload.
  await input(alice).fill('Second message');
  await input(alice).press('Enter');
  await expect(bob.getByRole('tab', { name: /^Chat/ }).locator('.badge')).toHaveText('1');
  await bob.reload();
  await expect(bob.getByRole('tab', { name: /^Chat/ }).locator('.badge')).toHaveText('1');
  await tab(bob, 'Chat');
  await expect(bob.getByRole('tab', { name: /^Chat/ }).locator('.badge')).toHaveCount(0);

  await input(bob).fill('half-written');
  await tab(bob, 'Library');
  await tab(bob, 'Chat');
  await expect(input(bob)).toHaveValue('half-written');

  await bob.locator('.chat-body', { hasText: 'First message' }).hover();
  await bob.locator('.chat-message', { hasText: 'First message' }).getByRole('button', { name: /^Reply/ }).click();
  await input(bob).fill('An answer');
  await input(bob).press('Enter');
  await expect(alice.locator('.chat-quote')).toContainText('First message');

  // Arrow up edits your last message.
  await input(bob).press('ArrowUp');
  await bob.getByLabel('Edit message', { exact: true }).fill('A better answer');
  await bob.getByLabel('Edit message', { exact: true }).press('Enter');
  await expect(alice.locator('.chat-body', { hasText: 'A better answer' })).toBeVisible();
  await expect(alice.getByText('(edited)')).toBeVisible();
});

test('private rooms open only with the invite link', async ({ person }) => {
  const alice = await person(unique('Alice'));
  const bob = await person(unique('Bob'));
  const name = unique('Secret club');
  const url = await createRoom(alice, name, undefined, { isPrivate: true });
  await expect(alice.getByRole('heading', { name })).toBeVisible();

  await bob.goto('/');
  await expect(bob.getByRole('button', { name: /room/i }).first()).toBeVisible();
  await expect(bob.getByText(name)).toHaveCount(0);
  await bob.goto(url);
  await expect(bob.getByRole('heading', { name: 'This room is private' })).toBeVisible();

  await alice.getByRole('button', { name: 'Copy invite link' }).first().click();
  await expect(alice.getByText('Invite link copied')).toBeVisible();
  const invite = await alice.evaluate(() => navigator.clipboard.readText());
  expect(invite).toContain('?invite=');
  await bob.goto(invite);
  await expect(bob.getByRole('heading', { name })).toBeVisible();
  // The secret doesn't stay in the address bar.
  await expect(bob).toHaveURL(url);
  await expect(bob.getByRole('button', { name: 'Copy invite link' })).toHaveCount(0);
});

test('moderators plan chapters and everyone sees the schedule', async ({ person }) => {
  const alice = await person(unique('Alice'));
  const bob = await person(unique('Bob'));
  const url = await createRoom(alice, 'Plan', text());
  await bob.goto(url);
  await tab(alice, 'Library');
  await tab(bob, 'Library');
  await alice.getByRole('button', { name: "From the book's chapters" }).click();
  await alice.getByRole('button', { name: 'Add to schedule' }).click();
  await expect(bob.locator('.plan-item')).toHaveCount(3);
  await alice.getByRole('checkbox', { name: /The Harbour/ }).click();
  await expect(bob.locator('.plan-item.done')).toHaveCount(1);
  const download = bob.waitForEvent('download');
  await bob.getByRole('button', { name: 'Calendar' }).click();
  expect((await download).suggestedFilename()).toBe('reading-schedule.ics');
});

test('dialogs and menus work with the keyboard alone', async ({ person }) => {
  const alice = await person(unique('Alice'));
  await alice.goto('/');
  const opener = alice.getByRole('button', { name: /new room|create.*room/i }).first();
  await opener.focus();
  await alice.keyboard.press('Enter');
  const inside = () => alice.evaluate(() => Boolean(document.activeElement?.closest('[role=dialog]')));
  await expect(alice.getByRole('dialog')).toBeVisible();
  for (let i = 0; i < 15; i++) {
    expect(await inside()).toBe(true);
    await alice.keyboard.press('Tab');
  }
  await alice.keyboard.press('Shift+Tab');
  expect(await inside()).toBe(true);
  await alice.keyboard.press('Escape');
  await expect(alice.getByRole('dialog')).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test('site admins see storage and can download a backup', async ({ person }) => {
  const admin = await person('Site Admin');
  await admin.goto('/');
  await admin.locator('.app-header, header').getByRole('button').last().click();
  await admin.getByText('Site administration').click();
  await expect(admin.getByText(/used/)).toBeVisible();
  const download = admin.waitForEvent('download');
  await admin.getByRole('link', { name: 'Download backup' }).click();
  expect((await download).suggestedFilename()).toMatch(/\.db$/);
});
