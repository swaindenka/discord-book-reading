/**
 * Backup and restore from the command line, using the same settings (.env) as the server:
 *
 *   npm run backup -- my-backup.db     everything, including the book files
 *   npm run restore -- my-backup.db    into an empty database
 */
import path from 'node:path';
import { backupTo, fileExists, restoreFrom } from './backup.js';
import { config } from './config.js';
import { Database } from './db.js';
import { createStorage } from './storage.js';

async function main() {
  const [command, file] = process.argv.slice(2);
  if ((command !== 'backup' && command !== 'restore') || !file) {
    throw new Error('Usage: npm run backup -- <file.db>   or   npm run restore -- <file.db>');
  }
  const there = await fileExists(file);
  if (command === 'backup' && there) throw new Error(`${file} already exists. Pick another name.`);
  if (command === 'restore' && !there) throw new Error(`${file} does not exist.`);

  const db = await Database.open(config.database.url, config.database.authToken);
  const storage = createStorage(config, db);
  try {
    const counts = command === 'backup' ? await backupTo(db, path.resolve(file), storage) : await restoreFrom(path.resolve(file), db, storage);
    console.log(`${command === 'backup' ? 'Saved to' : 'Restored from'} ${file}:`);
    for (const [table, n] of Object.entries(counts)) console.log(`  ${table}: ${n}`);
  } finally {
    await db.close();
  }
}

main().catch((err: Error) => {
  console.error(err.message);
  process.exit(1);
});
