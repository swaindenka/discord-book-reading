import type { UserRecord } from '../db.js';
import { escapeMarkdown } from '../notifier.js';
import * as turns from '../turns.js';
import { LIMITS, type ModAction, type RoomSettings } from '../../shared/types.js';
import { newId, RANK, UserError, type RoomContext } from './common.js';
import type { LiveRoom } from './room.js';
import { validatePlan } from './validate.js';

function assertCanTarget(room: LiveRoom, actor: UserRecord, targetId: string) {
  if (actor.id === targetId) throw new UserError('You cannot do that to yourself.');
  if (RANK[room.roleOf(actor.id)] <= RANK[room.roleOf(targetId)]) {
    throw new UserError('You cannot moderate someone with the same or a higher role.');
  }
}

type ModerationContext = Omit<RoomContext, 'onUnload'>;

/** Takes someone out of the queue and the room; the next reader starts if it was their turn. */
function removeFromRoom(room: LiveRoom, userId: string, banned: boolean) {
  if (room.turns.reader === userId) room.endReason = 'removed';
  const result = turns.removeUser(room.turns, userId, { isOnline: room.isOnline, now: Date.now() });
  if (result.wasReader) room.beginTurn(result.next);
  room.disconnectUser(userId, banned);
  return result;
}

/** Runs one moderator action (queue, reader, settings, members, books …). */
export async function moderate(room: LiveRoom, ctx: ModerationContext, actor: UserRecord, action: ModAction) {
  if (!room.isMod(actor.id)) throw new UserError('Only moderators can do that.');
  if (!action || typeof action !== 'object' || typeof action.type !== 'string') throw new UserError('Unknown action.');
  const now = Date.now();
  const s = room.turns;
  const targetId = 'userId' in action && typeof action.userId === 'string' ? action.userId : '';

  switch (action.type) {
    case 'queue.move':
      turns.moveInQueue(s, targetId, Number(action.index) || 0);
      break;
    case 'queue.remove':
      if (!turns.dequeue(s, targetId)) throw new UserError('That person is not in the queue.');
      break;
    case 'queue.add':
      if (!room.isOnline(targetId)) throw new UserError('That person is not in the room.');
      if (!turns.enqueue(s, targetId)) throw new UserError('That person is already in the queue.');
      await room.tryAutoStart();
      break;
    case 'queue.shuffle':
      turns.shuffleQueue(s);
      await room.announce(`${actor.displayName} shuffled the queue.`);
      break;
    case 'queue.fair': {
      // Least reading time on this book first; ties keep their current order.
      const seconds = new Map((await room.stats('book')).map((r) => [r.userId, r.seconds]));
      const order = new Map(s.queue.map((id, i) => [id, i]));
      s.queue.sort((a, b) => (seconds.get(a) ?? 0) - (seconds.get(b) ?? 0) || order.get(a)! - order.get(b)!);
      await room.announce(`${actor.displayName} put whoever has read least first in the queue.`);
      break;
    }
    case 'webhook.set': {
      const url = typeof action.url === 'string' ? action.url.trim() : '';
      if (url && !ctx.notifier.isValidUrl(url)) {
        throw new UserError('That is not a Discord webhook URL. Copy it from Channel settings → Integrations → Webhooks.');
      }
      room.record.webhookUrl = url || null;
      await room.announce(
        url ? `${actor.displayName} connected Discord notifications.` : `${actor.displayName} turned off Discord notifications.`,
      );
      break;
    }
    case 'webhook.test': {
      if (!room.record.webhookUrl) throw new UserError('Connect a Discord webhook first.');
      const error = await ctx.notifier.send(
        room.record.webhookUrl,
        { content: `✅ Notifications from **${escapeMarkdown(room.record.name)}** will appear in this channel.` },
        { force: true },
      );
      if (error) throw new UserError(`Discord didn't accept the test message: ${error}.`);
      return;
    }
    case 'queue.clear':
      s.queue.length = 0;
      await room.announce(`${actor.displayName} cleared the queue.`);
      break;
    case 'reader.set': {
      if (!room.isOnline(targetId) && !s.queue.includes(targetId)) throw new UserError('That person is not here.');
      if (s.reader === targetId) throw new UserError('They are already reading.');
      room.endReason = 'handed';
      turns.setReader(s, targetId, { rotate: room.settings.rotate, now });
      room.beginTurn(targetId);
      await room.announce(`${actor.displayName} handed the turn to ${room.name(targetId)}.`);
      break;
    }
    case 'reader.skip':
      if (!s.reader) throw new UserError('Nobody is reading.');
      await room.advanceTurn('skipped', actor);
      return;
    case 'reader.stop': {
      room.endReason = 'paused';
      const previous = turns.endTurn(s, 'front');
      if (!previous) throw new UserError('Nobody is reading.');
      await room.announce(`${actor.displayName} paused ${room.name(previous)}'s turn.`);
      break;
    }
    case 'settings':
      applySettings(room, ctx, action.settings);
      break;
    case 'room.update': {
      if (typeof action.name === 'string') {
        const name = action.name.trim().slice(0, LIMITS.roomName);
        if (!name) throw new UserError('The room needs a name.');
        room.record.name = name;
      }
      if (typeof action.description === 'string') {
        room.record.description = action.description.trim().slice(0, LIMITS.roomDescription);
      }
      break;
    }
    case 'mod.grant':
    case 'mod.revoke': {
      const role = room.roleOf(actor.id);
      if (role !== 'owner' && role !== 'admin') throw new UserError('Only the room owner can change moderators.');
      if (!ctx.users.peek(targetId)) throw new UserError('Unknown person.');
      if (action.type === 'mod.grant') {
        if (room.moderators.has(targetId)) throw new UserError('Already a moderator.');
        room.moderators.add(targetId);
        await room.announce(`${room.name(targetId)} is now a moderator.`);
      } else {
        if (!room.moderators.delete(targetId)) throw new UserError('Not a moderator.');
        await room.announce(`${room.name(targetId)} is no longer a moderator.`);
      }
      break;
    }
    case 'member.kick':
    case 'member.ban': {
      assertCanTarget(room, actor, targetId);
      const banned = action.type === 'member.ban';
      if (banned) {
        room.banned.add(targetId);
        room.moderators.delete(targetId);
        room.guests.delete(targetId);
      }
      const { wasReader, next } = removeFromRoom(room, targetId, banned);
      await room.announce(
        `${room.name(targetId)} was ${banned ? 'banned' : 'removed'} by ${actor.displayName}.` +
          (wasReader && next ? ` ${room.name(next)} is reading now.` : ''),
      );
      break;
    }
    case 'member.unban':
      if (!room.banned.delete(targetId)) throw new UserError('That person is not banned.');
      break;
    case 'book.update': {
      const book = room.books.find((b) => b.id === action.bookId);
      if (!book) throw new UserError('Unknown book.');
      const title = typeof action.title === 'string' ? action.title.replace(/\s+/g, ' ').trim().slice(0, LIMITS.bookTitle) : '';
      if (!title) throw new UserError('The book needs a title.');
      const author =
        typeof action.author === 'string' ? action.author.replace(/\s+/g, ' ').trim().slice(0, LIMITS.bookAuthor) || null : null;
      book.title = title;
      book.author = author;
      await ctx.db.updateBookDetails(book.id, title, author);
      break;
    }
    case 'book.activate': {
      const book = room.books.find((b) => b.id === action.bookId);
      if (!book) throw new UserError('Unknown book.');
      if (room.record.activeBookId === book.id) break;
      await room.flush();
      room.record.activeBookId = book.id;
      room.turnStartPosition = book.position;
      await room.highlights.announce();
      await room.announce(`${actor.displayName} switched the book to “${book.title}”.`);
      if (room.settings.notifyStart) {
        room.notify(
          `📚 **${escapeMarkdown(room.record.name)}** is now reading ${room.bookLine()}. ${ctx.notifier.roomLink(room.id)}`,
        );
      }
      break;
    }
    case 'owner.transfer': {
      const role = room.roleOf(actor.id);
      if (actor.id !== room.record.ownerId && role !== 'admin') throw new UserError('Only the room owner can hand the room over.');
      if (targetId === room.record.ownerId) throw new UserError('They already own this room.');
      if (!ctx.users.peek(targetId)) throw new UserError('Unknown person.');
      if (room.banned.has(targetId)) throw new UserError('Unban them first.');
      const previousOwner = room.record.ownerId;
      room.record.ownerId = targetId;
      room.moderators.delete(targetId);
      // The previous owner keeps helping out as a moderator.
      room.moderators.add(previousOwner);
      await room.announce(`${room.name(targetId)} owns this room now.`);
      break;
    }
    case 'guest.remove': {
      if (!room.guests.has(targetId)) throw new UserError('That person is not on the guest list.');
      assertCanTarget(room, actor, targetId);
      room.guests.delete(targetId);
      if (room.settings.private && !room.isMod(targetId)) removeFromRoom(room, targetId, false);
      break;
    }
    case 'invite.reset':
      room.record.inviteCode = newId();
      break;
    case 'plan.set':
      room.record.settings = { ...room.settings, plan: validatePlan(action.plan, new Set(room.books.map((b) => b.id))) };
      break;
    default:
      throw new UserError('Unknown action.');
  }
  room.changed();
}

function applySettings(room: LiveRoom, ctx: ModerationContext, input: Partial<RoomSettings> | undefined) {
  if (!input || typeof input !== 'object') throw new UserError('Invalid settings.');
  const next = { ...room.settings };
  for (const key of ['rotate', 'queueLocked', 'autoSkipOffline', 'notifyStart', 'notifyTurns', 'pingReaders', 'private'] as const) {
    if (typeof input[key] === 'boolean') next[key] = input[key];
  }
  if (input.nextSessionAt !== undefined) {
    if (input.nextSessionAt === null) next.nextSessionAt = null;
    else {
      const at = Number(input.nextSessionAt);
      const now = Date.now();
      if (!Number.isFinite(at) || at < now - 3600_000 || at > now + 366 * 86_400_000) {
        throw new UserError('Pick a session time within the next year.');
      }
      next.nextSessionAt = Math.round(at / 60_000) * 60_000;
    }
    if (next.nextSessionAt && next.nextSessionAt !== room.settings.nextSessionAt && next.notifyStart) {
      // Discord shows <t:…> timestamps in each reader's own time zone.
      const t = Math.round(next.nextSessionAt / 1000);
      room.notify(
        `🗓️ Next reading session in **${escapeMarkdown(room.record.name)}**: <t:${t}:F> (<t:${t}:R>). ${ctx.notifier.roomLink(room.id)}`,
      );
    }
  }
  if (input.turnMinutes !== undefined) {
    const minutes = Number(input.turnMinutes);
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > 180) {
      throw new UserError('Turn length must be between 0 (no limit) and 180 minutes.');
    }
    next.turnMinutes = minutes;
  }
  if (input.offlineGraceSeconds !== undefined) {
    const seconds = Number(input.offlineGraceSeconds);
    if (!Number.isFinite(seconds) || seconds < 10 || seconds > 3600) {
      throw new UserError('Grace period must be between 10 seconds and an hour.');
    }
    next.offlineGraceSeconds = Math.round(seconds);
    room.resetGrace();
  }
  if (next.private && !room.settings.private) {
    // Nobody who is part of the room right now gets locked out.
    for (const id of [...room.presence.keys(), ...room.turns.queue, ...(room.turns.reader ? [room.turns.reader] : [])]) {
      room.guests.add(id);
    }
  }
  room.record.settings = next;
}
