import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type Server as HttpServer } from 'node:http';
import path from 'node:path';
import compression from 'compression';
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { Server } from 'socket.io';
import type { Config } from './config.js';
import type { Database } from './db.js';
import { Auth, UserCache } from './auth.js';
import { apiRouter } from './api.js';
import { Dictionary } from './dictionary.js';
import { Notifier } from './notifier.js';
import { ErrorLog } from './errors.js';
import { Housekeeping } from './housekeeping.js';
import { renderPage, webManifest } from './page.js';
import { RoomManager, UserError, type IO } from './rooms/index.js';
import { setupSockets } from './sockets.js';
import type { BookStorage } from './storage.js';

export interface AppDeps {
  config: Config;
  db: Database;
  storage: BookStorage;
}

export interface App {
  http: HttpServer;
  io: IO;
  rooms: RoomManager;
  errors: ErrorLog;
  housekeeping: Housekeeping;
  close(): Promise<void>;
}

/** Rejects cross-site form posts: browsers can't add custom headers cross-origin without CORS. */
function csrfGuard(req: Request, res: Response, next: NextFunction) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  if (req.get('x-requested-with') !== 'reading-room') {
    return res.status(403).json({ error: 'Missing request header.' });
  }
  next();
}

export function createApp({ config, db, storage }: AppDeps): App {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);

  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: true,
        directives: {
          defaultSrc: ["'self'"],
          // pdf.js decodes some images with WebAssembly.
          scriptSrc: ["'self'", "'wasm-unsafe-eval'"],
          // EPUB styles/fonts/images are loaded through blob: URLs inside a sandboxed iframe.
          styleSrc: ["'self'", "'unsafe-inline'", 'blob:'],
          imgSrc: ["'self'", 'data:', 'blob:', 'https://cdn.discordapp.com'],
          fontSrc: ["'self'", 'data:', 'blob:'],
          connectSrc: ["'self'", 'blob:', 'data:'],
          workerSrc: ["'self'", 'blob:'],
          frameSrc: ["'self'", 'blob:'],
          childSrc: ["'self'", 'blob:'],
          mediaSrc: ["'self'", 'blob:'],
          objectSrc: ["'none'"],
          frameAncestors: config.discord.activity
            ? ["'self'", 'https://discord.com', 'https://*.discord.com', 'https://*.discordsays.com']
            : ["'self'"],
          formAction: ["'self'"],
          upgradeInsecureRequests: config.secureCookies ? [] : null,
        },
      },
      // The older header can't name Discord; frame-ancestors above does the same job.
      frameguard: !config.discord.activity,
      crossOriginEmbedderPolicy: false,
      crossOriginResourcePolicy: { policy: 'same-origin' },
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    }),
  );

  // Books are already compressed, and byte ranges only work on the original bytes.
  app.use(compression({ filter: (req, res) => !req.path.startsWith('/api/books/') && compression.filter(req, res) }));

  const users = new UserCache(db, config.adminUserIds);
  const dictionary = new Dictionary(config.dictionary, db);
  dictionary.warmUp();
  const http = createServer(app);
  const io: IO = new Server(http, {
    serveClient: false,
    maxHttpBufferSize: 64 * 1024,
    pingInterval: 20_000,
    pingTimeout: 20_000,
  });
  const auth = new Auth(config, users, (userId) => {
    for (const socket of io.sockets.sockets.values()) {
      if (socket.data.user?.id === userId) socket.disconnect(true);
    }
  });
  const notifier = new Notifier({
    appName: config.appName,
    publicUrl: config.publicUrl,
    extraWebhookPrefixes: config.webhookExtraPrefixes,
  });
  const errors = new ErrorLog(db, notifier, config.errorWebhookUrl);
  const context = { io, db, users, storage, notifier, errors };
  const rooms = new RoomManager(context);
  const housekeeping = new Housekeeping(db, storage, errors, path.join(config.dataDir, 'tmp'));

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });

  app.use(express.json({ limit: '32kb' }));
  app.use(auth.middleware());
  app.use(['/api', '/auth'], csrfGuard);
  app.use('/auth', auth.router());
  app.use('/api', apiRouter({ config, db, storage, rooms, users, dictionary, errors }));

  setupSockets({ io, auth, db, rooms, errors, context });

  app.get('/manifest.webmanifest', (_req, res) => {
    res.type('application/manifest+json').setHeader('Cache-Control', 'public, max-age=3600');
    res.send(JSON.stringify(webManifest(config.appName)));
  });

  // Serve the built React app.
  const indexHtml = path.join(config.clientDir, 'index.html');
  if (existsSync(indexHtml)) {
    app.use(
      express.static(config.clientDir, {
        index: false,
        setHeaders(res, file) {
          if (file.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          } else {
            // The service worker must never be served stale.
            res.setHeader('Cache-Control', file.endsWith('sw.js') ? 'no-cache' : 'public, max-age=3600');
          }
        },
      }),
    );
    const template = readFile(indexHtml, 'utf8');
    app.use(async (req, res, next) => {
      if (req.method !== 'GET' || !req.accepts('html')) return next();
      // Membership has to be confirmed again: Discord does that with a quick redirect.
      if (!req.user && req.path !== '/login' && auth.needsRecheck(req)) {
        return res.redirect(`/auth/discord?returnTo=${encodeURIComponent(req.originalUrl)}`);
      }
      const roomId = req.path.match(/^\/room\/([a-z0-9]{4,16})\/?$/i)?.[1];
      const room = roomId ? await rooms.preview(roomId).catch(() => null) : null;
      res.setHeader('Cache-Control', 'no-cache');
      res.type('html').send(renderPage(await template, config, room));
    });
  } else if (config.isProduction) {
    console.warn(`[app] No client build found at ${config.clientDir}. Run "npm run build".`);
  }

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = (err as { status?: number }).status ?? (err instanceof UserError ? 400 : 500);
    if (status >= 500) errors.record('http', err);
    if (res.headersSent) return;
    res.status(status).json({
      error: err instanceof UserError ? err.message : status === 404 ? 'Not found.' : 'Something went wrong.',
    });
  });

  return {
    http,
    io,
    rooms,
    errors,
    housekeeping,
    async close() {
      housekeeping.stop();
      await rooms.close();
      io.disconnectSockets(true);
      await new Promise<void>((resolve) => io.close(() => resolve()));
      if (http.listening) await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}
