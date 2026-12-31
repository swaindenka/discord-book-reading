import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Database } from './db.js';
import type { ErrorLog } from './errors.js';
import type { BookStorage } from './storage.js';

const FIRST_RUN_MS = 10 * 60_000;
const INTERVAL_MS = 6 * 3600_000;
const TEMP_MAX_AGE_MS = 24 * 3600_000;

/** Removes what interrupted uploads and crashes leave behind. */
export class Housekeeping {
  private suspects = new Set<string>();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: Database,
    private readonly storage: BookStorage,
    private readonly errors: ErrorLog,
    private readonly uploadDir: string,
  ) {}

  start() {
    const loop = (delay: number) => {
      this.timer = setTimeout(() => {
        this.run()
          .catch((err) => this.errors.record('housekeeping', err))
          .finally(() => this.timer && loop(this.suspects.size ? FIRST_RUN_MS : INTERVAL_MS));
      }, delay);
      this.timer.unref();
    };
    loop(FIRST_RUN_MS);
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /**
   * A stored file without a book is only deleted when it was already an orphan on the previous
   * run: during a deploy, the old server may still be halfway through an upload.
   */
  async run(): Promise<string[]> {
    const stored = await this.storage.keys();
    const known = await this.db.storageKeys();
    const orphans = stored.filter((key) => !known.has(key));
    const removed = orphans.filter((key) => this.suspects.has(key));
    for (const key of removed) await this.storage.remove(key);
    this.suspects = new Set(orphans.filter((key) => !removed.includes(key)));
    if (removed.length) console.log(`[housekeeping] Removed ${removed.length} leftover file(s).`);
    await this.cleanUploads();
    await this.db.pruneLogs();
    return removed;
  }

  private async cleanUploads() {
    for (const name of await readdir(this.uploadDir).catch(() => [])) {
      const file = path.join(this.uploadDir, name);
      const info = await stat(file).catch(() => null);
      if (info?.isFile() && Date.now() - info.mtimeMs > TEMP_MAX_AGE_MS) await rm(file, { force: true });
    }
  }
}
