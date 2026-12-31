import { mkdtemp, open, rm, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import type { Config } from './config.js';
import type { Database, BookRecord, UserRecord } from './db.js';
import { isValidUserId, requireUser, toPublicUser, type UserCache } from './auth.js';
import { normalizeQuery, type Dictionary } from './dictionary.js';
import { cleanTitle, looksLikeRawFilename, parseBookFilename } from '../shared/bookname.js';
import type { BookStorage } from './storage.js';
import { backupTo } from './backup.js';
import { sendBook } from './bookfile.js';
import type { ErrorLog } from './errors.js';
import { cleanLine, cleanText, newId, UserError, validatePosition, type LiveRoom, type RoomManager } from './rooms/index.js';
import {
  BOOK_FORMATS,
  LIMITS,
  formatFromFilename,
  type AdminStatus,
  type AppConfig,
  type BookFormat,
  type Bookmark,
  type SiteAdmin,
} from '../shared/types.js';

interface ApiDeps {
  config: Config;
  db: Database;
  storage: BookStorage;
  rooms: RoomManager;
  users: UserCache;
  dictionary: Dictionary;
  errors: ErrorLog;
}

type Handler = (req: Request, res: Response) => Promise<unknown>;

/** Wraps async handlers so thrown errors reach the error middleware. */
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);

/** Checks the first bytes of an upload so a renamed file can't pose as a book. */
async function sniffFormat(file: string, format: BookFormat): Promise<boolean> {
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(8192);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const head = buffer.subarray(0, bytesRead);
    switch (format) {
      case 'pdf':
        return head.subarray(0, 1024).includes('%PDF-');
      case 'epub':
      case 'cbz':
        return head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04;
      case 'txt':
      case 'md':
        return head.length > 0 && !head.includes(0);
    }
  } finally {
    await handle.close();
  }
}

/** Title and author for an upload: what the uploader typed, or a tidied-up file name. */
function bookName(rawTitle: unknown, rawAuthor: unknown, filename: string) {
  const parsed = parseBookFilename(path.basename(filename));
  const typedTitle = typeof rawTitle === 'string' ? cleanTitle(rawTitle) : '';
  const typedAuthor = typeof rawAuthor === 'string' ? rawAuthor.replace(/\s+/g, ' ').trim() : '';
  return {
    title: (typedTitle || parsed.title).slice(0, LIMITS.bookTitle) || 'Untitled book',
    // An explicitly empty author field means "no author"; a missing one falls back to the file name.
    author: (typeof rawAuthor === 'string' ? typedAuthor : (parsed.author ?? '')).slice(0, LIMITS.bookAuthor) || null,
  };
}

export function apiRouter({ config, db, storage, rooms, users, dictionary, errors }: ApiDeps) {
  const router = Router();
  const upload = multer({
    dest: path.join(config.dataDir, 'tmp'),
    limits: { fileSize: config.maxUploadMb * 1024 * 1024, files: 1, fields: 10, fieldSize: 4096 },
  });
  const single = (req: Request, res: Response, next: NextFunction) =>
    upload.single('file')(req, res, (err: unknown) => {
      if (err instanceof multer.MulterError) {
        const message =
          err.code === 'LIMIT_FILE_SIZE' ? `Books can be up to ${config.maxUploadMb} MB.` : 'The upload could not be read.';
        return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: message });
      }
      next(err);
    });

  /**
   * Refuses an upload before it is written to disk. The rest of the request is still read
   * (up to the size limit), because browsers show a network error if we just hang up.
   */
  const refuseEarly = (check: (req: Request) => Promise<void>) => (req: Request, res: Response, next: NextFunction) => {
    check(req).then(
      () => next(),
      (err) => {
        const length = Number(req.get('content-length'));
        if (!(length <= (config.maxUploadMb + 1) * 1024 * 1024)) {
          res.setHeader('Connection', 'close');
          return next(err);
        }
        req.on('end', () => next(err));
        req.on('error', () => {});
        req.resume();
      },
    );
  };

  const MB = 1024 * 1024;
  async function assertSpace(user: UserRecord, extraBytes: number) {
    const { total, mine } = await db.storageUse(user.id);
    if (config.maxStoragePerUserMb && !user.isAdmin && mine + extraBytes > config.maxStoragePerUserMb * MB) {
      throw new UserError(`Your books can take up ${config.maxStoragePerUserMb} MB in total. Delete some first.`);
    }
    if (config.maxStorageMb && total + extraBytes > config.maxStorageMb * MB) {
      throw new UserError('The site has run out of space for books. Ask an admin to make room.');
    }
  }

  /** Validates and stores an uploaded file; always removes the temp file. */
  async function storeBook(
    file: Express.Multer.File,
    rawTitle: unknown,
    rawAuthor: unknown,
    roomId: string,
    user: UserRecord,
  ) {
    try {
      const format = formatFromFilename(file.originalname);
      if (!format) {
        const accepted = Object.values(BOOK_FORMATS)
          .flatMap((f) => f.extensions)
          .join(', ');
        throw new UserError(`Unsupported file type. Accepted: ${accepted}`);
      }
      if (!(await sniffFormat(file.path, format))) {
        throw new UserError(`That file does not look like a valid ${BOOK_FORMATS[format].label} file.`);
      }
      await assertSpace(user, file.size);
      const id = newId(12);
      const book: BookRecord = {
        id,
        roomId,
        ...bookName(rawTitle, rawAuthor, file.originalname),
        format,
        storageKey: `${id}.${format}`,
        size: file.size,
        uploadedBy: user.id,
        position: null,
        pageCount: null,
        createdAt: Date.now(),
      };
      await storage.save(book.storageKey, file.path);
      await db.createBook(book);
      return book;
    } finally {
      await unlink(file.path).catch(() => {});
    }
  }

  async function loadRoom(req: Request) {
    const room = await rooms.get(String(req.params.roomId));
    if (!room || !room.canEnter(req.user!)) throw Object.assign(new UserError('Room not found.'), { status: 404 });
    return room;
  }

  /** The book in the URL, if this person may see its room. */
  async function loadBook(req: Request) {
    const book = await db.getBook(String(req.params.bookId));
    if (!book) throw Object.assign(new UserError('Book not found.'), { status: 404 });
    const room = await rooms.get(book.roomId);
    if (!room?.canEnter(req.user!)) throw Object.assign(new UserError('You cannot open this book.'), { status: 403 });
    return book;
  }

  function assertMod(room: LiveRoom, user: UserRecord) {
    if (!room.isMod(user.id)) throw Object.assign(new UserError('Only moderators can do that.'), { status: 403 });
  }

  router.get('/config', (_req, res) => {
    const body: AppConfig = {
      appName: config.appName,
      discordLogin: config.discord.enabled,
      devLogin: config.devLogin,
      guildRestricted: config.discord.guildIds.length > 0,
      maxUploadMb: config.maxUploadMb,
      dictionary: dictionary.provider,
      publicUrl: config.publicUrl,
      activityClientId: config.discord.activity ? config.discord.clientId : null,
    };
    res.json(body);
  });

  router.get('/me', (req, res) => {
    res.json({ user: req.user ? toPublicUser(req.user, users.isRootAdmin(req.user.id)) : null });
  });

  // ---- dictionary --------------------------------------------------------------

  router.get(
    '/dictionary',
    requireUser,
    wrap(async (req, res) => {
      const query = normalizeQuery(req.query.word);
      if (!query) return res.status(400).json({ error: 'Select a word (or a short phrase) to look it up.' });
      if (!dictionary.allow(req.user!.id)) return res.status(429).json({ error: 'Too many look-ups. Try again in a minute.' });
      try {
        res.setHeader('Cache-Control', 'private, max-age=86400');
        res.json(await dictionary.define(query));
      } catch (err) {
        console.warn('[dictionary]', (err as Error).message);
        res.status(502).json({ error: 'The dictionary is not answering right now.' });
      }
    }),
  );

  // ---- site admins -------------------------------------------------------------

  const listAdmins = async (): Promise<SiteAdmin[]> => {
    const added = await db.listSiteAdmins();
    const ids = [...new Set([...users.rootAdminIds, ...added.map((a) => a.userId), ...added.map((a) => a.addedBy)])];
    await users.preload(ids);
    const fromConfig = new Set(users.rootAdminIds);
    const describe = (userId: string, extra: Partial<SiteAdmin>): SiteAdmin => {
      const user = users.peek(userId);
      return {
        userId,
        name: user?.displayName ?? null,
        avatarUrl: user?.avatarUrl ?? null,
        fromConfig: fromConfig.has(userId),
        addedByName: null,
        createdAt: null,
        ...extra,
      };
    };
    return [
      ...users.rootAdminIds.map((id) => describe(id, {})),
      ...added
        .filter((a) => !fromConfig.has(a.userId))
        .map((a) => describe(a.userId, { addedByName: users.peek(a.addedBy)?.displayName ?? null, createdAt: a.createdAt })),
    ];
  };

  const requireRootAdmin = (req: Request) => {
    if (!users.isRootAdmin(req.user!.id)) {
      throw Object.assign(new UserError('Only the admins listed in ADMIN_USER_IDS can manage site admins.'), { status: 403 });
    }
  };

  router.get(
    '/admins',
    requireUser,
    wrap(async (req, res) => {
      if (!req.user!.isAdmin) return res.status(403).json({ error: 'Only site admins can see this.' });
      res.json({ admins: await listAdmins() });
    }),
  );

  router.post(
    '/admins',
    requireUser,
    wrap(async (req, res) => {
      requireRootAdmin(req);
      const userId = typeof req.body?.userId === 'string' ? req.body.userId.trim() : '';
      if (!isValidUserId(userId)) throw new UserError('That does not look like a Discord user ID (17–20 digits).');
      await db.addSiteAdmin(userId, req.user!.id);
      await users.reloadAdmins();
      rooms.broadcastAll();
      res.status(201).json({ admins: await listAdmins() });
    }),
  );

  router.delete(
    '/admins/:userId',
    requireUser,
    wrap(async (req, res) => {
      requireRootAdmin(req);
      const userId = String(req.params.userId);
      if (users.isRootAdmin(userId)) {
        throw new UserError('This admin comes from the ADMIN_USER_IDS setting; remove them there.');
      }
      await db.removeSiteAdmin(userId);
      await users.reloadAdmins();
      rooms.broadcastAll();
      res.json({ admins: await listAdmins() });
    }),
  );

  router.get(
    '/rooms',
    requireUser,
    wrap(async (req, res) => {
      res.json({ rooms: await rooms.summaries(req.user!) });
    }),
  );

  router.post(
    '/rooms',
    requireUser,
    refuseEarly(async (req) => {
      const user = req.user!;
      if (!user.isAdmin && (await db.countRoomsOwnedBy(user.id)) >= config.maxRoomsPerUser) {
        throw new UserError(`You can own up to ${config.maxRoomsPerUser} rooms. Delete one first.`);
      }
    }),
    single,
    wrap(async (req, res) => {
      const user = req.user!;
      const file = req.file;
      try {
        const rawName = typeof req.body?.name === 'string' ? req.body.name.replace(/\s+/g, ' ').trim() : '';
        const name = (looksLikeRawFilename(rawName) ? parseBookFilename(rawName).title : rawName).slice(0, LIMITS.roomName);
        const description =
          typeof req.body?.description === 'string' ? req.body.description.trim().slice(0, LIMITS.roomDescription) : '';
        if (!name) throw new UserError('Give your room a name.');
        const room = await rooms.create(user, name, description, req.body?.private === 'true');
        if (file) {
          try {
            const book = await storeBook(file, req.body?.title, req.body?.author, room.id, user);
            await room.addBook(book, user);
          } catch (err) {
            await rooms.delete(room);
            throw err;
          }
        }
        await room.flush();
        res.status(201).json({ id: room.id });
      } finally {
        if (file) await unlink(file.path).catch(() => {});
      }
    }),
  );

  router.delete(
    '/rooms/:roomId',
    requireUser,
    wrap(async (req, res) => {
      const room = await loadRoom(req);
      const role = room.roleOf(req.user!.id);
      if (role !== 'owner' && role !== 'admin') {
        throw Object.assign(new UserError('Only the room owner can delete it.'), { status: 403 });
      }
      await rooms.delete(room);
      res.json({ ok: true });
    }),
  );

  router.post(
    '/rooms/:roomId/books',
    requireUser,
    refuseEarly(async (req) => {
      const room = await loadRoom(req);
      assertMod(room, req.user!);
      if (room.books.length >= config.maxBooksPerRoom) {
        throw new UserError(`A room can hold up to ${config.maxBooksPerRoom} books. Delete one first.`);
      }
    }),
    single,
    wrap(async (req, res) => {
      const file = req.file;
      try {
        const room = await loadRoom(req);
        // Checked again: the upload may have taken minutes.
        assertMod(room, req.user!);
        if (!file) throw new UserError('Choose a file to upload.');
        if (room.books.length >= config.maxBooksPerRoom) {
          throw new UserError(`A room can hold up to ${config.maxBooksPerRoom} books. Delete one first.`);
        }
        const book = await storeBook(file, req.body?.title, req.body?.author, room.id, req.user!);
        await room.addBook(book, req.user!);
        res.status(201).json({ id: book.id });
      } finally {
        if (file) await unlink(file.path).catch(() => {});
      }
    }),
  );

  router.delete(
    '/rooms/:roomId/books/:bookId',
    requireUser,
    wrap(async (req, res) => {
      const room = await loadRoom(req);
      await room.removeBook(req.user!, String(req.params.bookId));
      res.json({ ok: true });
    }),
  );

  router.get(
    '/books/:bookId/file',
    requireUser,
    wrap(async (req, res) => {
      const book = await loadBook(req);
      const ascii = book.title.replace(/[^\x20-\x7e]+/g, '_').replace(/["\\]/g, '');
      res.setHeader('Content-Type', BOOK_FORMATS[book.format].mime);
      res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
      res.setHeader(
        'Content-Disposition',
        `inline; filename="${ascii}${BOOK_FORMATS[book.format].extensions[0]}"; filename*=UTF-8''${encodeURIComponent(book.title)}${BOOK_FORMATS[book.format].extensions[0]}`,
      );
      await sendBook(req, res, storage, book);
    }),
  );

  // ---- personal bookmarks ------------------------------------------------------

  router.get(
    '/books/:bookId/bookmarks',
    requireUser,
    wrap(async (req, res) => {
      const book = await loadBook(req);
      res.json({ bookmarks: await db.listBookmarks(req.user!.id, book.id) });
    }),
  );

  router.post(
    '/books/:bookId/bookmarks',
    requireUser,
    wrap(async (req, res) => {
      const book = await loadBook(req);
      const position = validatePosition(req.body?.position);
      if (!position || (position.kind === 'cfi') !== (book.format === 'epub')) throw new UserError('Invalid position for this book.');
      if ((await db.listBookmarks(req.user!.id, book.id)).length >= LIMITS.bookmarksPerBook) {
        throw new UserError('You have too many bookmarks in this book already.');
      }
      const bookmark: Bookmark = {
        id: newId(),
        bookId: book.id,
        position,
        label: cleanLine(req.body?.label, 200),
        quote: cleanLine(req.body?.quote, LIMITS.bookmarkQuote),
        note: cleanText(req.body?.note, LIMITS.bookmarkNote),
        createdAt: Date.now(),
      };
      await db.addBookmark(req.user!.id, bookmark);
      res.status(201).json({ bookmark });
    }),
  );

  router.patch(
    '/bookmarks/:id',
    requireUser,
    wrap(async (req, res) => {
      const found = await db.updateBookmarkNote(req.user!.id, String(req.params.id), cleanText(req.body?.note, LIMITS.bookmarkNote));
      if (!found) return res.status(404).json({ error: 'That bookmark no longer exists.' });
      res.json({ ok: true });
    }),
  );

  router.delete(
    '/bookmarks/:id',
    requireUser,
    wrap(async (req, res) => {
      await db.deleteBookmark(req.user!.id, String(req.params.id));
      res.json({ ok: true });
    }),
  );

  // ---- site health (admins) ----------------------------------------------------

  const reports = new Map<string, number[]>();
  router.post('/client-errors', requireUser, (req, res) => {
    const now = Date.now();
    const recent = (reports.get(req.user!.id) ?? []).filter((t) => now - t < 60_000);
    if (recent.length < 5) {
      recent.push(now);
      const err = new Error(cleanLine(req.body?.message, 300) || 'Unknown error');
      err.stack = `${cleanLine(req.body?.where, 200)}\n${cleanText(req.body?.stack, 2500)}`;
      errors.record('browser', err);
    }
    reports.set(req.user!.id, recent);
    res.json({ ok: true });
  });

  router.get(
    '/admin/status',
    requireUser,
    wrap(async (req, res) => {
      if (!req.user!.isAdmin) return res.status(403).json({ error: 'Only site admins can see this.' });
      const [use, list] = await Promise.all([db.storageUse(), db.listErrors()]);
      const body: AdminStatus = {
        storageUsed: use.total,
        storageLimit: config.maxStorageMb ? config.maxStorageMb * MB : null,
        rooms: use.rooms,
        books: use.books,
        errors: list,
      };
      res.json(body);
    }),
  );

  router.delete(
    '/admin/errors',
    requireUser,
    wrap(async (req, res) => {
      requireRootAdmin(req);
      await db.clearErrors();
      res.json({ ok: true });
    }),
  );

  /** Everything except the book files, as an SQLite file. */
  router.get(
    '/admin/backup',
    requireUser,
    wrap(async (req, res) => {
      requireRootAdmin(req);
      const dir = await mkdtemp(path.join(os.tmpdir(), 'rr-backup-'));
      try {
        const file = path.join(dir, 'backup.db');
        await rooms.flushAll();
        await backupTo(db, file);
        await new Promise<void>((resolve, reject) => {
          res.download(file, `reading-room-${new Date().toISOString().slice(0, 10)}.db`, (err) => {
            if (err && !res.headersSent) reject(err);
            else resolve();
          });
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }),
  );

  router.use((_req, res) => res.status(404).json({ error: 'Not found.' }));

  return router;
}
