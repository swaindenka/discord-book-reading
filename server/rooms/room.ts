import type { BookRecord, RoomRecord, UserRecord } from '../db.js';
import { escapeMarkdown } from '../notifier.js';
import * as turns from '../turns.js';
import {
  REACTIONS,
  type Attendance,
  type MemberInfo,
  type MemberRole,
  type Position,
  type Reaction,
  type ReaderStat,
  type RoomState,
  type RoomSummary,
} from '../../shared/types.js';
import { RoomChat } from './chat.js';
import { channel, RANK, UserError, type AppSocket, type RoomContext } from './common.js';
import { RoomHighlights } from './highlights.js';
import { ReadingLog, type TurnEndReason } from './readingLog.js';
import { describeProgress, validatePosition } from './validate.js';

const UNLOAD_AFTER_MS = 10 * 60_000;

/** A room somebody is in (or was a moment ago), kept in memory and saved as it changes. */
export class LiveRoom {
  readonly turns: turns.TurnState;
  readonly moderators: Set<string>;
  readonly banned: Set<string>;
  /** userId -> that user's sockets in this room (one per tab/browser). */
  readonly presence = new Map<string, Map<string, AppSocket>>();
  private graceTimer: NodeJS.Timeout | null = null;
  private graceFor: string | null = null;
  private saveTimer: NodeJS.Timeout | null = null;
  private positionTimer: NodeJS.Timeout | null = null;
  private unloadTimer: NodeJS.Timeout | null = null;
  turnStartPosition: Position | null = null;
  /** Private rooms: people who joined through the invite link. */
  readonly guests: Set<string>;
  readonly chat: RoomChat;
  readonly highlights: RoomHighlights;
  readonly log: ReadingLog;
  /** Why the current turn is ending; set just before the change is applied. */
  endReason: TurnEndReason | null = null;
  private reactionLog = new Map<string, number[]>();
  deleted = false;

  constructor(
    readonly record: RoomRecord,
    public books: BookRecord[],
    private readonly ctx: RoomContext,
  ) {
    this.turns = {
      queue: [...record.state.queue],
      reader: record.state.reader,
      turnStartedAt: record.state.turnStartedAt,
    };
    this.moderators = new Set(record.state.moderators);
    this.banned = new Set(record.state.banned);
    this.guests = new Set(record.state.guests);
    this.chat = new RoomChat(this, ctx);
    this.highlights = new RoomHighlights(this, ctx);
    const { reader, turnStartedAt, turnMs, session } = record.state;
    this.log = new ReadingLog(
      ctx.db,
      record.id,
      { name: (id) => this.name(id), isOnline: this.isOnline, online: () => this.presence.keys() },
      {
        turn: reader && turnStartedAt ? { userId: reader, startedAt: turnStartedAt, bookId: record.activeBookId, ms: turnMs } : null,
        session,
      },
      (err) => ctx.errors.record('reading log', err),
    );
  }

  get id() {
    return this.record.id;
  }

  get settings() {
    return this.record.settings;
  }

  get activeBook(): BookRecord | null {
    return this.books.find((b) => b.id === this.record.activeBookId) ?? null;
  }

  get position(): Position | null {
    return this.activeBook?.position ?? null;
  }

  isOnline = (userId: string) => this.presence.has(userId);

  roleOf(userId: string): MemberRole {
    if (this.ctx.users.peek(userId)?.isAdmin) return 'admin';
    if (userId === this.record.ownerId) return 'owner';
    if (this.moderators.has(userId)) return 'mod';
    return 'member';
  }

  isMod(userId: string) {
    return RANK[this.roleOf(userId)] >= RANK.mod;
  }

  /** Open rooms let everyone in; private ones only their staff and invited people. */
  canEnter(user: UserRecord) {
    if (user.isAdmin) return true;
    if (this.banned.has(user.id)) return false;
    return !this.settings.private || this.isMod(user.id) || this.guests.has(user.id);
  }

  name(userId: string) {
    return this.ctx.users.peek(userId)?.displayName ?? 'Someone';
  }

  private member(userId: string): MemberInfo {
    const user = this.ctx.users.peek(userId);
    return {
      id: userId,
      name: user?.displayName ?? 'Unknown reader',
      avatarUrl: user?.avatarUrl ?? null,
      online: this.isOnline(userId),
      role: this.roleOf(userId),
    };
  }

  snapshot(): RoomState {
    const now = Date.now();
    this.log.count(now);
    const { record } = this;
    return {
      id: record.id,
      name: record.name,
      description: record.description,
      ownerId: record.ownerId,
      settings: { ...record.settings },
      members: [...this.presence.keys()].map((id) => this.member(id)),
      queue: this.turns.queue.map((id) => this.member(id)),
      reader: this.turns.reader
        ? { ...this.member(this.turns.reader), since: now - this.log.turnMs }
        : null,
      moderators: [...this.moderators],
      banned: [...this.banned].map((id) => ({ id, name: this.name(id) })),
      guests: this.settings.private ? [...this.guests].map((id) => ({ id, name: this.name(id) })) : [],
      books: this.books.map((b) => ({
        id: b.id,
        title: b.title,
        author: b.author,
        format: b.format,
        size: b.size,
        uploadedBy: b.uploadedBy,
        uploadedByName: this.name(b.uploadedBy),
        createdAt: b.createdAt,
        position: b.position,
        pageCount: b.pageCount,
      })),
      activeBookId: record.activeBookId,
      position: this.position,
      webhookConnected: Boolean(record.webhookUrl),
      serverTime: now,
    };
  }

  summary(): RoomSummary {
    const book = this.activeBook;
    return {
      id: this.id,
      name: this.record.name,
      description: this.record.description,
      ownerName: this.name(this.record.ownerId),
      bookTitle: book?.title ?? null,
      bookAuthor: book?.author ?? null,
      bookFormat: book?.format ?? null,
      bookPosition: book?.position ?? null,
      bookPageCount: book?.pageCount ?? null,
      nextSessionAt: this.settings.nextSessionAt,
      bookCount: this.books.length,
      online: [...this.presence.keys()].slice(0, 8).map((id) => {
        const user = this.ctx.users.peek(id);
        return { name: user?.displayName ?? 'Reader', avatarUrl: user?.avatarUrl ?? null };
      }),
      readerName: this.turns.reader ? this.name(this.turns.reader) : null,
      queueLength: this.turns.queue.length,
      private: this.settings.private,
      createdAt: this.record.createdAt,
    };
  }

  // ---- broadcasting & persistence --------------------------------------------

  broadcast() {
    if (this.deleted) return;
    this.ctx.io.to(channel(this.id)).emit('room:state', this.snapshot());
  }

  /** Call after any change to the room: saves it and tells everyone. */
  changed() {
    this.trackTurn();
    this.checkReaderPresence();
    this.scheduleSave();
    this.broadcast();
  }

  private scheduleSave() {
    if (this.saveTimer || this.deleted) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.save();
    }, 300);
  }

  async save() {
    if (this.deleted) return;
    this.log.count();
    this.record.state = {
      queue: [...this.turns.queue],
      reader: this.turns.reader,
      turnStartedAt: this.turns.turnStartedAt,
      moderators: [...this.moderators],
      banned: [...this.banned],
      guests: [...this.guests],
      turnMs: Math.round(this.log.turnMs),
      session: this.log.session,
    };
    this.record.updatedAt = Date.now();
    try {
      await this.ctx.db.saveRoom(this.record);
    } catch (err) {
      this.ctx.errors.record('room save', err);
    }
  }

  private schedulePositionSave(book: BookRecord) {
    if (this.positionTimer) clearTimeout(this.positionTimer);
    this.positionTimer = setTimeout(() => {
      this.positionTimer = null;
      this.ctx.db.saveBookPosition(book.id, book.position).catch((err) => this.ctx.errors.record('position save', err));
    }, 1500);
  }

  /** Runs once a minute while the room is loaded, so a crash loses at most a minute of reading time. */
  async tick() {
    if (!this.log.reading || this.presence.size === 0) return;
    this.log.count();
    await this.log.flush();
    await this.save();
  }

  async flush() {
    if (this.saveTimer || this.log.reading) {
      if (this.saveTimer) clearTimeout(this.saveTimer);
      this.saveTimer = null;
      await this.save();
    }
    await this.log.flush();
    if (this.positionTimer) {
      clearTimeout(this.positionTimer);
      this.positionTimer = null;
      const book = this.activeBook;
      if (book) await this.ctx.db.saveBookPosition(book.id, book.position).catch(() => {});
    }
  }

  /** Posts a system line in the chat. */
  announce(body: string) {
    return this.chat.system(body);
  }

  // ---- presence ------------------------------------------------------------

  /** Checks bans and private rooms; a valid invite code makes the person a permanent guest. */
  admit(user: UserRecord, invite?: unknown) {
    if (this.banned.has(user.id) && !user.isAdmin) throw new UserError('You are banned from this room.');
    if (this.canEnter(user)) return;
    if (typeof invite === 'string' && invite && invite === this.record.inviteCode) {
      this.guests.add(user.id);
      this.scheduleSave();
      return;
    }
    throw new UserError(
      invite
        ? 'This invite link no longer works. Ask a moderator for a new one.'
        : 'This is a private room. Ask a moderator for the invite link.',
      'private',
    );
  }

  /** The secret part of the invite link, for moderators of a private room. */
  inviteFor(user: UserRecord): string | null {
    if (!this.settings.private) return null;
    if (!this.isMod(user.id)) throw new UserError('Only moderators can invite people to a private room.');
    return this.record.inviteCode;
  }

  /** Adds a connected socket to the room. Synchronous, so a dropped connection can't slip in between. */
  join(socket: AppSocket) {
    if (!socket.connected) throw new UserError('Connection lost.');
    const user = socket.data.user;
    if (this.unloadTimer) {
      clearTimeout(this.unloadTimer);
      this.unloadTimer = null;
    }
    void socket.join(channel(this.id));
    socket.data.roomId = this.id;
    let sockets = this.presence.get(user.id);
    const cameOnline = !sockets;
    if (cameOnline) this.log.count();
    if (!sockets) {
      sockets = new Map();
      this.presence.set(user.id, sockets);
    }
    sockets.set(socket.id, socket);
    this.log.resume();
    if (cameOnline) this.changed();
  }

  leave(socket: AppSocket) {
    const userId = socket.data.user.id;
    void socket.leave(channel(this.id));
    if (socket.data.roomId === this.id) socket.data.roomId = null;
    const sockets = this.presence.get(userId);
    if (!sockets?.has(socket.id)) return;
    if (sockets.size === 1) this.log.count();
    sockets.delete(socket.id);
    if (sockets.size === 0) {
      this.presence.delete(userId);
      this.changed();
    }
    if (this.presence.size === 0) this.scheduleUnload();
  }

  /** Drops the room from memory after a while if nobody is in it. */
  scheduleUnload() {
    if (this.unloadTimer) clearTimeout(this.unloadTimer);
    this.unloadTimer = setTimeout(() => {
      this.unloadTimer = null;
      if (this.presence.size > 0) return;
      void this.flush().then(() => {
        this.clearTimers();
        this.ctx.onUnload(this.id);
      });
    }, UNLOAD_AFTER_MS);
    this.unloadTimer.unref();
  }

  private clearTimers() {
    for (const timer of [this.graceTimer, this.saveTimer, this.positionTimer, this.unloadTimer]) {
      if (timer) clearTimeout(timer);
    }
    this.graceTimer = this.saveTimer = this.positionTimer = this.unloadTimer = null;
    this.graceFor = null;
  }

  /** Skips a reader who stays disconnected for longer than the grace period. */
  private checkReaderPresence() {
    const reader = this.turns.reader;
    const shouldWait = Boolean(reader && this.settings.autoSkipOffline && !this.isOnline(reader));
    if (!shouldWait) {
      if (this.graceTimer) clearTimeout(this.graceTimer);
      this.graceTimer = null;
      this.graceFor = null;
      return;
    }
    if (this.graceTimer && this.graceFor === reader) return;
    if (this.graceTimer) clearTimeout(this.graceTimer);
    this.graceFor = reader;
    this.graceTimer = setTimeout(() => {
      this.graceTimer = null;
      this.graceFor = null;
      if (this.deleted || this.turns.reader !== reader || this.isOnline(reader!)) return;
      void this.advanceTurn('disconnected');
    }, this.settings.offlineGraceSeconds * 1000);
    this.graceTimer.unref();
  }

  // ---- turn history & notifications -----------------------------------------

  /** Notices when a turn ends or starts: records history and tells Discord. */
  private trackTurn() {
    const { reader, turnStartedAt } = this.turns;
    const started = this.log.update(reader, turnStartedAt, this.record.activeBookId, this.endReason ?? 'ended');
    this.endReason = null;
    if (started) this.notifyTurnStart(started.readerId, started.sessionStart);
  }

  bookLine() {
    const book = this.activeBook;
    if (!book) return 'a new book';
    return `*${escapeMarkdown(book.title)}*${book.author ? ` by ${escapeMarkdown(book.author)}` : ''}`;
  }

  /** "<@123>" (a real Discord ping) when allowed, otherwise the bold name. */
  private mention(userId: string, mentions: string[]) {
    if (this.settings.pingReaders && /^\d{15,22}$/.test(userId)) {
      mentions.push(userId);
      return `<@${userId}>`;
    }
    return `**${escapeMarkdown(this.name(userId))}**`;
  }

  notify(content: string, mentionUserIds: string[] = []) {
    const url = this.record.webhookUrl;
    if (!url) return;
    void this.ctx.notifier.send(url, { content, mentionUserIds }).then((error) => {
      if (error) console.warn(`[room ${this.id}] Discord notification failed: ${error}`);
    });
  }

  private notifyTurnStart(readerId: string, sessionStart: boolean) {
    const room = `**${escapeMarkdown(this.record.name)}**`;
    const mentions: string[] = [];
    const link = this.ctx.notifier.roomLink(this.id);
    if (sessionStart && this.settings.notifyStart) {
      this.notify(
        `📖 Reading has started in ${room}: ${this.bookLine()}. ${this.mention(readerId, mentions)} reads first. Join here: ${link}`,
        mentions,
      );
    } else if (this.settings.notifyTurns) {
      const next = this.turns.queue.find(this.isOnline);
      this.notify(
        `🎙️ ${this.mention(readerId, mentions)}, it's your turn to read in ${room}.` +
          (next ? ` Up next: ${escapeMarkdown(this.name(next))}.` : '') +
          ` ${link}`,
        mentions,
      );
    }
  }

  private withAvatars<T extends { userId: string; name: string }>(rows: T[]) {
    return rows.map((r) => {
      const user = this.ctx.users.peek(r.userId);
      return { ...r, name: user?.displayName ?? r.name, avatarUrl: user?.avatarUrl ?? null };
    });
  }

  /** Reading time per person (this book or the whole room), including the turn in progress. */
  async stats(scope: 'book' | 'room'): Promise<ReaderStat[]> {
    const bookId = scope === 'book' ? this.record.activeBookId : null;
    if (scope === 'book' && !bookId) return [];
    const rows = await this.log.stats(bookId);
    await this.ctx.users.preload(rows.map((r) => r.userId));
    return this.withAvatars(rows);
  }

  /** How many reading sessions each person was around for. */
  async attendance(): Promise<Attendance> {
    const { sessions, people } = await this.log.attendance();
    await this.ctx.users.preload(people.map((p) => p.userId));
    return { sessions, people: this.withAvatars(people) };
  }

  // ---- reactions & book details ----------------------------------------------

  /** Validates and rate-limits a live reaction; returns the emoji to broadcast. */
  react(user: UserRecord, emoji: unknown): Reaction | null {
    if (typeof emoji !== 'string' || !(REACTIONS as readonly string[]).includes(emoji)) return null;
    const now = Date.now();
    const recent = (this.reactionLog.get(user.id) ?? []).filter((t) => now - t < 5000);
    if (recent.length >= 8 || (recent.length && now - recent[recent.length - 1] < 250)) return null;
    recent.push(now);
    this.reactionLog.set(user.id, recent);
    return emoji as Reaction;
  }

  /** Stores how many pages a book has (reported by the first browser that opens it). */
  async setPageCount(user: UserRecord, bookId: unknown, pageCount: unknown) {
    const book = this.books.find((b) => b.id === bookId);
    const count = Number(pageCount);
    if (!book || book.format === 'epub' || !Number.isInteger(count) || count < 1 || count > 100_000) return;
    if (book.pageCount === count) return;
    // The first report wins; later corrections only from people who can steer the room.
    if (book.pageCount !== null && !this.canControl(user.id)) return;
    book.pageCount = count;
    await this.ctx.db.setBookPageCount(book.id, count);
    this.broadcast();
  }

  // ---- turns ---------------------------------------------------------------

  beginTurn(next: string | null) {
    if (next) this.turnStartPosition = this.position;
  }

  async advanceTurn(reason: 'finished' | 'passed' | 'skipped' | 'disconnected', actor?: UserRecord) {
    const endPosition = this.position;
    this.endReason = reason;
    const { previous, next } = turns.advance(this.turns, {
      rotate: this.settings.rotate,
      isOnline: this.isOnline,
      now: Date.now(),
    });
    if (!previous) return;
    const progress = reason === 'finished' ? describeProgress(this.turnStartPosition, endPosition) : '';
    this.beginTurn(next);
    this.changed();
    const who = this.name(previous);
    const head = {
      finished: `${who} finished their turn${progress}.`,
      passed: `${who} passed.`,
      skipped: `${actor ? this.name(actor.id) : 'A moderator'} skipped ${who}.`,
      disconnected: `${who} was skipped (disconnected).`,
    }[reason];
    await this.announce(next ? `${head} ${this.name(next)} is reading now.` : `${head} Nobody is reading right now.`);
  }

  async tryAutoStart() {
    if (this.turns.reader) return;
    const next = turns.startNext(this.turns, this.isOnline, Date.now());
    if (!next) return;
    this.beginTurn(next);
    await this.announce(`${this.name(next)} is reading now.`);
  }

  async queueJoin(user: UserRecord) {
    if (this.settings.queueLocked && !this.isMod(user.id)) {
      throw new UserError('The queue is locked. Ask a moderator to add you.');
    }
    if (!turns.enqueue(this.turns, user.id)) throw new UserError('You are already in the queue.');
    await this.tryAutoStart();
    this.changed();
  }

  queueLeave(user: UserRecord) {
    if (!turns.dequeue(this.turns, user.id)) throw new UserError('You are not in the queue.');
    this.changed();
  }

  async turnStart(user: UserRecord) {
    if (this.turns.reader) throw new UserError('Someone is already reading.');
    const first = this.turns.queue.find(this.isOnline);
    if (!this.isMod(user.id) && first !== user.id) throw new UserError('Only the first person in line can start.');
    await this.tryAutoStart();
    this.changed();
  }

  async turnEnd(user: UserRecord, reason: 'finished' | 'passed') {
    if (this.turns.reader !== user.id) throw new UserError('It is not your turn.');
    await this.advanceTurn(reason);
  }

  // ---- reading position & live cues ----------------------------------------

  canControl(userId: string) {
    return this.turns.reader === userId || this.isMod(userId);
  }

  navigate(user: UserRecord, bookId: string, position: unknown): Position {
    if (!this.canControl(user.id)) throw new UserError('Only the current reader can turn pages.');
    const book = this.activeBook;
    if (!book || book.id !== bookId) throw new UserError('That book is not open in this room.');
    const valid = validatePosition(position);
    if (!valid) throw new UserError('Invalid position.');
    if ((valid.kind === 'cfi') !== (book.format === 'epub')) throw new UserError('Invalid position for this book.');
    book.position = valid;
    this.schedulePositionSave(book);
    return valid;
  }

  // ---- books ---------------------------------------------------------------

  async addBook(book: BookRecord, uploader: UserRecord) {
    this.books.push(book);
    const activate = !this.record.activeBookId;
    if (activate) this.record.activeBookId = book.id;
    this.changed();
    await this.announce(
      activate
        ? `${uploader.displayName} opened “${book.title}”.`
        : `${uploader.displayName} added “${book.title}” to the library.`,
    );
  }

  async removeBook(user: UserRecord, bookId: string) {
    if (!this.isMod(user.id)) throw new UserError('Only moderators can remove books.');
    const book = this.books.find((b) => b.id === bookId);
    if (!book) throw new UserError('Unknown book.');
    this.record.settings.plan = this.settings.plan.map((item) => (item.bookId === bookId ? { ...item, bookId: null } : item));
    this.books = this.books.filter((b) => b.id !== bookId);
    if (this.record.activeBookId === bookId) this.record.activeBookId = this.books.at(-1)?.id ?? null;
    await this.ctx.db.deleteBook(bookId);
    this.highlights.forget(bookId);
    await this.ctx.storage.remove(book.storageKey).catch((err) => this.ctx.errors.record('file removal', err));
    this.changed();
    await this.highlights.announce();
    await this.announce(`${user.displayName} removed “${book.title}”.`);
  }

  // ---- moderation ----------------------------------------------------------

  disconnectUser(userId: string, banned: boolean) {
    const sockets = this.presence.get(userId);
    if (!sockets) return;
    for (const socket of [...sockets.values()]) {
      socket.emit('room:kicked', { banned });
      this.leave(socket);
    }
  }

  /** Restarts the "skip if disconnected" countdown, e.g. after its length changed. */
  resetGrace() {
    if (this.graceTimer) clearTimeout(this.graceTimer);
    this.graceTimer = null;
    this.graceFor = null;
  }

  /** Saves for the last time before the server stops; disconnects after this don't count. */
  async close() {
    await this.flush();
    this.deleted = true;
    this.clearTimers();
  }

  async destroy() {
    this.deleted = true;
    this.clearTimers();
    this.ctx.io.to(channel(this.id)).emit('room:deleted');
    for (const sockets of this.presence.values()) {
      for (const socket of sockets.values()) {
        void socket.leave(channel(this.id));
        socket.data.roomId = null;
      }
    }
    this.presence.clear();
    for (const book of this.books) {
      await this.ctx.storage.remove(book.storageKey).catch(() => {});
    }
    await this.ctx.db.deleteRoom(this.id);
  }
}
