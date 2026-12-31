import type { Database } from '../db.js';
import type { Attendance, ReaderStat } from '../../shared/types.js';
import { newId } from './common.js';

export type TurnEndReason = 'finished' | 'passed' | 'skipped' | 'disconnected' | 'handed' | 'paused' | 'removed' | 'ended';

/** A gap this long without anyone reading makes the next turn a new session. */
const SESSION_GAP_MS = 30 * 60_000;
/** Being around for less than this doesn't count as attending. */
const ATTENDED_MS = 60_000;
/** The log ticks once a minute; a longer gap means the server itself was suspended. */
const MAX_STEP_MS = 5 * 60_000;

interface Turn {
  userId: string;
  startedAt: number;
  bookId: string | null;
  /** Time read so far, counted only while the reader is connected. */
  ms: number;
}

interface People {
  name(userId: string): string;
  isOnline(userId: string): boolean;
  online(): Iterable<string>;
}

/**
 * Keeps a room's history: who read and for how long, and who was there to listen.
 * Time only passes in small observed steps while the reader is connected, so outages,
 * restarts and closed laptops are never counted as reading.
 */
export class ReadingLog {
  private turn: Turn | null = null;
  private countedUntil: number | null = null;
  /** Present time per person that hasn't been written to the database yet. */
  private presence = new Map<string, number>();
  session: { id: string; lastAt: number } | null;

  constructor(
    private readonly db: Database,
    private readonly roomId: string,
    private readonly people: People,
    restored: { turn: Turn | null; session: { id: string; lastAt: number } | null },
    private readonly onError: (err: unknown) => void,
  ) {
    this.turn = restored.turn;
    this.session = restored.session;
  }

  get reading() {
    return this.turn !== null;
  }

  /** Time read in the current turn. */
  get turnMs() {
    return this.turn?.ms ?? 0;
  }

  /** Books the time since the last call. Call this before anyone joins, leaves or starts reading. */
  count(now = Date.now()) {
    const running = this.turn !== null && this.people.isOnline(this.turn.userId);
    if (running && this.turn && this.countedUntil !== null) {
      const step = Math.min(MAX_STEP_MS, Math.max(0, now - this.countedUntil));
      this.turn.ms += step;
      for (const id of this.people.online()) this.presence.set(id, (this.presence.get(id) ?? 0) + step);
      if (this.session) this.session.lastAt = now;
    }
    this.countedUntil = running ? now : null;
  }

  /** Restarts the clock after someone's presence changed. */
  resume(now = Date.now()) {
    if (this.countedUntil === null && this.turn && this.people.isOnline(this.turn.userId)) this.countedUntil = now;
  }

  /**
   * Follows the room's turn state. Returns who just started reading, and whether that
   * starts a new session.
   */
  update(
    reader: string | null,
    startedAt: number | null,
    bookId: string | null,
    reason: TurnEndReason,
    now = Date.now(),
  ): { readerId: string; sessionStart: boolean } | null {
    const current = this.turn;
    if (current && current.userId === reader && current.startedAt === startedAt) return null;
    this.count(now);
    if (current) {
      this.db
        .addTurn({
          id: newId(),
          roomId: this.roomId,
          bookId: current.bookId,
          userId: current.userId,
          userName: this.people.name(current.userId),
          startedAt: current.startedAt,
          endedAt: now,
          activeMs: Math.round(current.ms),
          reason,
        })
        .catch(this.onError);
      if (this.session) this.session.lastAt = now;
      void this.flush();
    }
    this.turn = null;
    this.countedUntil = null;
    if (!reader || !startedAt) return null;
    const sessionStart = !this.session || now - this.session.lastAt > SESSION_GAP_MS;
    if (sessionStart || !this.session) this.session = { id: newId(), lastAt: now };
    this.turn = { userId: reader, startedAt, bookId, ms: 0 };
    this.resume(now);
    return { readerId: reader, sessionStart };
  }

  /** Writes collected attendance to the database. */
  async flush() {
    if (!this.session || this.presence.size === 0) return;
    const people = [...this.presence].filter(([, ms]) => ms > 0).map(([userId, ms]) => ({ userId, userName: this.people.name(userId), ms }));
    this.presence.clear();
    await this.db.addAttendance(this.session.id, this.roomId, people).catch(this.onError);
  }

  /** Reading time per person (one book, or everything when `bookId` is null), including the turn in progress. */
  async stats(bookId: string | null): Promise<Omit<ReaderStat, 'avatarUrl'>[]> {
    this.count();
    const rows = await this.db.turnStats(this.roomId, bookId);
    const byUser = new Map(rows.map((r) => [r.userId, { ...r }]));
    const live = this.turn;
    if (live && (bookId === null || live.bookId === bookId)) {
      const row = byUser.get(live.userId) ?? {
        userId: live.userId,
        userName: this.people.name(live.userId),
        turns: 0,
        passes: 0,
        ms: 0,
        lastReadAt: null,
      };
      row.turns += 1;
      row.ms += live.ms;
      row.lastReadAt = Date.now();
      byUser.set(live.userId, row);
    }
    return [...byUser.values()]
      .map((r) => ({
        userId: r.userId,
        name: r.userName,
        turns: r.turns,
        passes: r.passes,
        seconds: Math.round(r.ms / 1000),
        lastReadAt: r.lastReadAt,
      }))
      .sort((a, b) => b.seconds - a.seconds);
  }

  async attendance(): Promise<{ sessions: number; people: Omit<Attendance['people'][number], 'avatarUrl'>[] }> {
    this.count();
    await this.flush();
    const { sessions, people } = await this.db.attendance(this.roomId, ATTENDED_MS);
    return {
      sessions,
      people: people.map((p) => ({ userId: p.userId, name: p.userName, sessions: p.sessions, seconds: Math.round(p.ms / 1000) })),
    };
  }
}
