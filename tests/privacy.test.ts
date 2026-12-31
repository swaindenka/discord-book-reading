import { afterEach, describe, expect, it } from 'vitest';
import type { Attendance, BookHighlight, Bookmark, ModAction, RoomState, RoomSummary } from '../shared/types.js';
import { emit, next, startServer, type TestServer, type TestSocket } from './helpers.js';

let server: TestServer;
afterEach(() => server.close());

const act = (socket: TestSocket, action: ModAction) => emit(socket, 'mod:action', action);
const json = (body: unknown, method = 'POST') => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const state = (socket: TestSocket, test: (s: RoomState) => boolean) => next<RoomState>(socket, 'room:state', test);

async function setup() {
  server = await startServer({ adminUserIds: ['dev-boss'] });
  const alice = await server.login('Alice');
  const bob = await server.login('Bob');
  const { body } = await server.createRoom(alice, 'Secret club', { name: 'Dune - Frank Herbert.txt', data: 'spice' });
  const roomId = body.id!;
  const a = await server.connect(alice);
  await emit(a, 'room:join', { roomId });
  const [book] = await server.db.listBooks(roomId);
  return { alice, bob, a, roomId, book };
}

const listed = async (cookie: string) =>
  ((await (await server.fetch('/api/rooms', cookie)).json()) as { rooms: RoomSummary[] }).rooms.map((r) => r.name);

describe('private rooms', () => {
  it('are hidden and closed without the invite link', async () => {
    const { alice, bob, a, roomId, book } = await setup();
    const carol = await server.login('Carol');
    const boss = await server.login('Boss');
    expect(await listed(bob)).toEqual(['Secret club']);
    await act(a, { type: 'settings', settings: { private: true } });

    expect(await listed(alice)).toEqual(['Secret club']);
    expect(await listed(bob)).toEqual([]);
    expect(await listed(boss)).toEqual(['Secret club']);
    expect((await server.fetch(`/api/books/${book.id}/file`, bob)).status).toBe(403);
    expect((await server.fetch(`/api/books/${book.id}/bookmarks`, bob)).status).toBe(403);
    expect((await server.fetch(`/api/rooms/${roomId}/books`, bob, { method: 'POST' })).status).toBe(404);

    const b = await server.connect(bob);
    expect(await emit(b, 'room:join', { roomId })).toMatchObject({ ok: false, code: 'private' });
    expect(await emit(b, 'room:join', { roomId, invite: 'guess' })).toMatchObject({ ok: false, code: 'private' });
    const invite = await emit<{ code: string }>(a, 'invite:get');
    if (!invite.ok) throw new Error(invite.error);
    expect(await emit(b, 'room:join', { roomId, invite: invite.code })).toMatchObject({ ok: true });
    expect(await emit(b, 'invite:get')).toMatchObject({ ok: false });

    // Once in, Bob doesn't need the link again, not even after a restart or a link reset.
    await act(a, { type: 'invite.reset' });
    await server.close({ keepData: true });
    server = await startServer({ adminUserIds: ['dev-boss'] }, { dir: server.dir });
    expect(await listed(bob)).toEqual(['Secret club']);
    expect((await server.fetch(`/api/books/${book.id}/file`, bob)).status).toBe(200);
    const c = await server.connect(carol);
    expect(await emit(c, 'room:join', { roomId, invite: invite.code })).toMatchObject({ ok: false, code: 'private' });

    // Taking Bob off the list closes the door again.
    const a2 = await server.connect(alice);
    const b2 = await server.connect(bob);
    await emit(a2, 'room:join', { roomId });
    await emit(b2, 'room:join', { roomId });
    const kicked = next(b2, 'room:kicked');
    expect(await act(a2, { type: 'guest.remove', userId: 'dev-bob' })).toMatchObject({ ok: true });
    await kicked;
    expect(await emit(b2, 'room:join', { roomId })).toMatchObject({ ok: false, code: 'private' });
  });

  it('keep the people who are already inside', async () => {
    const { bob, a, roomId } = await setup();
    const b = await server.connect(bob);
    await emit(b, 'room:join', { roomId });
    await act(a, { type: 'settings', settings: { private: true } });
    b.disconnect();
    expect(await listed(bob)).toEqual(['Secret club']);
  });
});

describe('ownership', () => {
  it('can be handed over and survives a restart', async () => {
    const { bob, a, roomId } = await setup();
    const b = await server.connect(bob);
    await emit(b, 'room:join', { roomId });
    expect(await act(b, { type: 'owner.transfer', userId: 'dev-bob' })).toMatchObject({ ok: false });
    const changed = state(b, (s) => s.ownerId === 'dev-bob');
    expect(await act(a, { type: 'owner.transfer', userId: 'dev-bob' })).toMatchObject({ ok: true });
    expect((await changed).moderators).toEqual(['dev-alice']);
    await server.app.rooms.flushAll();
    expect((await server.db.getRoom(roomId))!.ownerId).toBe('dev-bob');
    // Alice is a moderator now, so she can't take it back herself.
    expect(await act(a, { type: 'owner.transfer', userId: 'dev-alice' })).toMatchObject({ ok: false });
  });
});

describe('sessions', () => {
  it('"sign out everywhere" ends other sessions and open connections', async () => {
    server = await startServer();
    const phone = await server.login('Alice');
    const laptop = await server.login('Alice');
    const socket = await server.connect(phone);
    const dropped = new Promise((r) => socket.once('disconnect', r));
    expect((await server.fetch('/auth/logout-everywhere', laptop, { method: 'POST' })).status).toBe(200);
    await dropped;
    for (const cookie of [phone, laptop]) expect(await (await server.fetch('/api/me', cookie)).json()).toEqual({ user: null });
    const again = await server.login('Alice');
    expect(await (await server.fetch('/api/me', again)).json()).toMatchObject({ user: { id: 'dev-alice' } });
  });
});

describe('personal bookmarks', () => {
  it('belong to one person only', async () => {
    const { alice, bob, book } = await setup();
    const url = `/api/books/${book.id}/bookmarks`;
    const list = async (cookie: string) => ((await (await server.fetch(url, cookie)).json()) as { bookmarks: Bookmark[] }).bookmarks;
    expect((await server.fetch(url, alice, json({ position: { kind: 'cfi', cfi: 'epubcfi(/6/2)' } }))).status).toBe(400);
    const res = await server.fetch(url, alice, json({ position: { kind: 'page', page: 1 }, label: 'Page 1', quote: 'spice', note: 'hm' }));
    expect(res.status).toBe(201);
    const { bookmark } = (await res.json()) as { bookmark: Bookmark };
    expect(await list(alice)).toEqual([bookmark]);
    expect(await list(bob)).toEqual([]);
    expect((await server.fetch(`/api/bookmarks/${bookmark.id}`, bob, json({ note: 'mine now' }, 'PATCH'))).status).toBe(404);
    await server.fetch(`/api/bookmarks/${bookmark.id}`, bob, { method: 'DELETE' });
    await server.fetch(`/api/bookmarks/${bookmark.id}`, alice, json({ note: 'better' }, 'PATCH'));
    expect((await list(alice))[0].note).toBe('better');
  });
});

describe('highlight notes, schedule and attendance', () => {
  it('lets moderators annotate highlights', async () => {
    const { bob, a, roomId, book } = await setup();
    const b = await server.connect(bob);
    await emit(b, 'room:join', { roomId });
    const added = await emit<{ highlight: BookHighlight }>(a, 'highlight:add', {
      bookId: book.id,
      color: 'yellow',
      anchor: { kind: 'text', page: 1, start: 0, end: 5 },
      text: 'spice',
      label: '',
    });
    if (!added.ok) throw new Error(added.error);
    const { id } = added.highlight;
    expect(await emit(b, 'highlight:note', { id, note: 'x' })).toMatchObject({ ok: false });
    const updated = next<BookHighlight>(b, 'highlight:updated');
    await emit(a, 'highlight:note', { id, note: 'Important!' });
    expect((await updated).note).toBe('Important!');
    expect((await server.db.listHighlights(book.id))[0].note).toBe('Important!');
  });

  it('keeps a reading schedule in date order', async () => {
    const { a, book } = await setup();
    const day = 86_400_000;
    const now = Date.now();
    const saved = state(a, (s) => s.settings.plan.length === 2);
    const item = (label: string, at: number, bookId: string | null) => ({ id: '', label, at, bookId, done: false });
    expect(
      await act(a, { type: 'plan.set', plan: [item('Chapter 2', now + 2 * day, 'nope'), item('Chapter 1', now + day, book.id)] }),
    ).toMatchObject({ ok: true });
    expect((await saved).settings.plan).toMatchObject([
      { label: 'Chapter 1', bookId: book.id },
      { label: 'Chapter 2', bookId: null },
    ]);
    expect(await act(a, { type: 'plan.set', plan: [item('', now, null)] })).toMatchObject({ ok: false });
  });

  it('counts who was there while someone was reading', async () => {
    const { bob, a, roomId } = await setup();
    const b = await server.connect(bob);
    await emit(b, 'room:join', { roomId });
    await emit(a, 'queue:join');
    const room = (await server.app.rooms.get(roomId))!;
    // Two minutes pass, then Bob leaves and one more minute passes.
    const start = Date.now();
    room.log.count(start + 120_000);
    await server.db.addAttendance('older-session', roomId, [{ userId: 'dev-alice', userName: 'Alice', ms: 61_000 }]);
    await server.db.addAttendance('older-session', roomId, [{ userId: 'dev-bob', userName: 'Bob', ms: 5_000 }]);
    const result = await emit<{ attendance: Attendance }>(a, 'attendance:get');
    if (!result.ok) throw new Error(result.error);
    expect(result.attendance.sessions).toBe(2);
    expect(result.attendance.people.map((p) => [p.name, p.sessions])).toEqual([
      ['Alice', 2],
      ['Bob', 1],
    ]);
  });
});
