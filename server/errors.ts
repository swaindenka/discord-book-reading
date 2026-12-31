import { createHash } from 'node:crypto';
import type { Database } from './db.js';
import type { Notifier } from './notifier.js';

const ALERT_EVERY_MS = 10 * 60_000;
const ALERTS_PER_HOUR = 6;

/**
 * Remembers unexpected errors (server and browser) so site admins can see them in the app,
 * and optionally posts new ones to a Discord channel. Repeats are counted, not duplicated.
 */
export class ErrorLog {
  private lastAlert = new Map<string, number>();
  private alerts: number[] = [];

  constructor(
    private readonly db: Database,
    private readonly notifier: Notifier,
    private readonly webhookUrl: string,
  ) {}

  /** Never throws: logging must not cause new errors. */
  record(source: string, error: unknown) {
    const err = error instanceof Error ? error : new Error(String(error));
    console.error(`[${source}]`, err);
    const message = err.message.slice(0, 300) || err.name;
    const detail = (err.stack ?? '').slice(0, 3000);
    // Numbers and IDs vary between repeats of the same problem.
    const id = createHash('sha256').update(`${source}|${message.replace(/\d+/g, '#')}`).digest('base64url').slice(0, 16);
    this.db.logError({ id, source, message, detail }).catch((e) => console.error('[errors] could not store an error', e));
    this.alert(id, source, message);
  }

  private alert(id: string, source: string, message: string) {
    if (!this.webhookUrl) return;
    const now = Date.now();
    this.alerts = this.alerts.filter((t) => now - t < 3600_000);
    if (now - (this.lastAlert.get(id) ?? 0) < ALERT_EVERY_MS || this.alerts.length >= ALERTS_PER_HOUR) return;
    if (this.lastAlert.size > 500) this.lastAlert.clear();
    this.lastAlert.set(id, now);
    this.alerts.push(now);
    const text = message.replace(/`/g, "'");
    void this.notifier.send(this.webhookUrl, { content: `⚠️ **${source}** error:\n\`\`\`\n${text}\n\`\`\`` });
  }
}
