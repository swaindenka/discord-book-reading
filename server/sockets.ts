import type { Auth } from './auth.js';
import type { Database } from './db.js';
import type { ErrorLog } from './errors.js';
import { moderate } from './rooms/moderation.js';
import type { RoomContext } from './rooms/common.js';
import { channel, UserError, type AppSocket, type IO, type LiveRoom, type RoomManager } from './rooms/index.js';
import { LIMITS, type AckResult } from '../shared/types.js';

interface SocketDeps {
  io: IO;
  auth: Auth;
  db: Database;
  rooms: RoomManager;
  errors: ErrorLog;
  context: Omit<RoomContext, 'onUnload'>;
}

type AnyAck = (result: AckResult<object>) => void;

function clamp01(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : null;
}

export function setupSockets({ io, auth, db, rooms, errors, context }: SocketDeps) {
  io.use(async (socket, next) => {
    try {
      const user = await auth.userFromRequest(socket.request);
      if (!user) return next(new Error('unauthorized'));
      socket.data.user = user;
      socket.data.roomId = null;
      next();
    } catch (err) {
      next(err as Error);
    }
  });

  io.on('connection', (socket: AppSocket) => {
    const user = socket.data.user;
    let lastCue = 0;
    let lastSelection = 0;
    /** Raised by every join and leave, so a slow join can tell that it has been overtaken. */
    let visit = 0;

    /** Runs a handler and reports success or a readable error through the ack callback. */
    const handle =
      <A extends unknown[]>(fn: (...args: A) => Promise<object | void> | object | void) =>
      async (...args: unknown[]) => {
        const last = args[args.length - 1];
        const ack: AnyAck = typeof last === 'function' ? (last as AnyAck) : () => {};
        try {
          const result = await fn(...(args as A));
          ack({ ok: true, ...(result ?? {}) });
        } catch (err) {
          if (err instanceof UserError) return ack({ ok: false, error: err.message, code: err.code });
          errors.record('socket', err);
          ack({ ok: false, error: 'Something went wrong. Please try again.' });
        }
      };

    /**
     * For events without a reply. Whatever a client sends, a failing handler must never
     * take the server down, so everything is caught here.
     */
    const cue = (fn: (room: LiveRoom, payload: Record<string, unknown>) => void | Promise<void>) => async (payload: unknown) => {
      try {
        const room = socket.data.roomId ? await rooms.get(socket.data.roomId) : null;
        if (!room || room.deleted || !payload || typeof payload !== 'object') return;
        await fn(room, payload as Record<string, unknown>);
      } catch (err) {
        errors.record('socket', err);
      }
    };

    const currentRoom = async (): Promise<LiveRoom> => {
      const roomId = socket.data.roomId;
      const room = roomId ? await rooms.get(roomId) : null;
      if (!room || room.deleted) throw new UserError('Join a room first.');
      return room;
    };

    const leaveCurrent = async () => {
      visit += 1;
      const roomId = socket.data.roomId;
      if (!roomId) return;
      socket.data.roomId = null;
      try {
        (await rooms.get(roomId))?.leave(socket);
      } catch (err) {
        errors.record('socket', err);
      }
    };

    socket.on(
      'room:join',
      handle(async (payload: { roomId?: unknown; invite?: unknown }) => {
        const roomId = typeof payload?.roomId === 'string' ? payload.roomId : '';
        if (socket.data.roomId && socket.data.roomId !== roomId) await leaveCurrent();
        const thisVisit = ++visit;
        const room = roomId ? await rooms.get(roomId) : null;
        if (!room || room.deleted) throw new UserError('This room does not exist (anymore).');
        // The room may have taken a moment to load; the person may be gone by now.
        if (visit !== thisVisit) throw new UserError('You left before the room was ready.');
        room.admit(user, payload?.invite);
        room.join(socket);
        const [messages, highlights] = await Promise.all([
          db.recentMessages(room.id, LIMITS.chatHistory),
          room.highlights.list(room.record.activeBookId),
        ]);
        return { state: room.snapshot(), messages, highlights };
      }),
    );

    socket.on('room:leave', () => void leaveCurrent());

    socket.on(
      'queue:join',
      handle(async () => (await currentRoom()).queueJoin(user)),
    );
    socket.on(
      'queue:leave',
      handle(async () => (await currentRoom()).queueLeave(user)),
    );
    socket.on(
      'turn:start',
      handle(async () => (await currentRoom()).turnStart(user)),
    );
    socket.on(
      'turn:finish',
      handle(async () => (await currentRoom()).turnEnd(user, 'finished')),
    );
    socket.on(
      'turn:pass',
      handle(async () => (await currentRoom()).turnEnd(user, 'passed')),
    );

    socket.on(
      'nav:set',
      handle(async (payload: { bookId?: unknown; position?: unknown }) => {
        const room = await currentRoom();
        const bookId = String(payload?.bookId ?? '');
        const position = room.navigate(user, bookId, payload?.position);
        socket.to(channel(room.id)).emit('nav:position', { bookId, position, by: user.id });
      }),
    );

    // Live cues (pointer / highlight) are fire-and-forget and may be dropped under load.
    socket.on(
      'pointer',
      cue((room, payload) => {
        const now = Date.now();
        if (now - lastCue < 30) return;
        lastCue = now;
        const bookId = room.activeBook?.id;
        const page = Number(payload.page);
        if (!bookId || payload.bookId !== bookId || !room.canControl(user.id) || !Number.isInteger(page) || page < 1) return;
        const x = payload.x === null ? null : clamp01(payload.x);
        const y = payload.y === null ? null : clamp01(payload.y);
        socket.to(channel(room.id)).volatile.emit('pointer', { userId: user.id, bookId, page, x, y });
      }),
    );

    socket.on(
      'selection',
      cue((room, payload) => {
        const bookId = room.activeBook?.id;
        const { cfiRange } = payload;
        if (!bookId || payload.bookId !== bookId || !room.canControl(user.id)) return;
        if (cfiRange !== null) {
          if (typeof cfiRange !== 'string' || !cfiRange.startsWith('epubcfi(') || cfiRange.length > 2000) return;
          const now = Date.now();
          if (now - lastSelection < 50) return;
          lastSelection = now;
        }
        socket.to(channel(room.id)).emit('selection', { userId: user.id, bookId, cfiRange });
      }),
    );

    socket.on(
      'highlight:add',
      handle(async (payload: Record<string, unknown>) => ({
        highlight: await (await currentRoom()).highlights.add(user, payload),
      })),
    );
    socket.on(
      'highlight:remove',
      handle(async (payload: { id?: unknown }) => (await currentRoom()).highlights.remove(user, payload?.id)),
    );
    socket.on(
      'highlight:note',
      handle(async (payload: { id?: unknown; note?: unknown }) => (await currentRoom()).highlights.setNote(user, payload?.id, payload?.note)),
    );

    socket.on(
      'reaction',
      cue((room, payload) => {
        const emoji = room.react(user, payload.emoji);
        if (emoji) io.to(channel(room.id)).emit('reaction', { userId: user.id, name: user.displayName, emoji });
      }),
    );

    socket.on(
      'book:pages',
      cue((room, payload) => room.setPageCount(user, payload.bookId, payload.pageCount)),
    );

    socket.on(
      'stats:get',
      handle(async (payload: { scope?: unknown }) => ({
        stats: await (await currentRoom()).stats(payload?.scope === 'room' ? 'room' : 'book'),
      })),
    );

    socket.on(
      'attendance:get',
      handle(async () => ({ attendance: await (await currentRoom()).attendance() })),
    );
    socket.on(
      'invite:get',
      handle(async () => ({ code: (await currentRoom()).inviteFor(user) })),
    );

    socket.on(
      'chat:send',
      handle(async (payload: { body?: unknown; replyTo?: unknown }) =>
        (await currentRoom()).chat.send(user, payload?.body, payload?.replyTo),
      ),
    );
    socket.on(
      'chat:edit',
      handle(async (payload: { messageId?: unknown; body?: unknown }) =>
        (await currentRoom()).chat.edit(user, payload?.messageId, payload?.body),
      ),
    );
    socket.on(
      'chat:older',
      handle(async (payload: { before?: unknown }) => (await currentRoom()).chat.older(payload?.before)),
    );
    socket.on(
      'chat:delete',
      handle(async (payload: { messageId?: unknown }) => (await currentRoom()).chat.delete(user, payload?.messageId)),
    );
    socket.on(
      'mod:action',
      handle(async (action) => moderate(await currentRoom(), context, user, action as never)),
    );

    socket.on('disconnect', () => void leaveCurrent());
  });
}
