// Starts the built server on an empty, temporary data folder. E2E_SETTINGS (JSON) overrides settings.
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(os.tmpdir(), 'rr-e2e-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
Object.assign(process.env, {
  NODE_ENV: 'production',
  DATA_DIR: dir,
  DATABASE_URL: '',
  DEV_LOGIN: 'true',
  SESSION_SECRET: 'browser-tests',
  PUBLIC_URL: `http://localhost:${process.env.PORT}`,
  DISCORD_CLIENT_ID: '',
  DISCORD_CLIENT_SECRET: '',
  DICTIONARY_PROVIDER: 'offline',
  ADMIN_USER_IDS: 'dev-site-admin',
  ...JSON.parse(process.env.E2E_SETTINGS ?? '{}'),
});
await import('../dist/server/server/index.js');
