import { api } from './api';

const MAX_REPORTS = 5;
const seen = new Set<string>();

/** Tells the site's admins about a crash. A few per visit, and never the same one twice. */
export function reportError(error: unknown, where = window.location.pathname) {
  const err = error instanceof Error ? error : new Error(String(error));
  // Not ours, or not a problem: cancelled requests, browser extensions, layout notices.
  if (err.name === 'AbortError' || /^Script error|ResizeObserver loop/.test(err.message)) return;
  if (/(chrome|moz|safari-web)-extension:/.test(err.stack ?? '')) return;
  if (seen.has(err.message) || seen.size >= MAX_REPORTS) return;
  seen.add(err.message);
  api.reportError({ message: `${err.name}: ${err.message}`, stack: err.stack ?? '', where }).catch(() => {});
}

export function watchForErrors() {
  window.addEventListener('error', (e) => e.error && reportError(e.error));
  window.addEventListener('unhandledrejection', (e) => e.reason instanceof Error && reportError(e.reason));
}
