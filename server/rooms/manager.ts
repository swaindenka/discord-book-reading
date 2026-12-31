import type { RoomRecord, UserRecord } from '../db.js';
import { DEFAULT_ROOM_SETTINGS, type RoomSummary } from '../../shared/types.js';
import { newId, newRoomId, type RoomContext } from './common.js';
import { LiveRoom } from './room.js';

export type RoomPreview = 'private' | { name: string; description: string; book: { title: string; author: string | null } | null };

const TICK_MS = 60_000;

/** Loads rooms into memory when someone opens them and hands out the live copy. */
export class RoomManager {
  private live = new Map<string, LiveRoom>();
  private loading = new Map<string, Promise<LiveRoom | null>>();

  private readonly ticker: NodeJS.Timeout;

  constructor(private readonly ctx: Omit<RoomContext, 'onUnload'>) {
    this.ticker = setInterval(() => {
      for (const room of this.live.values()) void room.tick().catch((err) => this.ctx.errors.record('room tick', err));
    }, TICK_MS);
    this.ticker.unref();
  }

  private context(): RoomContext {
    return { ...this.ctx, onUnload: (id) => this.live.delete(id) };
  }

  /** Returns the live room, loading it from the database if needed. */
  get(roomId: string): Promise<LiveRoom | null> {
    const room = this.live.get(roomId);
    if (room) return Promise.resolve(room);
    let pending = this.loading.get(roomId);
    if (!pending) {
      pending = this.load(roomId).finally(() => this.loading.delete(roomId));
      this.loading.set(roomId, pending);
    }
    return pending;
  }

  private async load(roomId: string) {
    const record = await this.ctx.db.getRoom(roomId);
    if (!record) return null;
    const books = await this.ctx.db.listBooks(roomId);
    await this.ctx.users.preload([
      record.ownerId,
      ...record.state.queue,
      ...(record.state.reader ? [record.state.reader] : []),
      ...record.state.moderators,
      ...record.state.banned,
      ...record.state.guests,
      ...books.map((b) => b.uploadedBy),
    ]);
    const room = new LiveRoom(record, books, this.context());
    this.live.set(roomId, room);
    room.scheduleUnload();
    return room;
  }

  async create(owner: UserRecord, name: string, description: string, isPrivate = false): Promise<LiveRoom> {
    const now = Date.now();
    const record: RoomRecord = {
      id: newRoomId(),
      name,
      description,
      ownerId: owner.id,
      activeBookId: null,
      webhookUrl: null,
      inviteCode: newId(),
      settings: { ...DEFAULT_ROOM_SETTINGS, private: isPrivate },
      state: { queue: [], reader: null, turnStartedAt: null, turnMs: 0, session: null, moderators: [], banned: [], guests: [] },
      createdAt: now,
      updatedAt: now,
    };
    await this.ctx.db.createRoom(record);
    const room = new LiveRoom(record, [], this.context());
    this.live.set(record.id, room);
    room.scheduleUnload();
    return room;
  }

  async delete(room: LiveRoom) {
    this.live.delete(room.id);
    await room.destroy();
  }

  /** Rooms for the home page; private ones only for people who can enter them. */
  async summaries(user: UserRecord): Promise<RoomSummary[]> {
    const rows = await this.ctx.db.listRooms();
    const out: RoomSummary[] = [];
    for (const row of rows) {
      const live = this.live.get(row.id);
      if (live) {
        if (live.settings.private && !live.canEnter(user)) continue;
        out.push(live.summary());
        continue;
      }
      const insiders = [row.ownerId, ...row.state.moderators, ...row.state.guests];
      if (row.settings.private && !user.isAdmin && !insiders.includes(user.id)) continue;
      out.push({
        id: row.id,
        name: row.name,
        description: row.description,
        ownerName: row.ownerName ?? 'Someone',
        bookTitle: row.bookTitle,
        bookAuthor: row.bookAuthor,
        bookFormat: row.bookFormat,
        bookPosition: row.bookPosition,
        bookPageCount: row.bookPageCount,
        nextSessionAt: row.settings.nextSessionAt,
        bookCount: row.bookCount,
        online: [],
        readerName: null,
        queueLength: row.state.queue.length,
        private: row.settings.private,
        createdAt: row.createdAt,
      });
    }
    // Rooms with people in them first.
    return out.sort((a, b) => b.online.length - a.online.length);
  }

  /** What a link preview may show. Null for unknown rooms; private rooms keep their name to themselves. */
  async preview(roomId: string): Promise<RoomPreview | null> {
    const live = this.live.get(roomId);
    if (live) {
      const { name, description, settings } = live.record;
      return settings.private ? 'private' : { name, description, book: live.activeBook };
    }
    const record = await this.ctx.db.getRoom(roomId);
    if (!record) return null;
    if (record.settings.private) return 'private';
    const book = record.activeBookId ? await this.ctx.db.getBook(record.activeBookId) : null;
    return { name: record.name, description: record.description, book };
  }

  /** Re-sends every live room's state, e.g. after site admins change. */
  broadcastAll() {
    for (const room of this.live.values()) room.broadcast();
  }

  /** Stops the background work and saves everything. */
  async close() {
    clearInterval(this.ticker);
    await Promise.all([...this.live.values()].map((room) => room.close()));
  }

  async flushAll() {
    await Promise.all([...this.live.values()].map((room) => room.flush()));
  }
}
