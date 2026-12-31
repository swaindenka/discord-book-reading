import {
  HIGHLIGHT_LIMITS,
  LIMITS,
  type BookFormat,
  type HighlightAnchor,
  type PlanItem,
  type Position,
} from '../../shared/types.js';
import { cleanLine, newId, UserError } from './common.js';

export function validatePosition(value: unknown): Position | null {
  if (!value || typeof value !== 'object') return null;
  const p = value as Record<string, unknown>;
  if (p.kind === 'page') {
    const page = Number(p.page);
    if (!Number.isInteger(page) || page < 1 || page > 1_000_000) return null;
    const scroll = p.scroll === undefined ? undefined : Number(p.scroll);
    if (scroll !== undefined && !(scroll >= 0 && scroll <= 1)) return null;
    return scroll === undefined ? { kind: 'page', page } : { kind: 'page', page, scroll: Math.round(scroll * 10000) / 10000 };
  }
  if (p.kind === 'cfi') {
    if (typeof p.cfi !== 'string' || !p.cfi.startsWith('epubcfi(') || p.cfi.length > 1000) return null;
    const out: Position = { kind: 'cfi', cfi: p.cfi };
    const percent = Number(p.percent);
    if (p.percent !== undefined && percent >= 0 && percent <= 100) out.percent = Math.round(percent * 10) / 10;
    if (typeof p.label === 'string' && p.label.trim()) out.label = p.label.trim().slice(0, 200);
    return out;
  }
  return null;
}

const unit = (n: number) => Number.isFinite(n) && n >= -0.001 && n <= 1.001;
const round4 = (n: number) => Math.round(Math.min(1, Math.max(0, n)) * 10000) / 10000;

/** Checks a highlight anchor sent by a client against the book's format. */
export function validateAnchor(value: unknown, format: BookFormat): HighlightAnchor | null {
  if (!value || typeof value !== 'object') return null;
  const a = value as Record<string, unknown>;
  const page = Number(a.page);
  const validPage = Number.isInteger(page) && page >= 1 && page <= 1_000_000;
  if (format === 'epub') {
    if (a.kind !== 'cfi' || typeof a.cfiRange !== 'string' || !a.cfiRange.startsWith('epubcfi(') || a.cfiRange.length > 2000) {
      return null;
    }
    return { kind: 'cfi', cfiRange: a.cfiRange };
  }
  if (format === 'pdf' || format === 'cbz') {
    if (a.kind !== 'rects' || !validPage || !Array.isArray(a.rects)) return null;
    if (a.rects.length === 0 || a.rects.length > HIGHLIGHT_LIMITS.rects) return null;
    const rects: [number, number, number, number][] = [];
    for (const r of a.rects) {
      if (!Array.isArray(r) || r.length !== 4 || !r.every((n) => typeof n === 'number' && unit(n))) return null;
      const [x, y, w, h] = r.map(round4);
      if (w <= 0 || h <= 0) return null;
      rects.push([x, y, Math.min(w, 1 - x), Math.min(h, 1 - y)]);
    }
    return { kind: 'rects', page, rects };
  }
  const start = Number(a.start);
  const end = Number(a.end);
  if (a.kind !== 'text' || !validPage || !Number.isInteger(start) || !Number.isInteger(end)) return null;
  if (start < 0 || end <= start || end - start > 50_000) return null;
  return { kind: 'text', page, start, end };
}

export function describeProgress(start: Position | null, end: Position | null): string {
  if (!end) return '';
  if (end.kind === 'page' && (!start || start.kind === 'page')) {
    const from = start?.page ?? end.page;
    return from === end.page ? ` (page ${end.page})` : ` (pages ${Math.min(from, end.page)}–${Math.max(from, end.page)})`;
  }
  if (end.kind === 'cfi' && end.percent !== undefined) {
    const from = start?.kind === 'cfi' ? start.percent : undefined;
    return from !== undefined && Math.round(from) !== Math.round(end.percent)
      ? ` (${Math.round(from)}% → ${Math.round(end.percent)}%)`
      : ` (at ${Math.round(end.percent)}%)`;
  }
  return '';
}

/** Checks a reading schedule sent by a client and puts it in date order. */
export function validatePlan(value: unknown, bookIds: Set<string>): PlanItem[] {
  if (!Array.isArray(value)) throw new UserError('Invalid schedule.');
  if (value.length > LIMITS.planItems) throw new UserError(`A schedule can have up to ${LIMITS.planItems} entries.`);
  const now = Date.now();
  return value
    .map((raw) => {
      const item = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
      const label = cleanLine(item.label, LIMITS.planLabel);
      const at = Number(item.at);
      if (!label) throw new UserError('Every schedule entry needs a name.');
      if (!Number.isFinite(at) || Math.abs(at - now) > 2 * 366 * 86_400_000) throw new UserError('Pick dates within the next two years.');
      return {
        id: typeof item.id === 'string' && /^[\w-]{1,24}$/.test(item.id) ? item.id : newId(),
        bookId: typeof item.bookId === 'string' && bookIds.has(item.bookId) ? item.bookId : null,
        label,
        at: Math.round(at),
        done: item.done === true,
      };
    })
    .sort((a, b) => a.at - b.at);
}
