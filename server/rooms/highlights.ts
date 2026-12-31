import {
  HIGHLIGHT_COLORS,
  HIGHLIGHT_LIMITS,
  LIMITS,
  type BookHighlight,
  type HighlightColor,
} from '../../shared/types.js';
import type { UserRecord } from '../db.js';
import { channel, cleanLine, cleanText, newId, UserError, type RoomContext } from './common.js';
import type { LiveRoom } from './room.js';
import { validateAnchor } from './validate.js';

/** Highlights shared with the whole room. Everyone sees them, moderators edit them. */
export class RoomHighlights {
  /** Per book, loaded on first use. */
  private cache = new Map<string, BookHighlight[]>();

  constructor(
    private readonly room: LiveRoom,
    private readonly ctx: RoomContext,
  ) {}

  async list(bookId: string | null | undefined): Promise<BookHighlight[]> {
    if (!bookId) return [];
    let list = this.cache.get(bookId);
    if (!list) {
      list = await this.ctx.db.listHighlights(bookId);
      this.cache.set(bookId, list);
    }
    return list;
  }

  forget(bookId: string) {
    this.cache.delete(bookId);
  }

  private find(id: unknown) {
    for (const [bookId, list] of this.cache) {
      const index = list.findIndex((h) => h.id === id);
      if (index >= 0) return { bookId, list, index, highlight: list[index] };
    }
    throw new UserError('That highlight no longer exists.');
  }

  /** Sends the open book's highlights to everyone. */
  async announce() {
    const bookId = this.room.record.activeBookId;
    if (!bookId) return;
    this.ctx.io.to(channel(this.room.id)).emit('highlights:set', { bookId, highlights: await this.list(bookId) });
  }

  async add(user: UserRecord, payload: Record<string, unknown> | undefined): Promise<BookHighlight> {
    if (!this.room.isMod(user.id)) throw new UserError('Only moderators can highlight.');
    const book = this.room.activeBook;
    if (!book || book.id !== payload?.bookId) throw new UserError('That book is not open in this room.');
    const color = String(payload.color) as HighlightColor;
    if (!Object.hasOwn(HIGHLIGHT_COLORS, color)) throw new UserError('Unknown highlight colour.');
    const anchor = validateAnchor(payload.anchor, book.format);
    if (!anchor) throw new UserError('Invalid highlight.');
    const list = await this.list(book.id);
    if (list.length >= HIGHLIGHT_LIMITS.perBook) throw new UserError('This book has too many highlights already.');
    const highlight: BookHighlight = {
      id: newId(),
      bookId: book.id,
      color,
      anchor,
      text: cleanLine(payload.text, HIGHLIGHT_LIMITS.text),
      label: cleanLine(payload.label, 120) || (anchor.kind === 'cfi' ? '' : `Page ${anchor.page}`),
      note: '',
      createdBy: user.id,
      createdByName: user.displayName,
      createdAt: Date.now(),
    };
    await this.ctx.db.addHighlight(this.room.id, highlight);
    list.push(highlight);
    this.ctx.io.to(channel(this.room.id)).emit('highlight:added', highlight);
    return highlight;
  }

  async setNote(user: UserRecord, id: unknown, note: unknown) {
    if (!this.room.isMod(user.id)) throw new UserError('Only moderators can add notes to highlights.');
    const { highlight } = this.find(id);
    const text = cleanText(note, LIMITS.highlightNote);
    await this.ctx.db.updateHighlightNote(highlight.id, text);
    highlight.note = text;
    this.ctx.io.to(channel(this.room.id)).emit('highlight:updated', highlight);
  }

  async remove(user: UserRecord, id: unknown) {
    if (!this.room.isMod(user.id)) throw new UserError('Only moderators can remove highlights.');
    const { bookId, highlight } = this.find(id);
    await this.ctx.db.deleteHighlight(highlight.id);
    const list = this.cache.get(bookId);
    const index = list?.indexOf(highlight) ?? -1;
    if (index >= 0) list!.splice(index, 1);
    this.ctx.io.to(channel(this.room.id)).emit('highlight:removed', { id: highlight.id, bookId });
  }
}
