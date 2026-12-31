import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { createClient, type Client, type InValue, type Row } from '@libsql/client';
import type {
  Bookmark,
  BookFormat,
  BookHighlight,
  ChatMessage,
  HighlightAnchor,
  HighlightColor,
  Position,
  RoomSettings,
} from '../shared/types.js';
import { DEFAULT_ROOM_SETTINGS, LIMITS } from '../shared/types.js';
import { looksLikeRawFilename, parseBookFilename } from '../shared/bookname.js';

export interface UserRecord {
  id: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  /** Admin through a Discord role (DISCORD_ADMIN_ROLE_IDS), checked at sign-in. */
  roleAdmin: boolean;
  /** Effective site-admin flag; kept up to date by UserCache. */
  isAdmin: boolean;
  /** Raised by "sign out everywhere"; cookies with an older number stop working. */
  sessionVersion: number;
}

export interface TurnRecord {
  id: string;
  roomId: string;
  bookId: string | null;
  userId: string;
  userName: string;
  startedAt: number;
  endedAt: number;
  /** Time the reader was actually connected, without outages. */
  activeMs: number;
  reason: string;
}

export interface AttendanceRow {
  userId: string;
  userName: string;
  sessions: number;
  ms: number;
}

export interface ErrorRow {
  id: string;
  source: string;
  message: string;
  detail: string;
  count: number;
  lastAt: number;
}

export interface TurnStatRow {
  userId: string;
  userName: string;
  turns: number;
  passes: number;
  ms: number;
  lastReadAt: number | null;
}

export interface SiteAdminRecord {
  userId: string;
  addedBy: string;
  createdAt: number;
}

export interface PersistedTurnState {
  queue: string[];
  reader: string | null;
  turnStartedAt: number | null;
  /** Connected reading time of the current turn so far. */
  turnMs: number;
  /** The reading session in progress (or the latest one), for attendance. */
  session: { id: string; lastAt: number } | null;
  moderators: string[];
  banned: string[];
  /** Private rooms: people who joined through the invite link. */
  guests: string[];
}

export interface RoomRecord {
  id: string;
  name: string;
  description: string;
  ownerId: string;
  activeBookId: string | null;
  /** Discord webhook for channel notifications. Secret: never sent to browsers. */
  webhookUrl: string | null;
  /** Secret part of a private room's invite link. */
  inviteCode: string;
  settings: RoomSettings;
  state: PersistedTurnState;
  createdAt: number;
  updatedAt: number;
}

export interface BookRecord {
  id: string;
  roomId: string;
  title: string;
  author: string | null;
  format: BookFormat;
  pageCount: number | null;
  storageKey: string;
  size: number;
  uploadedBy: string;
  position: Position | null;
  createdAt: number;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    display_name TEXT NOT NULL,
    avatar_url TEXT,
    is_admin INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    last_login_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS rooms (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    owner_id TEXT NOT NULL,
    active_book_id TEXT,
    settings TEXT NOT NULL DEFAULT '{}',
    state TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS books (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    title TEXT NOT NULL,
    format TEXT NOT NULL,
    storage_key TEXT NOT NULL,
    size INTEGER NOT NULL,
    uploaded_by TEXT NOT NULL,
    position TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_books_room ON books(room_id)`,
  `CREATE TABLE IF NOT EXISTS book_chunks (
    storage_key TEXT NOT NULL,
    idx INTEGER NOT NULL,
    data BLOB NOT NULL,
    PRIMARY KEY (storage_key, idx)
  )`,
  `CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    user_id TEXT,
    author_name TEXT NOT NULL,
    author_avatar TEXT,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS site_admins (
    user_id TEXT PRIMARY KEY,
    added_by TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS highlights (
    id TEXT PRIMARY KEY,
    book_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    color TEXT NOT NULL,
    anchor TEXT NOT NULL,
    text TEXT NOT NULL DEFAULT '',
    label TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL,
    created_by_name TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_highlights_book ON highlights(book_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS turns (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    book_id TEXT,
    user_id TEXT NOT NULL,
    user_name TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER NOT NULL,
    reason TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_turns_room ON turns(room_id, ended_at)`,
  `CREATE TABLE IF NOT EXISTS attendance (
    session_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    user_name TEXT NOT NULL,
    ms INTEGER NOT NULL,
    PRIMARY KEY (session_id, user_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_attendance_room ON attendance(room_id)`,
  `CREATE TABLE IF NOT EXISTS bookmarks (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    book_id TEXT NOT NULL,
    position TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    quote TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_bookmarks_book ON bookmarks(book_id, user_id)`,
  `CREATE TABLE IF NOT EXISTS error_log (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    message TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    count INTEGER NOT NULL DEFAULT 1,
    first_at INTEGER NOT NULL,
    last_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS dictionary_cache (
    key TEXT PRIMARY KEY,
    data TEXT,
    fetched_at INTEGER NOT NULL
  )`,
];

/** Columns added after the first release: [table, column, definition]. */
const ADDED_COLUMNS: [string, string, string][] = [
  ['books', 'author', 'TEXT'],
  ['books', 'page_count', 'INTEGER'],
  ['rooms', 'webhook_url', 'TEXT'],
  ['rooms', 'invite_code', 'TEXT'],
  ['users', 'session_version', 'INTEGER NOT NULL DEFAULT 0'],
  ['turns', 'active_ms', 'INTEGER'],
  ['messages', 'reply_to', 'TEXT'],
  ['messages', 'edited_at', 'INTEGER'],
  ['highlights', 'note', "TEXT NOT NULL DEFAULT ''"],
];

/** Every table with data worth backing up, in the order they are restored. */
export const DATA_TABLES = [
  'users',
  'rooms',
  'books',
  'messages',
  'site_admins',
  'highlights',
  'turns',
  'attendance',
  'bookmarks',
] as const;

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || !value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

const str = (v: unknown) => (v === null || v === undefined ? null : String(v));
const num = (v: unknown) => Number(v ?? 0);

function rowToUser(row: Row): UserRecord {
  return {
    id: String(row.id),
    username: String(row.username),
    displayName: String(row.display_name),
    avatarUrl: str(row.avatar_url),
    roleAdmin: num(row.is_admin) === 1,
    isAdmin: num(row.is_admin) === 1,
    sessionVersion: num(row.session_version),
  };
}

function rowToHighlight(row: Row): BookHighlight {
  return {
    id: String(row.id),
    bookId: String(row.book_id),
    color: String(row.color) as HighlightColor,
    anchor: parseJson<HighlightAnchor>(row.anchor, { kind: 'text', page: 1, start: 0, end: 0 }),
    text: String(row.text ?? ''),
    label: String(row.label ?? ''),
    note: String(row.note ?? ''),
    createdBy: String(row.created_by),
    createdByName: String(row.created_by_name),
    createdAt: num(row.created_at),
  };
}

function rowToRoom(row: Row): RoomRecord {
  const state = parseJson<Partial<PersistedTurnState>>(row.state, {});
  return {
    id: String(row.id),
    name: String(row.name),
    description: String(row.description ?? ''),
    ownerId: String(row.owner_id),
    activeBookId: str(row.active_book_id),
    webhookUrl: str(row.webhook_url),
    inviteCode: String(row.invite_code ?? ''),
    settings: { ...DEFAULT_ROOM_SETTINGS, ...parseJson<Partial<RoomSettings>>(row.settings, {}) },
    state: {
      queue: Array.isArray(state.queue) ? state.queue : [],
      reader: typeof state.reader === 'string' ? state.reader : null,
      turnStartedAt: typeof state.turnStartedAt === 'number' ? state.turnStartedAt : null,
      turnMs: typeof state.turnMs === 'number' ? state.turnMs : 0,
      session: state.session && typeof state.session.id === 'string' ? state.session : null,
      moderators: Array.isArray(state.moderators) ? state.moderators : [],
      banned: Array.isArray(state.banned) ? state.banned : [],
      guests: Array.isArray(state.guests) ? state.guests : [],
    },
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
  };
}

function rowToBook(row: Row): BookRecord {
  return {
    id: String(row.id),
    roomId: String(row.room_id),
    title: String(row.title),
    author: str(row.author),
    format: String(row.format) as BookFormat,
    pageCount: row.page_count === null || row.page_count === undefined ? null : num(row.page_count),
    storageKey: String(row.storage_key),
    size: num(row.size),
    uploadedBy: String(row.uploaded_by),
    position: parseJson<Position | null>(row.position, null),
    createdAt: num(row.created_at),
  };
}

/** Shortens a quoted message to one line. */
export function excerpt(body: string) {
  const line = body.replace(/\s+/g, ' ').trim();
  return line.length > 140 ? `${line.slice(0, 139)}…` : line;
}

function rowToMessage(row: Row): ChatMessage {
  return {
    replyTo: row.reply_to
      ? {
          id: String(row.reply_to),
          authorName: str(row.quoted_author),
          excerpt: row.quoted_body ? excerpt(String(row.quoted_body)) : '',
        }
      : null,
    editedAt: row.edited_at ? num(row.edited_at) : null,
    id: String(row.id),
    kind: row.kind === 'system' ? 'system' : 'user',
    userId: str(row.user_id),
    authorName: String(row.author_name),
    authorAvatar: str(row.author_avatar),
    body: String(row.body),
    createdAt: num(row.created_at),
  };
}

export class Database {
  constructor(readonly client: Client) {}

  static async open(url: string, authToken?: string): Promise<Database> {
    if (url.startsWith('file:')) {
      mkdirSync(path.dirname(url.slice('file:'.length)), { recursive: true });
    }
    const client = createClient({ url, authToken });
    const db = new Database(client);
    await db.migrate();
    return db;
  }

  async migrate() {
    await this.client.batch(SCHEMA, 'write');
    const tables = [...new Set(ADDED_COLUMNS.map(([table]) => table))];
    const existing = new Map(await Promise.all(tables.map(async (t) => [t, new Set(await this.columns(t))] as const)));
    for (const [table, column, definition] of ADDED_COLUMNS) {
      if (!existing.get(table)!.has(column)) await this.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
    // Rooms from before private rooms existed get an invite code too.
    await this.run("UPDATE rooms SET invite_code = lower(hex(randomblob(9))) WHERE invite_code IS NULL OR invite_code = ''");
    await this.cleanupImportedNames();
  }

  /** Column names of a table. */
  async columns(table: string): Promise<string[]> {
    return (await this.all(`PRAGMA table_info(${table})`)).map((r) => String(r.name));
  }

  /**
   * Early versions used the raw download file name as the book title and room name
   * ("A Man Called Ove A Novel -- Fredrik Backman -- 064e81… -- Anna's Archive").
   * Tidy those up once; names people chose themselves are left alone.
   */
  private async cleanupImportedNames() {
    const statements: { sql: string; args: InValue[] }[] = [];
    for (const row of await this.all('SELECT id, title, author FROM books')) {
      const title = String(row.title);
      if (!looksLikeRawFilename(title)) continue;
      const parsed = parseBookFilename(title);
      statements.push({
        sql: 'UPDATE books SET title = ?, author = ? WHERE id = ?',
        args: [parsed.title.slice(0, LIMITS.bookTitle), str(row.author) ?? parsed.author, String(row.id)],
      });
    }
    for (const row of await this.all('SELECT id, name FROM rooms')) {
      const name = String(row.name);
      if (!looksLikeRawFilename(name)) continue;
      statements.push({
        sql: 'UPDATE rooms SET name = ? WHERE id = ?',
        args: [parseBookFilename(name).title.slice(0, LIMITS.roomName), String(row.id)],
      });
    }
    if (statements.length) {
      await this.client.batch(statements, 'write');
      console.log(`[db] Tidied ${statements.length} book/room name(s) that were raw file names.`);
    }
  }

  async close() {
    this.client.close();
  }

  private async all(sql: string, args: InValue[] = []): Promise<Row[]> {
    return (await this.client.execute({ sql, args })).rows;
  }

  private async run(sql: string, args: InValue[] = []) {
    return this.client.execute({ sql, args });
  }

  // ---- users ---------------------------------------------------------------

  async upsertUser(user: UserRecord): Promise<void> {
    const now = Date.now();
    await this.run(
      `INSERT INTO users (id, username, display_name, avatar_url, is_admin, created_at, last_login_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET username = excluded.username, display_name = excluded.display_name,
         avatar_url = excluded.avatar_url, is_admin = excluded.is_admin, last_login_at = excluded.last_login_at`,
      [user.id, user.username, user.displayName, user.avatarUrl, user.roleAdmin ? 1 : 0, now, now],
    );
  }

  async getUser(id: string): Promise<UserRecord | null> {
    const [row] = await this.all('SELECT * FROM users WHERE id = ?', [id]);
    return row ? rowToUser(row) : null;
  }

  async getUsers(ids: string[]): Promise<UserRecord[]> {
    if (ids.length === 0) return [];
    const rows = await this.all(`SELECT * FROM users WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
    return rows.map(rowToUser);
  }

  /** Invalidates every session cookie of a user. */
  async bumpSessionVersion(id: string): Promise<void> {
    await this.run('UPDATE users SET session_version = session_version + 1 WHERE id = ?', [id]);
  }

  // ---- rooms ---------------------------------------------------------------

  async createRoom(room: RoomRecord): Promise<void> {
    await this.run(
      `INSERT INTO rooms (id, name, description, owner_id, active_book_id, invite_code, settings, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        room.id,
        room.name,
        room.description,
        room.ownerId,
        room.activeBookId,
        room.inviteCode,
        JSON.stringify(room.settings),
        JSON.stringify(room.state),
        room.createdAt,
        room.updatedAt,
      ],
    );
  }

  async saveRoom(room: RoomRecord): Promise<void> {
    await this.run(
      `UPDATE rooms SET name = ?, description = ?, owner_id = ?, active_book_id = ?, webhook_url = ?, invite_code = ?,
         settings = ?, state = ?, updated_at = ?
       WHERE id = ?`,
      [
        room.name,
        room.description,
        room.ownerId,
        room.activeBookId,
        room.webhookUrl,
        room.inviteCode,
        JSON.stringify(room.settings),
        JSON.stringify(room.state),
        room.updatedAt,
        room.id,
      ],
    );
  }

  async getRoom(id: string): Promise<RoomRecord | null> {
    const [row] = await this.all('SELECT * FROM rooms WHERE id = ?', [id]);
    return row ? rowToRoom(row) : null;
  }

  async listRooms(): Promise<
    (RoomRecord & {
      ownerName: string | null;
      bookCount: number;
      bookTitle: string | null;
      bookFormat: BookFormat | null;
      bookAuthor: string | null;
      bookPosition: Position | null;
      bookPageCount: number | null;
    })[]
  > {
    const rows = await this.all(
      `SELECT r.*, u.display_name AS owner_name, ab.title AS book_title, ab.format AS book_format,
         ab.author AS book_author, ab.position AS book_position, ab.page_count AS book_page_count,
         (SELECT COUNT(*) FROM books b WHERE b.room_id = r.id) AS book_count
       FROM rooms r
       LEFT JOIN users u ON u.id = r.owner_id
       LEFT JOIN books ab ON ab.id = r.active_book_id
       ORDER BY r.updated_at DESC LIMIT 200`,
    );
    return rows.map((row) => ({
      ...rowToRoom(row),
      ownerName: str(row.owner_name),
      bookCount: num(row.book_count),
      bookTitle: str(row.book_title),
      bookFormat: (str(row.book_format) as BookFormat | null) ?? null,
      bookAuthor: str(row.book_author),
      bookPosition: parseJson<Position | null>(row.book_position, null),
      bookPageCount: row.book_page_count === null || row.book_page_count === undefined ? null : num(row.book_page_count),
    }));
  }

  async countRoomsOwnedBy(userId: string): Promise<number> {
    const [row] = await this.all('SELECT COUNT(*) AS n FROM rooms WHERE owner_id = ?', [userId]);
    return num(row?.n);
  }

  async deleteRoom(id: string): Promise<void> {
    await this.client.batch(
      [
        { sql: 'DELETE FROM messages WHERE room_id = ?', args: [id] },
        { sql: 'DELETE FROM highlights WHERE room_id = ?', args: [id] },
        { sql: 'DELETE FROM turns WHERE room_id = ?', args: [id] },
        { sql: 'DELETE FROM attendance WHERE room_id = ?', args: [id] },
        { sql: 'DELETE FROM bookmarks WHERE book_id IN (SELECT id FROM books WHERE room_id = ?)', args: [id] },
        { sql: 'DELETE FROM books WHERE room_id = ?', args: [id] },
        { sql: 'DELETE FROM rooms WHERE id = ?', args: [id] },
      ],
      'write',
    );
  }

  // ---- books ---------------------------------------------------------------

  async createBook(book: BookRecord): Promise<void> {
    await this.run(
      `INSERT INTO books (id, room_id, title, author, format, storage_key, size, uploaded_by, position, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        book.id,
        book.roomId,
        book.title,
        book.author,
        book.format,
        book.storageKey,
        book.size,
        book.uploadedBy,
        book.position ? JSON.stringify(book.position) : null,
        book.createdAt,
      ],
    );
  }

  async getBook(id: string): Promise<BookRecord | null> {
    const [row] = await this.all('SELECT * FROM books WHERE id = ?', [id]);
    return row ? rowToBook(row) : null;
  }

  async listBooks(roomId: string): Promise<BookRecord[]> {
    const rows = await this.all('SELECT * FROM books WHERE room_id = ? ORDER BY created_at ASC', [roomId]);
    return rows.map(rowToBook);
  }

  async setBookPageCount(id: string, pageCount: number): Promise<void> {
    await this.run('UPDATE books SET page_count = ? WHERE id = ?', [pageCount, id]);
  }

  // ---- turn history ------------------------------------------------------------

  async addTurn(turn: TurnRecord): Promise<void> {
    await this.run(
      `INSERT INTO turns (id, room_id, book_id, user_id, user_name, started_at, ended_at, active_ms, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [turn.id, turn.roomId, turn.bookId, turn.userId, turn.userName, turn.startedAt, turn.endedAt, turn.activeMs, turn.reason],
    );
  }

  /** Reading time per person in a room, optionally for one book. Passes don't count as reading. */
  async turnStats(roomId: string, bookId: string | null): Promise<TurnStatRow[]> {
    const rows = await this.all(
      `SELECT user_id, MAX(user_name) AS user_name,
         SUM(CASE WHEN reason = 'passed' THEN 0 ELSE 1 END) AS turns,
         SUM(CASE WHEN reason = 'passed' THEN 1 ELSE 0 END) AS passes,
         SUM(CASE WHEN reason = 'passed' THEN 0 ELSE COALESCE(active_ms, ended_at - started_at) END) AS ms,
         MAX(CASE WHEN reason = 'passed' THEN NULL ELSE ended_at END) AS last_read
       FROM turns WHERE room_id = ? AND (? IS NULL OR book_id = ?)
       GROUP BY user_id`,
      [roomId, bookId, bookId],
    );
    return rows.map((r) => ({
      userId: String(r.user_id),
      userName: String(r.user_name),
      turns: num(r.turns),
      passes: num(r.passes),
      ms: num(r.ms),
      lastReadAt: r.last_read === null || r.last_read === undefined ? null : num(r.last_read),
    }));
  }

  // ---- attendance ----------------------------------------------------------------

  /** Adds present time per person to a reading session. */
  async addAttendance(sessionId: string, roomId: string, people: { userId: string; userName: string; ms: number }[]) {
    if (!people.length) return;
    await this.client.batch(
      people.map((p) => ({
        sql: `INSERT INTO attendance (session_id, room_id, user_id, user_name, ms) VALUES (?, ?, ?, ?, ?)
              ON CONFLICT(session_id, user_id) DO UPDATE SET ms = ms + excluded.ms, user_name = excluded.user_name`,
        args: [sessionId, roomId, p.userId, p.userName, Math.round(p.ms)],
      })),
      'write',
    );
  }

  /** Counts sessions where someone was present for at least `minMs`. */
  async attendance(roomId: string, minMs: number): Promise<{ sessions: number; people: AttendanceRow[] }> {
    const [total] = await this.all('SELECT COUNT(DISTINCT session_id) AS n FROM attendance WHERE room_id = ? AND ms >= ?', [roomId, minMs]);
    const rows = await this.all(
      `SELECT user_id, MAX(user_name) AS user_name, COUNT(*) AS sessions, SUM(ms) AS ms
       FROM attendance WHERE room_id = ? AND ms >= ? GROUP BY user_id ORDER BY sessions DESC, ms DESC LIMIT 200`,
      [roomId, minMs],
    );
    return {
      sessions: num(total?.n),
      people: rows.map((r) => ({ userId: String(r.user_id), userName: String(r.user_name), sessions: num(r.sessions), ms: num(r.ms) })),
    };
  }

  // ---- personal bookmarks -----------------------------------------------------------

  async listBookmarks(userId: string, bookId: string): Promise<Bookmark[]> {
    const rows = await this.all('SELECT * FROM bookmarks WHERE book_id = ? AND user_id = ? ORDER BY created_at ASC', [bookId, userId]);
    return rows.map((row) => ({
      id: String(row.id),
      bookId: String(row.book_id),
      position: parseJson<Position>(row.position, { kind: 'page', page: 1 }),
      label: String(row.label ?? ''),
      quote: String(row.quote ?? ''),
      note: String(row.note ?? ''),
      createdAt: num(row.created_at),
    }));
  }

  async addBookmark(userId: string, b: Bookmark): Promise<void> {
    await this.run(
      'INSERT INTO bookmarks (id, user_id, book_id, position, label, quote, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [b.id, userId, b.bookId, JSON.stringify(b.position), b.label, b.quote, b.note, b.createdAt],
    );
  }

  /** Both only touch the user's own bookmarks; false means there was none with that ID. */
  async updateBookmarkNote(userId: string, id: string, note: string): Promise<boolean> {
    return (await this.run('UPDATE bookmarks SET note = ? WHERE id = ? AND user_id = ?', [note, id, userId])).rowsAffected > 0;
  }

  async deleteBookmark(userId: string, id: string): Promise<boolean> {
    return (await this.run('DELETE FROM bookmarks WHERE id = ? AND user_id = ?', [id, userId])).rowsAffected > 0;
  }

  // ---- storage use --------------------------------------------------------------------

  async storageUse(userId?: string): Promise<{ total: number; mine: number; books: number; rooms: number }> {
    const [row] = await this.all(
      `SELECT COALESCE(SUM(size), 0) AS total, COUNT(*) AS books,
         COALESCE(SUM(CASE WHEN uploaded_by = ? THEN size ELSE 0 END), 0) AS mine,
         (SELECT COUNT(*) FROM rooms) AS rooms
       FROM books`,
      [userId ?? ''],
    );
    return { total: num(row?.total), mine: num(row?.mine), books: num(row?.books), rooms: num(row?.rooms) };
  }

  /** Storage keys of all books, to tell leftovers apart from real files. */
  async storageKeys(): Promise<Set<string>> {
    return new Set((await this.all('SELECT storage_key FROM books')).map((r) => String(r.storage_key)));
  }

  // ---- error log ------------------------------------------------------------------------

  async logError(e: { id: string; source: string; message: string; detail: string }): Promise<void> {
    const now = Date.now();
    await this.run(
      `INSERT INTO error_log (id, source, message, detail, count, first_at, last_at) VALUES (?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET count = count + 1, detail = excluded.detail, last_at = excluded.last_at`,
      [e.id, e.source, e.message, e.detail, now, now],
    );
  }

  async listErrors(limit = 50): Promise<ErrorRow[]> {
    const rows = await this.all('SELECT * FROM error_log ORDER BY last_at DESC LIMIT ?', [limit]);
    return rows.map((r) => ({
      id: String(r.id),
      source: String(r.source),
      message: String(r.message),
      detail: String(r.detail ?? ''),
      count: num(r.count),
      lastAt: num(r.last_at),
    }));
  }

  async clearErrors(): Promise<void> {
    await this.run('DELETE FROM error_log');
  }

  /** Drops errors nobody has seen again for a while and stale dictionary answers. */
  async pruneLogs(now = Date.now()): Promise<void> {
    await this.run('DELETE FROM error_log WHERE last_at < ?', [now - 30 * 86_400_000]);
    await this.run('DELETE FROM dictionary_cache WHERE fetched_at < ?', [now - 180 * 86_400_000]);
  }

  async updateBookDetails(id: string, title: string, author: string | null): Promise<void> {
    await this.run('UPDATE books SET title = ?, author = ? WHERE id = ?', [title, author, id]);
  }

  async saveBookPosition(id: string, position: Position | null): Promise<void> {
    await this.run('UPDATE books SET position = ? WHERE id = ?', [position ? JSON.stringify(position) : null, id]);
  }

  async deleteBook(id: string): Promise<void> {
    await this.client.batch(
      [
        { sql: 'DELETE FROM highlights WHERE book_id = ?', args: [id] },
        { sql: 'DELETE FROM bookmarks WHERE book_id = ?', args: [id] },
        { sql: 'DELETE FROM books WHERE id = ?', args: [id] },
      ],
      'write',
    );
  }

  // ---- highlights ------------------------------------------------------------

  async listHighlights(bookId: string): Promise<BookHighlight[]> {
    const rows = await this.all('SELECT * FROM highlights WHERE book_id = ? ORDER BY created_at ASC', [bookId]);
    return rows.map(rowToHighlight);
  }

  async addHighlight(roomId: string, h: BookHighlight): Promise<void> {
    await this.run(
      `INSERT INTO highlights (id, book_id, room_id, color, anchor, text, label, note, created_by, created_by_name, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [h.id, h.bookId, roomId, h.color, JSON.stringify(h.anchor), h.text, h.label, h.note, h.createdBy, h.createdByName, h.createdAt],
    );
  }

  async updateHighlightNote(id: string, note: string): Promise<void> {
    await this.run('UPDATE highlights SET note = ? WHERE id = ?', [note, id]);
  }

  async deleteHighlight(id: string): Promise<void> {
    await this.run('DELETE FROM highlights WHERE id = ?', [id]);
  }

  // ---- site admins -----------------------------------------------------------

  async listSiteAdmins(): Promise<SiteAdminRecord[]> {
    const rows = await this.all('SELECT * FROM site_admins ORDER BY created_at ASC');
    return rows.map((row) => ({ userId: String(row.user_id), addedBy: String(row.added_by), createdAt: num(row.created_at) }));
  }

  async addSiteAdmin(userId: string, addedBy: string): Promise<void> {
    await this.run('INSERT OR IGNORE INTO site_admins (user_id, added_by, created_at) VALUES (?, ?, ?)', [
      userId,
      addedBy,
      Date.now(),
    ]);
  }

  async removeSiteAdmin(userId: string): Promise<void> {
    await this.run('DELETE FROM site_admins WHERE user_id = ?', [userId]);
  }

  // ---- dictionary cache ------------------------------------------------------

  async getCached(key: string): Promise<{ data: string | null; fetchedAt: number } | null> {
    const [row] = await this.all('SELECT data, fetched_at FROM dictionary_cache WHERE key = ?', [key]);
    return row ? { data: str(row.data), fetchedAt: num(row.fetched_at) } : null;
  }

  async putCached(key: string, data: string | null): Promise<void> {
    await this.run('INSERT OR REPLACE INTO dictionary_cache (key, data, fetched_at) VALUES (?, ?, ?)', [key, data, Date.now()]);
  }

  // ---- book file chunks (database storage driver) ----------------------------

  async writeChunks(storageKey: string, startIndex: number, chunks: Uint8Array[]): Promise<void> {
    await this.client.batch(
      chunks.map((data, i) => ({
        sql: 'INSERT OR REPLACE INTO book_chunks (storage_key, idx, data) VALUES (?, ?, ?)',
        args: [storageKey, startIndex + i, data],
      })),
      'write',
    );
  }

  async readChunks(storageKey: string, fromIndex: number, limit: number): Promise<Uint8Array[]> {
    const rows = await this.all(
      'SELECT data FROM book_chunks WHERE storage_key = ? AND idx >= ? ORDER BY idx ASC LIMIT ?',
      [storageKey, fromIndex, limit],
    );
    return rows.map((row) => {
      const data = row.data as ArrayBuffer | Uint8Array;
      return data instanceof Uint8Array ? data : new Uint8Array(data);
    });
  }

  /** Summary of a stored file's pieces: `smallestInner` is the smallest one that isn't the last. */
  async chunkLayout(storageKey: string): Promise<{ count: number; bytes: number; smallestInner: number | null }> {
    const [row] = await this.all(
      `SELECT COUNT(*) AS n, COALESCE(SUM(length(data)), 0) AS bytes,
         MIN(CASE WHEN idx < (SELECT MAX(idx) FROM book_chunks WHERE storage_key = ?) THEN length(data) END) AS smallest_inner
       FROM book_chunks WHERE storage_key = ?`,
      [storageKey, storageKey],
    );
    return { count: num(row?.n), bytes: num(row?.bytes), smallestInner: row?.smallest_inner == null ? null : num(row.smallest_inner) };
  }

  async chunkKeys(): Promise<string[]> {
    return (await this.all('SELECT DISTINCT storage_key FROM book_chunks')).map((r) => String(r.storage_key));
  }

  async deleteChunks(storageKey: string): Promise<void> {
    await this.run('DELETE FROM book_chunks WHERE storage_key = ?', [storageKey]);
  }

  // ---- chat ----------------------------------------------------------------

  async addMessage(roomId: string, message: ChatMessage): Promise<void> {
    await this.run(
      `INSERT INTO messages (id, room_id, kind, user_id, author_name, author_avatar, body, reply_to, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        message.id,
        roomId,
        message.kind,
        message.userId,
        message.authorName,
        message.authorAvatar,
        message.body,
        message.replyTo?.id ?? null,
        message.createdAt,
      ],
    );
  }

  async recentMessages(roomId: string, limit: number): Promise<ChatMessage[]> {
    const rows = await this.all(
      `SELECT m.*, q.author_name AS quoted_author, q.body AS quoted_body
       FROM messages m LEFT JOIN messages q ON q.id = m.reply_to
       WHERE m.room_id = ? ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?`,
      [roomId, limit],
    );
    return rows.map(rowToMessage).reverse();
  }

  /** The `limit` messages just before `beforeId`, oldest first. */
  async olderMessages(roomId: string, beforeId: string, limit: number): Promise<ChatMessage[]> {
    const rows = await this.all(
      `SELECT m.*, q.author_name AS quoted_author, q.body AS quoted_body
       FROM messages m JOIN messages b ON b.id = ? AND b.room_id = m.room_id LEFT JOIN messages q ON q.id = m.reply_to
       WHERE m.room_id = ? AND (m.created_at < b.created_at OR (m.created_at = b.created_at AND m.rowid < b.rowid))
       ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?`,
      [beforeId, roomId, limit],
    );
    return rows.map(rowToMessage).reverse();
  }

  async getMessage(id: string): Promise<(ChatMessage & { roomId: string }) | null> {
    const [row] = await this.all('SELECT * FROM messages WHERE id = ?', [id]);
    return row ? { ...rowToMessage(row), roomId: String(row.room_id) } : null;
  }

  async editMessage(id: string, body: string, editedAt: number): Promise<void> {
    await this.run('UPDATE messages SET body = ?, edited_at = ? WHERE id = ?', [body, editedAt, id]);
  }

  async deleteMessage(id: string): Promise<void> {
    await this.run('DELETE FROM messages WHERE id = ?', [id]);
  }

  /** Keeps only the newest `keep` messages of a room. */
  async pruneMessages(roomId: string, keep: number): Promise<void> {
    await this.run(
      `DELETE FROM messages WHERE room_id = ? AND id NOT IN (
         SELECT id FROM messages WHERE room_id = ? ORDER BY created_at DESC LIMIT ?
       )`,
      [roomId, roomId, keep],
    );
  }
}
