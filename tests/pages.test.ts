import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { get } from 'node:http';
import { SESSION_COOKIE, Signer } from '../server/auth.js';
import { emit, startServer, type TestServer } from './helpers.js';

let server: TestServer;
let clientDir: string;
beforeAll(async () => {
  clientDir = await mkdtemp(path.join(os.tmpdir(), 'rr-client-'));
  await writeFile(path.join(clientDir, 'index.html'), await readFile('client/index.html'));
  await writeFile(path.join(clientDir, 'sw.js'), '//');
  await mkdir(path.join(clientDir, 'assets'));
  await writeFile(path.join(clientDir, 'assets', 'index-abc123.js'), 'console.log("hello");\n'.repeat(500));
});
afterAll(() => rm(clientDir, { recursive: true, force: true }));
afterEach(() => server.close());

const page = async (url: string) => (await fetch(server.base + url, { headers: { accept: 'text/html' }, redirect: 'manual' })).text();

describe('pages', () => {
  it('describes public rooms in link previews and keeps private ones secret', async () => {
    server = await startServer({ clientDir });
    const alice = await server.login('Alice');
    const { body } = await server.createRoom(alice, 'Tea & "Tomes" <3', { name: 'Dune - Frank Herbert.txt', data: 'x' });
    const url = `/room/${body.id}`;
    const html = await page(url);
    expect(html).toContain('<meta property="og:title" content="Tea &amp; &quot;Tomes&quot; &lt;3" />');
    expect(html).toMatch(/og:description" content="Reading “Dune/);
    expect(html).not.toContain('<3');

    const socket = await server.connect(alice);
    await emit(socket, 'room:join', { roomId: body.id! });
    await emit(socket, 'mod:action', { type: 'settings', settings: { private: true } });
    const secret = await page(url);
    expect(secret).toContain('Private reading room');
    expect(secret).not.toMatch(/Tea|Dune/);
    expect(await page('/room/nope1234')).toContain('og:title" content="Reading Room"');
  });

  it('compresses app files and serves what installing needs', async () => {
    server = await startServer({ clientDir });
    const res = await new Promise<{ encoding?: string; body: Buffer }>((resolve, reject) =>
      get(`${server.base}/assets/index-abc123.js`, { headers: { 'accept-encoding': 'gzip' } }, (r) => {
        const chunks: Buffer[] = [];
        r.on('data', (c) => chunks.push(c)).on('end', () => resolve({ encoding: r.headers['content-encoding'], body: Buffer.concat(chunks) }));
      }).on('error', reject),
    );
    expect(res.encoding).toBe('gzip');
    expect(gunzipSync(res.body).length).toBe(22 * 500);
    expect((await fetch(`${server.base}/sw.js`)).headers.get('cache-control')).toBe('no-cache');
    expect(await (await fetch(`${server.base}/manifest.webmanifest`)).json()).toMatchObject({ display: 'standalone', start_url: '/' });
  });

  it('may be framed by Discord only when the Activity is on', async () => {
    server = await startServer({ clientDir });
    let res = await fetch(server.base);
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'self';");
    expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    await server.close();
    server = await startServer({ clientDir, discord: { enabled: true, activity: true } });
    res = await fetch(server.base);
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'self' https://discord.com https://*.discord.com https://*.discordsays.com;");
    expect(res.headers.get('x-frame-options')).toBeNull();
  });

  it('confirms Discord membership again after a while', async () => {
    server = await startServer({ clientDir, discord: { enabled: true, guildIds: ['1'], recheckHours: 72, clientId: 'x', clientSecret: 'y' } });
    const id = '123456789012345678';
    await server.loginAs(id, 'Ada');
    const cookie = (hoursAgo: number) =>
      `${SESSION_COOKIE}=${new Signer('test-secret').sign({ uid: id, v: 0, iat: Date.now() - hoursAgo * 3600_000 }, 3600)}`;
    const me = async (c: string) => ((await (await server.fetch('/api/me', c)).json()) as { user: unknown }).user;
    expect(await me(cookie(1))).toMatchObject({ id });
    expect(await me(cookie(80))).toBeNull();
    const visit = await fetch(`${server.base}/room/abcd1234?invite=k`, { headers: { cookie: cookie(80), accept: 'text/html' }, redirect: 'manual' });
    expect(visit.status).toBe(302);
    expect(visit.headers.get('location')).toBe(`/auth/discord?returnTo=${encodeURIComponent('/room/abcd1234?invite=k')}`);
    // The sign-in page itself is never redirected, so a refusal can be shown.
    expect((await fetch(`${server.base}/login?error=not_member`, { headers: { cookie: cookie(80), accept: 'text/html' }, redirect: 'manual' })).status).toBe(200);
  });
});
