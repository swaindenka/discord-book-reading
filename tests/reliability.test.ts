import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { backupTo, restoreFrom } from '../server/backup.js';
import { parseRange } from '../server/bookfile.js';
import { Database } from '../server/db.js';
import { LocalStorage } from '../server/storage.js';
import type { ChatMessage, ReaderStat, RoomState } from '../shared/types.js';
import { emit, next, startServer, type TestServer, type TestSocket } from './helpers.js';

let server: TestServer;
afterEach(() => server.close());

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const send = (socket: TestSocket, event: string, payload: unknown) =>
  (socket as unknown as { emit: (e: string, p: unknown) => void }).emit(event, payload);

async function roomWith(name: string, file?: { name: string; data: string | Uint8Array<ArrayBuffer> }) {
  const cookie = await server.login(name);
  const { body } = await server.createRoom(cookie, 'Test room', file);
  return { cookie, roomId: body.id! };
}

describe('robustness', () => {
  it('survives malformed live events in a room without a book', async () => {
    server = await startServer();
    const { cookie, roomId } = await roomWith('Alice');
    const socket = await server.connect(cookie);
    await emit(socket, 'room:join', { roomId });
    for (const event of ['pointer', 'selection', 'reaction', 'book:pages']) {
      for (const payload of [null, undefined, 1, 'x', {}, { bookId: undefined }]) send(socket, event, payload);
    }
    for (const event of ['nav:set', 'highlight:add', 'highlight:note', 'chat:edit', 'chat:older', 'mod:action', 'room:join']) {
      expect((await emit(socket, event, null)).ok).toBe(false);
    }
    expect((await fetch(`${server.base}/healthz`)).status).toBe(200);
    // Refusing bad input is normal, not an error worth logging.
    expect(await server.db.listErrors()).toEqual([]);
  });

  it('does not keep someone online who disconnected while the room was loading', async () => {
    server = await startServer();
    const { roomId } = await roomWith('Alice', { name: 'a.txt', data: 'hello' });
    const bob = await server.login('Bob');
    await server.close({ keepData: true });
    server = await startServer({}, { dir: server.dir });

    const original = server.db.getRoom.bind(server.db);
    server.db.getRoom = async (id) => {
      await wait(150);
      return original(id);
    };
    const socket = await server.connect(bob);
    send(socket, 'room:join', { roomId });
    await wait(40);
    socket.disconnect();
    await wait(300);
    const room = await server.app.rooms.get(roomId);
    expect(room!.snapshot().members).toEqual([]);
  });

  it('counts only connected time as reading', async () => {
    server = await startServer();
    const { cookie, roomId } = await roomWith('Alice', { name: 'a.txt', data: 'hello' });
    let socket = await server.connect(cookie);
    await emit(socket, 'room:join', { roomId });
    await emit(socket, 'queue:join');
    await wait(50);
    await server.close({ keepData: true });

    server = await startServer({}, { dir: server.dir });
    const record = (await server.db.getRoom(roomId))!;
    expect(record.state.reader).toBe('dev-alice');
    // As if the server had been down for 20 hours in the middle of the turn.
    record.state.turnStartedAt! -= 20 * 3600_000;
    record.state.turnMs = 90_000;
    await server.db.saveRoom(record);
    socket = await server.connect(cookie);
    const joined = await emit<{ state: RoomState }>(socket, 'room:join', { roomId });
    if (!joined.ok) throw new Error(joined.error);
    expect(joined.state.serverTime - joined.state.reader!.since).toBeLessThan(100_000);
    await emit(socket, 'turn:finish');
    const result = await emit<{ stats: ReaderStat[] }>(socket, 'stats:get', { scope: 'book' });
    if (!result.ok) throw new Error(result.error);
    expect(result.stats[0].seconds).toBeGreaterThanOrEqual(90);
    expect(result.stats[0].seconds).toBeLessThan(100);
  });

  it('collects browser errors for admins', async () => {
    server = await startServer({ adminUserIds: ['dev-boss'] });
    const boss = await server.login('Boss');
    const alice = await server.login('Alice');
    const report = () =>
      server.fetch('/api/client-errors', alice, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'Oops 42', stack: 'at x', where: '/room/abc' }),
      });
    await report();
    await report();
    await wait(50);
    expect((await server.fetch('/api/admin/status', alice)).status).toBe(403);
    const status = (await (await server.fetch('/api/admin/status', boss)).json()) as { errors: { message: string; count: number }[] };
    expect(status.errors).toMatchObject([{ message: 'Oops 42', count: 2 }]);
  });
});

describe('book storage', () => {
  const size = 256 * 1024 * 6 + 777;
  const bytes = new Uint8Array(size).map((_, i) => (i * 31 + (i >> 8)) % 251);
  bytes.set(new TextEncoder().encode('%PDF-1.4\n'));

  it('streams parts of a book from the database before it is fully downloaded', async () => {
    server = await startServer({ storageDriver: 'database' });
    const { cookie, roomId } = await roomWith('Alice', { name: 'big.pdf', data: bytes });
    const [book] = await server.db.listBooks(roomId);
    const url = `/api/books/${book.id}/file`;
    await rm(path.join(server.dir, 'cache'), { recursive: true, force: true });

    // Make the full download crawl; a range near the end must not wait for it.
    const original = server.db.readChunks.bind(server.db);
    server.db.readChunks = async (key, from, limit) => {
      if (limit > 1) await wait(400);
      return original(key, from, limit);
    };
    const start = 256 * 1024 * 5 - 10;
    const begun = Date.now();
    const part = await server.fetch(url, cookie, { headers: { range: `bytes=${start}-${start + 99}` } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe(`bytes ${start}-${start + 99}/${size}`);
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(bytes.slice(start, start + 100));
    expect(Date.now() - begun).toBeLessThan(350);

    const all = await server.fetch(url, cookie);
    expect(all.headers.get('content-length')).toBe(String(size));
    expect(Buffer.compare(Buffer.from(await all.arrayBuffer()), Buffer.from(bytes))).toBe(0);
    // Now served from the local copy, with the same answer.
    await wait(100);
    expect(await readdir(path.join(server.dir, 'cache'))).toEqual([book.storageKey]);
    const again = await server.fetch(url, cookie, { headers: { range: 'bytes=0-8' } });
    expect(await again.text()).toBe('%PDF-1.4\n');
    expect((await server.fetch(url, cookie, { headers: { range: `bytes=${size}-` } })).status).toBe(416);
  });

  it('parses ranges', () => {
    expect(parseRange(undefined, 100)).toBeNull();
    expect(parseRange('bytes=0-9', 100)).toEqual({ start: 0, end: 9 });
    expect(parseRange('bytes=90-', 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange('bytes=-10', 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange('bytes=50-500', 100)).toEqual({ start: 50, end: 99 });
    expect(parseRange('bytes=100-', 100)).toBe('invalid');
    expect(parseRange('bytes=0-1,5-6', 100)).toBeNull();
  });

  it('enforces the storage limits', async () => {
    server = await startServer({ maxStoragePerUserMb: 1, maxStorageMb: 2 });
    const mb = (n: number) => 'x'.repeat(n * 1024 * 1024);
    const alice = await server.login('Alice');
    const { status, body } = await server.createRoom(alice, 'Too big', { name: 'a.txt', data: mb(1.5) });
    expect(status).toBe(400);
    expect(body.error).toContain('1 MB in total');
    // The half-made room is gone as well.
    expect(await server.db.countRoomsOwnedBy('dev-alice')).toBe(0);
    for (const name of ['Bob', 'Carol']) {
      expect((await server.createRoom(await server.login(name), 'Ok', { name: 'a.txt', data: mb(0.9) })).status).toBe(201);
    }
    const full = await server.createRoom(alice, 'Full', { name: 'a.txt', data: mb(0.9) });
    expect(full.body.error).toContain('run out of space');
  });

  it('refuses uploads from non-moderators without storing them', async () => {
    server = await startServer();
    const { roomId } = await roomWith('Alice');
    const bob = await server.login('Bob');
    const form = new FormData();
    form.set('file', new Blob(['x'.repeat(100_000)]), 'a.txt');
    const res = await server.fetch(`/api/rooms/${roomId}/books`, bob, { method: 'POST', body: form });
    expect(res.status).toBe(403);
    expect(await readdir(path.join(server.dir, 'tmp'))).toEqual([]);
  });

  it('removes leftovers of interrupted uploads, but only on the second look', async () => {
    server = await startServer({ storageDriver: 'database' });
    const { roomId } = await roomWith('Alice', { name: 'a.txt', data: 'keep me' });
    await server.db.writeChunks('orphan.pdf', 0, [new Uint8Array([1])]);
    expect(await server.app.housekeeping.run()).toEqual([]);
    expect(await server.app.housekeeping.run()).toEqual(['orphan.pdf']);
    expect(await server.db.chunkKeys()).toEqual([(await server.db.listBooks(roomId))[0].storageKey]);
  });

  it('backs up and restores everything', async () => {
    server = await startServer({ storageDriver: 'database' });
    const { cookie, roomId } = await roomWith('Alice', { name: 'a.txt', data: 'the whole book' });
    const socket = await server.connect(cookie);
    await emit(socket, 'room:join', { roomId });
    await emit(socket, 'chat:send', { body: 'remember me' });
    const dir = await mkdtemp(path.join(os.tmpdir(), 'rr-restore-'));
    try {
      const file = path.join(dir, 'backup.db');
      const key = (await server.db.listBooks(roomId))[0].storageKey;
      await server.app.rooms.flushAll();
      const { DatabaseStorage } = await import('../server/storage.js');
      await backupTo(server.db, file, new DatabaseStorage(server.db, path.join(dir, 'cache')));

      // Restored onto a server that keeps books on disk instead.
      const db = await Database.open(`file:${path.join(dir, 'new.db')}`);
      const storage = new LocalStorage(path.join(dir, 'books'));
      await restoreFrom(file, db, storage);
      expect((await db.getRoom(roomId))!.name).toBe('Test room');
      expect((await db.recentMessages(roomId, 50)).map((m) => m.body)).toContain('remember me');
      const { readFile } = await import('node:fs/promises');
      expect(await readFile(await storage.localPath(key), 'utf8')).toBe('the whole book');
      await expect(restoreFrom(file, db, storage)).rejects.toThrow('already has rooms');
      await db.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps the local cache under its limit', async () => {
    server = await startServer();
    const { DatabaseStorage } = await import('../server/storage.js');
    const cache = path.join(server.dir, 'small-cache');
    const storage = new DatabaseStorage(server.db, cache, 250);
    for (const name of ['a.txt', 'b.txt', 'c.txt']) {
      const file = path.join(server.dir, `upload-${name}`);
      await writeFile(file, 'x'.repeat(100));
      await storage.save(name, file);
      await wait(15);
    }
    expect((await readdir(cache)).sort()).toEqual(['b.txt', 'c.txt']);
    // Still readable: it comes back from the database.
    expect(await storage.localPath('a.txt')).toContain('a.txt');
  });
});

describe('chat', () => {
  it('supports replies, edits and older messages', async () => {
    server = await startServer();
    const { cookie, roomId } = await roomWith('Alice');
    const alice = await server.connect(cookie);
    const bob = await server.connect(await server.login('Bob'));
    await emit(alice, 'room:join', { roomId });
    await emit(bob, 'room:join', { roomId });

    const first = next<ChatMessage>(bob, 'chat:message', (m) => m.body === 'one');
    await emit(alice, 'chat:send', { body: 'one' });
    const { id } = await first;
    const reply = next<ChatMessage>(alice, 'chat:message', (m) => m.body === 'two');
    await emit(bob, 'chat:send', { body: 'two', replyTo: id });
    expect((await reply).replyTo).toEqual({ id, authorName: 'Alice', excerpt: 'one' });

    expect(await emit(bob, 'chat:edit', { messageId: id, body: 'hacked' })).toMatchObject({ ok: false });
    const edited = next<{ id: string; body: string }>(bob, 'chat:edited');
    expect(await emit(alice, 'chat:edit', { messageId: id, body: 'uno' })).toMatchObject({ ok: true });
    expect(await edited).toMatchObject({ id, body: 'uno' });
    const stored = (await server.db.recentMessages(roomId, 10)).at(-1)!;
    expect(stored.replyTo).toEqual({ id, authorName: 'Alice', excerpt: 'uno' });

    // A deleted message leaves no trace of its text in replies.
    await emit(alice, 'chat:delete', { messageId: id });
    expect((await server.db.recentMessages(roomId, 10)).at(-1)!.replyTo).toEqual({ id, authorName: null, excerpt: '' });

    for (let i = 0; i < 130; i++) {
      await server.db.addMessage(roomId, { ...stored, id: `m${i}`, body: `bulk ${i}`, createdAt: stored.createdAt + 1 + (i >> 1), replyTo: null });
    }
    const older = await emit<{ messages: ChatMessage[]; more: boolean }>(bob, 'chat:older', { before: 'm120' });
    if (!older.ok) throw new Error(older.error);
    expect(older.messages).toHaveLength(100);
    expect(older.messages[0].body).toBe('bulk 20');
    expect(older.messages.at(-1)!.body).toBe('bulk 119');
    expect(older.more).toBe(true);
  });
});
