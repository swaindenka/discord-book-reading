import { createReadStream } from 'node:fs';
import { access, copyFile, mkdir, open, readdir, rename, rm, stat, unlink, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Database } from './db.js';

/** Stores uploaded book files. Every driver can hand back a local file path to stream from. */
export interface BookStorage {
  readonly driver: 'local' | 'database';
  /** Moves the uploaded temp file into storage. */
  save(key: string, sourcePath: string): Promise<void>;
  /** Returns a path on local disk holding the file contents. */
  localPath(key: string): Promise<string>;
  /**
   * For files that aren't on local disk yet: reads them piece by piece while they are being
   * fetched, so nobody waits for the whole book. Null when `localPath` is instant (or needed).
   */
  progressive(key: string, size: number): Promise<ProgressiveFile | null>;
  remove(key: string): Promise<void>;
  /** Every stored file, including ones no book points to. */
  keys(): Promise<string[]>;
}

export interface ProgressiveFile {
  /** Bytes `start`–`end` (inclusive). */
  read(start: number, end: number): AsyncGenerator<Uint8Array>;
}

const KEY_PATTERN = /^[A-Za-z0-9_-]+\.[a-z0-9]+$/;

function assertKey(key: string) {
  if (!KEY_PATTERN.test(key)) throw new Error(`Invalid storage key: ${key}`);
}

async function exists(file: string) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function moveFile(from: string, to: string) {
  try {
    await rename(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    await copyFile(from, to);
    await unlink(from);
  }
}

/** Keeps files in a directory on disk. Use a persistent volume in production. */
export class LocalStorage implements BookStorage {
  readonly driver = 'local' as const;
  constructor(private readonly dir: string) {}

  async save(key: string, sourcePath: string) {
    assertKey(key);
    await mkdir(this.dir, { recursive: true });
    await moveFile(sourcePath, path.join(this.dir, key));
  }

  async localPath(key: string) {
    assertKey(key);
    const file = path.join(this.dir, key);
    if (!(await exists(file))) throw Object.assign(new Error('File not found'), { status: 404 });
    return file;
  }

  async progressive() {
    return null;
  }

  async remove(key: string) {
    assertKey(key);
    await rm(path.join(this.dir, key), { force: true });
  }

  async keys() {
    return (await readdir(this.dir).catch(() => [])).filter((name) => KEY_PATTERN.test(name));
  }
}

const CHUNK_SIZE = 256 * 1024;
// Keep each request to a remote database around 1 MB.
const CHUNKS_PER_BATCH = 4;

/**
 * Splits files into 256 KB blobs inside the database. This keeps everything in one free
 * hosted database (e.g. Turso) when the web host has no persistent disk (e.g. Render free).
 * Files are cached on local disk after the first read, up to `cacheLimit` bytes.
 */
export class DatabaseStorage implements BookStorage {
  readonly driver = 'database' as const;
  private downloads = new Map<string, Download>();

  constructor(
    private readonly db: Database,
    private readonly cacheDir = path.join(os.tmpdir(), 'reading-room-cache'),
    private readonly cacheLimit = 1024 * 1024 * 1024,
  ) {}

  async save(key: string, sourcePath: string) {
    assertKey(key);
    await this.db.deleteChunks(key);
    let index = 0;
    let batch: Uint8Array[] = [];
    const stream = createReadStream(sourcePath, { highWaterMark: CHUNK_SIZE });
    try {
      // highWaterMark only caps the chunk size, so re-slice into exact CHUNK_SIZE pieces.
      let carry: Buffer = Buffer.alloc(0);
      const flush = async () => {
        if (batch.length === 0) return;
        await this.db.writeChunks(key, index, batch);
        index += batch.length;
        batch = [];
      };
      for await (const piece of stream as AsyncIterable<Buffer>) {
        carry = carry.length ? Buffer.concat([carry, piece]) : piece;
        while (carry.length >= CHUNK_SIZE) {
          batch.push(new Uint8Array(carry.subarray(0, CHUNK_SIZE)));
          carry = carry.subarray(CHUNK_SIZE);
          if (batch.length >= CHUNKS_PER_BATCH) await flush();
        }
      }
      if (carry.length) batch.push(new Uint8Array(carry));
      await flush();
    } catch (err) {
      await this.db.deleteChunks(key).catch(() => {});
      await unlink(sourcePath).catch(() => {});
      throw err;
    }
    // The uploader usually opens the book right away, so it goes straight into the cache.
    try {
      await mkdir(this.cacheDir, { recursive: true });
      await moveFile(sourcePath, path.join(this.cacheDir, key));
      await this.trimCache(key);
    } catch {
      await unlink(sourcePath).catch(() => {});
    }
  }

  async localPath(key: string) {
    assertKey(key);
    const file = path.join(this.cacheDir, key);
    if (await exists(file)) {
      // Marks the file as recently used, for trimCache.
      await utimes(file, new Date(), new Date()).catch(() => {});
      return file;
    }
    return this.download(key).finished;
  }

  async progressive(key: string, size: number): Promise<ProgressiveFile | null> {
    assertKey(key);
    if (await exists(path.join(this.cacheDir, key))) return null;
    const total = Math.ceil(size / CHUNK_SIZE);
    // Byte offsets only map to chunks when every chunk but the last is full.
    const layout = await this.db.chunkLayout(key);
    if (!total || layout.count !== total || layout.bytes !== size || (total > 1 && layout.smallestInner !== CHUNK_SIZE)) return null;
    const download = this.download(key);
    const db = this.db;
    return {
      async *read(start, end) {
        const last = Math.floor(end / CHUNK_SIZE);
        const wholeFile = start === 0 && end === size - 1;
        for (let index = Math.floor(start / CHUNK_SIZE); index <= last; index++) {
          // Reading everything: follow the download. Reading one part: don't wait for what comes before it.
          if (wholeFile) await download.reached(index);
          const chunk = (await download.chunk(index)) ?? (await db.readChunks(key, index, 1))[0];
          if (!chunk) throw new Error(`Missing part ${index} of ${key}`);
          const offset = index * CHUNK_SIZE;
          yield chunk.subarray(Math.max(0, start - offset), Math.min(chunk.length, end - offset + 1));
        }
      },
    };
  }

  private download(key: string) {
    let download = this.downloads.get(key);
    if (!download) {
      download = new Download(this.db, key, path.join(this.cacheDir, key));
      this.downloads.set(key, download);
      download.finished
        .then(() => this.trimCache(key))
        .catch(() => {})
        .finally(() => this.downloads.delete(key));
    }
    return download;
  }

  /** Deletes the least recently used books once the cache is over its limit. */
  private async trimCache(keep: string) {
    const files = await Promise.all(
      (await readdir(this.cacheDir)).filter((name) => KEY_PATTERN.test(name)).map(async (name) => {
        const info = await stat(path.join(this.cacheDir, name)).catch(() => null);
        return { name, size: info?.size ?? 0, usedAt: info?.mtimeMs ?? 0 };
      }),
    );
    let total = files.reduce((sum, f) => sum + f.size, 0);
    for (const file of files.sort((a, b) => a.usedAt - b.usedAt)) {
      if (total <= this.cacheLimit) break;
      if (file.name === keep) continue;
      await rm(path.join(this.cacheDir, file.name), { force: true });
      total -= file.size;
    }
  }

  keys() {
    return this.db.chunkKeys();
  }

  async remove(key: string) {
    assertKey(key);
    await this.db.deleteChunks(key);
    await rm(path.join(this.cacheDir, key), { force: true });
  }
}

/** Copies one book from the database to a local file, letting others read what has arrived so far. */
class Download {
  readonly finished: Promise<string>;
  private ready = 0;
  private waiting = new Set<() => void>();
  private readonly temp: string;

  constructor(
    private readonly db: Database,
    private readonly key: string,
    private readonly file: string,
  ) {
    this.temp = `${file}.${process.pid}.${Date.now()}.part`;
    this.finished = this.run();
    // Whoever needs the result awaits `finished`; nobody else should see an unhandled rejection.
    this.finished.catch(() => {}).finally(() => this.wake());
  }

  private wake() {
    for (const resolve of this.waiting) resolve();
    this.waiting.clear();
  }

  private async run() {
    await mkdir(path.dirname(this.file), { recursive: true });
    const out = await open(this.temp, 'w');
    try {
      for (;;) {
        const chunks = await this.db.readChunks(this.key, this.ready, CHUNKS_PER_BATCH);
        for (const chunk of chunks) await out.appendFile(chunk);
        this.ready += chunks.length;
        this.wake();
        if (chunks.length < CHUNKS_PER_BATCH) break;
      }
      if (this.ready === 0) throw Object.assign(new Error('File not found'), { status: 404 });
      await out.close();
      await rename(this.temp, this.file);
      return this.file;
    } catch (err) {
      await out.close().catch(() => {});
      await unlink(this.temp).catch(() => {});
      this.ready = 0;
      throw err;
    }
  }

  /** Resolves once chunk `index` is on disk (or the download ended). */
  async reached(index: number) {
    let ended = false;
    const end = () => {
      ended = true;
    };
    this.finished.then(end, end);
    while (index >= this.ready && !ended) await new Promise<void>((resolve) => this.waiting.add(resolve));
  }

  /** Chunk `index` from disk, or null when it hasn't arrived. */
  async chunk(index: number): Promise<Uint8Array | null> {
    if (index >= this.ready) return null;
    const handle = await open(this.temp, 'r').catch(() => open(this.file, 'r').catch(() => null));
    if (!handle) return null;
    try {
      const buffer = Buffer.alloc(CHUNK_SIZE);
      const { bytesRead } = await handle.read(buffer, 0, CHUNK_SIZE, index * CHUNK_SIZE);
      return bytesRead ? buffer.subarray(0, bytesRead) : null;
    } finally {
      await handle.close();
    }
  }
}

export function createStorage(config: { storageDriver: 'local' | 'database'; dataDir: string; cacheMaxMb: number }, db: Database): BookStorage {
  return config.storageDriver === 'database'
    ? new DatabaseStorage(db, undefined, config.cacheMaxMb * 1024 * 1024)
    : new LocalStorage(path.join(config.dataDir, 'books'));
}
