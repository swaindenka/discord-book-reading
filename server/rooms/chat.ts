import { LIMITS, type ChatMessage } from '../../shared/types.js';
import { excerpt, type UserRecord } from '../db.js';
import { channel, newId, UserError, type RoomContext } from './common.js';
import type { LiveRoom } from './room.js';

const WINDOW_MS = 10_000;
const MAX_IN_WINDOW = 8;
const KEEP_MESSAGES = 5000;

/** A room's chat: people's messages plus system lines like "Alice finished their turn". */
export class RoomChat {
  private recent = new Map<string, number[]>();
  private stored = 0;

  constructor(
    private readonly room: LiveRoom,
    private readonly ctx: RoomContext,
  ) {}

  async system(body: string) {
    await this.store({
      id: newId(),
      kind: 'system',
      userId: null,
      authorName: 'System',
      authorAvatar: null,
      body,
      createdAt: Date.now(),
      replyTo: null,
      editedAt: null,
    });
  }

  private async store(message: ChatMessage) {
    this.ctx.io.to(channel(this.room.id)).emit('chat:message', message);
    try {
      await this.ctx.db.addMessage(this.room.id, message);
      if (++this.stored % 100 === 0) await this.ctx.db.pruneMessages(this.room.id, KEEP_MESSAGES);
    } catch (err) {
      this.ctx.errors.record('chat', err);
    }
  }

  private body(raw: unknown) {
    const body = typeof raw === 'string' ? raw.replace(/\r\n/g, '\n').trim() : '';
    if (!body) throw new UserError('Message is empty.');
    if (body.length > LIMITS.chatMessage) throw new UserError(`Messages can be up to ${LIMITS.chatMessage} characters.`);
    return body;
  }

  private async find(id: unknown) {
    const message = typeof id === 'string' ? await this.ctx.db.getMessage(id) : null;
    if (!message || message.roomId !== this.room.id) throw new UserError('Unknown message.');
    return message;
  }

  private throttle(userId: string) {
    const now = Date.now();
    const recent = (this.recent.get(userId) ?? []).filter((t) => now - t < WINDOW_MS);
    if (recent.length >= MAX_IN_WINDOW) throw new UserError('Slow down a little.');
    recent.push(now);
    this.recent.set(userId, recent);
  }

  async send(user: UserRecord, rawBody: unknown, replyTo?: unknown) {
    const body = this.body(rawBody);
    this.throttle(user.id);
    const quoted = replyTo ? await this.find(replyTo) : null;
    await this.store({
      id: newId(),
      kind: 'user',
      userId: user.id,
      authorName: user.displayName,
      authorAvatar: user.avatarUrl,
      body,
      createdAt: Date.now(),
      replyTo: quoted ? { id: quoted.id, authorName: quoted.authorName, excerpt: excerpt(quoted.body) } : null,
      editedAt: null,
    });
  }

  async edit(user: UserRecord, id: unknown, rawBody: unknown) {
    const body = this.body(rawBody);
    const message = await this.find(id);
    if (message.userId !== user.id) throw new UserError('You can only edit your own messages.');
    if (message.body === body) return;
    this.throttle(user.id);
    const editedAt = Date.now();
    await this.ctx.db.editMessage(message.id, body, editedAt);
    this.ctx.io.to(channel(this.room.id)).emit('chat:edited', { id: message.id, body, editedAt });
  }

  async delete(user: UserRecord, id: unknown) {
    const message = await this.find(id);
    if (message.userId !== user.id && !this.room.isMod(user.id)) throw new UserError('You can only delete your own messages.');
    await this.ctx.db.deleteMessage(message.id);
    this.ctx.io.to(channel(this.room.id)).emit('chat:deleted', { id: message.id });
  }

  async older(before: unknown) {
    if (typeof before !== 'string') throw new UserError('Unknown message.');
    const messages = await this.ctx.db.olderMessages(this.room.id, before, LIMITS.chatPage);
    return { messages, more: messages.length === LIMITS.chatPage };
  }
}
