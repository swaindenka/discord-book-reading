import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Request, Response } from 'express';
import type { BookRecord } from './db.js';
import type { BookStorage } from './storage.js';

/** Parses a single "bytes=a-b" range. Null: send everything. 'invalid': outside the file. */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | 'invalid' | null {
  const match = header?.match(/^bytes=(\d*)-(\d*)$/);
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start > end || start >= size ? 'invalid' : { start, end };
}

/** Sends a book, straight from the database when it isn't on local disk yet. */
export async function sendBook(req: Request, res: Response, storage: BookStorage, book: BookRecord) {
  const file = await storage.progressive(book.storageKey, book.size);
  if (!file) {
    res.sendFile(await storage.localPath(book.storageKey), { dotfiles: 'allow' });
    return;
  }
  const range = parseRange(req.get('range'), book.size);
  res.setHeader('Accept-Ranges', 'bytes');
  if (range === 'invalid') {
    res.setHeader('Content-Range', `bytes */${book.size}`);
    res.status(416).end();
    return;
  }
  const { start, end } = range ?? { start: 0, end: book.size - 1 };
  if (range) {
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${book.size}`);
  }
  res.setHeader('Content-Length', end - start + 1);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  try {
    await pipeline(Readable.from(file.read(start, end), { objectMode: false }), res);
  } catch (err) {
    // Closing the tab or skipping ahead cuts downloads off all the time.
    if ((err as NodeJS.ErrnoException).code !== 'ERR_STREAM_PREMATURE_CLOSE') throw err;
  }
}
