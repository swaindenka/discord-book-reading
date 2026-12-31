import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { expect, test } from '@playwright/test';

// Plays Discord's part: the frame around the Activity (postMessage protocol) and the OAuth API.
// It checks our side of the conversation; only the real Discord app can check the rest.

const PORT = 4174;
const API_PORT = 4175;
let site: ChildProcess;
let discord: Server;

test.describe.configure({ mode: 'default' });
// The stand-in for discord.com frames a site on this computer, which Chromium otherwise asks about.
test.use({ permissions: ['local-network-access'] });

test.beforeAll(async () => {
  discord = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/oauth2/token') {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const form = new URLSearchParams(body);
        // Codes from inside an Activity come without a redirect address.
        const ok = form.get('code') === 'activity-code' && !form.has('redirect_uri');
        res.statusCode = ok ? 200 : 400;
        res.end(JSON.stringify(ok ? { access_token: 't', token_type: 'Bearer' } : { error: 'invalid_grant' }));
      });
    } else if (req.url === '/users/@me') res.end(JSON.stringify({ id: '123456789012345678', username: 'ada', global_name: 'Ada', avatar: null }));
    else res.end('{}');
  }).listen(API_PORT);
  site = spawn(process.execPath, ['e2e/server.mjs'], {
    stdio: 'inherit',
    env: {
      ...process.env,
      PORT: String(PORT),
      E2E_SETTINGS: JSON.stringify({
        DEV_LOGIN: 'false',
        DISCORD_CLIENT_ID: '1111',
        DISCORD_CLIENT_SECRET: 'secret',
        DISCORD_ACTIVITY: 'true',
        DISCORD_API_BASE: `http://localhost:${API_PORT}`,
      }),
    },
  });
  await expect(async () => expect((await fetch(`http://localhost:${PORT}/healthz`)).ok).toBe(true)).toPass({ timeout: 20_000 });
});

test.afterAll(() => {
  site?.kill();
  discord?.close();
});

const launch = 'frame_id=f1&instance_id=i1&platform=desktop&guild_id=1&channel_id=2';
const frame = `<!doctype html><iframe id="app" style="width:1200px;height:700px" src="http://localhost:${PORT}/?${launch}"></iframe><script>
  window.commands = [];
  const reply = (data) => app.contentWindow.postMessage([1, data], '*');
  window.addEventListener('message', ({ data }) => {
    if (!Array.isArray(data)) return;
    const [op, message] = data;
    if (op === 0) reply({ cmd: 'DISPATCH', evt: 'READY', nonce: null, data: { v: 1, config: { cdn_host: 'cdn', api_endpoint: 'api', environment: 'production' }, user: { id: '1', username: 'ada', discriminator: '0' } } });
    if (op !== 1) return;
    window.commands.push(message);
    const answer = { AUTHORIZE: { code: 'activity-code' }, OPEN_EXTERNAL_LINK: { opened: true } }[message.cmd] ?? {};
    reply({ cmd: message.cmd, evt: null, nonce: message.nonce, data: answer });
  });
</script>`;

test('signs in by itself inside Discord and stays signed in', async ({ page }) => {
  await page.route('https://discord.com/**', (route) => route.fulfill({ contentType: 'text/html', body: frame }));
  await page.goto('https://discord.com/channels/1/2');
  const app = page.frameLocator('#app');
  await expect(app.getByRole('heading', { name: /Welcome back, Ada/ })).toBeVisible();

  // Rooms work over the live connection, too.
  await app.getByRole('button', { name: /new room/i }).first().click();
  await app.getByLabel('Room name').fill('Inside Discord');
  await app.getByRole('button', { name: 'Create room' }).click();
  await expect(app.getByRole('button', { name: 'Join queue' })).toBeVisible();
  await app.getByRole('button', { name: 'Join queue' }).click();

  // Links open in the person's own browser.
  await app.getByRole('tab', { name: /^Chat/ }).click();
  await app.getByLabel('Chat message').fill('see https://example.com/page');
  await app.getByLabel('Chat message').press('Enter');
  await app.getByRole('link', { name: 'https://example.com/page' }).click();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { commands: { cmd: string; args: { url?: string } }[] }).commands.at(-1)))
    .toMatchObject({ cmd: 'OPEN_EXTERNAL_LINK', args: { url: 'https://example.com/page' } });

  // The second visit doesn't ask Discord again.
  await page.reload();
  await expect(app.getByRole('heading', { name: /Welcome back, Ada/ })).toBeVisible();
  const asked = await page.evaluate(() => (window as unknown as { commands: { cmd: string }[] }).commands.map((c) => c.cmd));
  expect(asked).not.toContain('AUTHORIZE');
});

test('other sites cannot put the page in a frame', async ({ page }) => {
  await page.route('https://evil.example/**', (route) => route.fulfill({ contentType: 'text/html', body: frame }));
  const refused = page.waitForEvent('console', (message) => message.text().includes('frame-ancestors'));
  await page.goto('https://evil.example/');
  await refused;
  await expect(page.frameLocator('#app').getByText('Reading Room')).toHaveCount(0);
});
