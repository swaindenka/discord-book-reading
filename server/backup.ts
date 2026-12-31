import type { InValue } from '@libsql/client';
import { open, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DATA_TABLES, Database } from './db.js';
import type { BookStorage } from './storage.js';

const ROWS_PER_PAGE = 500;
const CHUNK_SIZE = 256 * 1024;

/** Copies every row of a table; columns the target doesn't have are skipped. */
async function copyTable(from: Database, to: Database, table: string) {
  const wanted = new Set(await to.columns(table));
  const columns = (await from.columns(table)).filter((c) => wanted.has(c));
  if (!columns.length) return 0;
  const insert = `INSERT OR REPLACE INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`;
  let last = -1;
  let copied = 0;
  for (;;) {
    const { rows } = await from.client.execute({
      sql: `SELECT rowid AS _row, ${columns.join(', ')} FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`,
      args: [last, ROWS_PER_PAGE],
    });
    if (!rows.length) return copied;
    await to.client.batch(
      rows.map((row) => ({ sql: insert, args: columns.map((c) => row[c] as InValue) })),
      'write',
    );
    last = Number(rows[rows.length - 1]._row);
    copied += rows.length;
  }
}

/** Writes all data to a new SQLite file, with the book files when `storage` is given. */
export async function backupTo(db: Database, file: string, storage?: BookStorage) {
  const target = await Database.open(`file:${file}`);
  const counts: Record<string, number> = {};
  try {
    for (const table of DATA_TABLES) counts[table] = await copyTable(db, target, table);
    if (storage) {
      for (const key of await db.storageKeys()) {
        const handle = await open(await storage.localPath(key), 'r');
        try {
          for (let index = 0; ; index++) {
            const buffer = Buffer.alloc(CHUNK_SIZE);
            const { bytesRead } = await handle.read(buffer, 0, CHUNK_SIZE, index * CHUNK_SIZE);
            if (bytesRead) await target.writeChunks(key, index, [new Uint8Array(buffer.subarray(0, bytesRead))]);
            if (bytesRead < CHUNK_SIZE) break;
          }
        } finally {
          await handle.close();
        }
      }
    }
  } finally {
    await target.close();
  }
  return counts;
}

/** Loads a backup made with `backupTo`. Refuses to touch a site that already has rooms. */
export async function restoreFrom(file: string, db: Database, storage: BookStorage, uploadDir = os.tmpdir()) {
  if ((await db.storageUse()).rooms > 0) {
    throw new Error('This site already has rooms. Restore into an empty database instead.');
  }
  const source = await Database.open(`file:${file}`);
  const counts: Record<string, number> = {};
  try {
    for (const table of DATA_TABLES) counts[table] = await copyTable(source, db, table);
    for (const key of await source.chunkKeys()) {
      const temp = path.join(uploadDir, `restore-${process.pid}-${key}`);
      const out = await open(temp, 'w');
      try {
        for (let index = 0; ; index++) {
          const [chunk] = await source.readChunks(key, index, 1);
          if (!chunk) break;
          await out.appendFile(chunk);
        }
      } finally {
        await out.close();
      }
      await storage.save(key, temp);
    }
  } finally {
    await source.close();
  }
  return counts;
}

/** Whether a folder already contains something with this name. */
export async function fileExists(file: string) {
  return (await readdir(path.dirname(path.resolve(file))).catch(() => [] as string[])).includes(path.basename(file));
}
