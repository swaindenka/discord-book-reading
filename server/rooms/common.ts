import { randomBytes } from 'node:crypto';
import type { Server, Socket } from 'socket.io';
import type { UserCache } from '../auth.js';
import type { Database, UserRecord } from '../db.js';
import type { ErrorLog } from '../errors.js';
import type { Notifier } from '../notifier.js';
import type { BookStorage } from '../storage.js';
import type { ClientToServerEvents, MemberRole, ServerToClientEvents } from '../../shared/types.js';

export interface SocketData {
  user: UserRecord;
  roomId: string | null;
}

export type IO = Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;
export type AppSocket = Socket<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;

export interface RoomContext {
  io: IO;
  db: Database;
  users: UserCache;
  storage: BookStorage;
  notifier: Notifier;
  errors: ErrorLog;
  onUnload: (roomId: string) => void;
}

/** An error whose message is safe to show to the user. */
export class UserError extends Error {
  /** HTTP status when the error reaches a REST handler. */
  status?: number;
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

export const newId = (bytes = 9) => randomBytes(bytes).toString('base64url');

export function newRoomId() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(8);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

export const channel = (roomId: string) => `room:${roomId}`;

export const RANK: Record<MemberRole, number> = { member: 1, mod: 2, owner: 3, admin: 4 };

/** One line of trimmed text, at most `max` characters; anything but a string becomes ''. */
export const cleanLine = (value: unknown, max: number) =>
  typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';

/** Like `cleanLine`, but keeps line breaks. */
export const cleanText = (value: unknown, max: number) =>
  typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim().slice(0, max) : '';
