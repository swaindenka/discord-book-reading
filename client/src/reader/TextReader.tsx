import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { marked, type Token, type TokensList } from 'marked';
import DOMPurify from 'dompurify';
import { HIGHLIGHT_COLORS, type HighlightColor } from '../../../shared/types';
import { usePagedSync } from './paged';
import { clearDomSelection, rangeFromOffsets, rectOf, textOffsets, useSelectionWatcher } from './selection';
import { breathe, domText, findAll, MAX_HITS, rangeOfHit } from './search';
import type { ReaderHandle, ReaderProps, SearchHit, TocItem } from './types';
import { cx } from '../util';

const PAGE_CHARS = 3200;

function escapeHtml(text: string) {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function decode(data: ArrayBuffer) {
  const bytes = new Uint8Array(data);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

/** Splits text into pages at paragraph boundaries, so every reader gets identical page numbers. */
function paginate<T>(items: T[], size: (item: T) => number): T[][] {
  const pages: T[][] = [];
  let current: T[] = [];
  let length = 0;
  for (const item of items) {
    const n = size(item);
    if (current.length && length + n > PAGE_CHARS) {
      pages.push(current);
      current = [];
      length = 0;
    }
    current.push(item);
    length += n;
  }
  if (current.length) pages.push(current);
  return pages.length ? pages : [[]];
}

function splitLong(paragraph: string): string[] {
  if (paragraph.length <= PAGE_CHARS * 1.5) return [paragraph];
  const sentences = paragraph.match(/[^.!?]+[.!?]+["'”’)]*\s*|[^.!?]+$/g) ?? [paragraph];
  const parts: string[] = [];
  let buffer = '';
  for (const sentence of sentences) {
    if (buffer && buffer.length + sentence.length > PAGE_CHARS) {
      parts.push(buffer.trim());
      buffer = '';
    }
    buffer += sentence;
  }
  if (buffer.trim()) parts.push(buffer.trim());
  return parts;
}

function plainTextPages(text: string): { pages: string[]; toc: TocItem[] } {
  const paragraphs = text
    .replace(/\r\n?/g, '\n')
    .split(/\n[ \t]*\n+/)
    .map((p) => p.replace(/^\n+|\s+$/g, ''))
    .filter((p) => p.trim())
    .flatMap(splitLong);
  const toc: TocItem[] = [];
  const pages = paginate(paragraphs, (p) => p.length + 40).map((group, index) =>
    group
      .map((p) => {
        const lines = p.split('\n');
        const avg = lines.reduce((sum, l) => sum + l.trim().length, 0) / lines.length;
        // Keep line breaks for verse and lists; re-flow hard-wrapped prose.
        const body = lines.length > 1 && avg < 48 ? lines.map((l) => escapeHtml(l)).join('<br>') : escapeHtml(lines.map((l) => l.trim()).join(' '));
        const heading = /^(chapter|part|book|section|prologue|epilogue)\b[^\n]{0,60}$/i.test(p.trim());
        if (heading) toc.push({ label: p.trim().slice(0, 80), depth: 0, page: index + 1 });
        return heading ? `<h2>${body}</h2>` : `<p>${body}</p>`;
      })
      .join('\n'),
  );
  return { pages, toc };
}

function markdownPages(text: string): { pages: string[]; toc: TocItem[] } {
  const tokens = marked.lexer(text);
  const toc: TocItem[] = [];
  const groups = paginate(tokens as Token[], (t) => ('raw' in t ? t.raw.length : 0) + 20);
  const pages = groups.map((group, index) => {
    for (const token of group) {
      if (token.type === 'heading' && token.depth <= 3) {
        toc.push({ label: token.text.slice(0, 80), depth: token.depth - 1, page: index + 1 });
      }
    }
    const list = Object.assign([...group], { links: (tokens as TokensList).links }) as TokensList;
    return DOMPurify.sanitize(marked.parser(list), { FORBID_TAGS: ['style', 'form', 'input', 'iframe'] });
  });
  return { pages, toc };
}

const COLOR_NAMES = Object.keys(HIGHLIGHT_COLORS) as HighlightColor[];
const supportsHighlights = typeof CSS !== 'undefined' && 'highlights' in CSS;

export const TextReader = forwardRef<ReaderHandle, ReaderProps>(function TextReader(
  { book, data, target, prefs, onNavigate, onMeta, onSelection, highlights },
  ref,
) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const articleRef = useRef<HTMLElement>(null);
  /** The search result being shown. */
  const [found, setFound] = useState<SearchHit | null>(null);
  const { pages, toc } = useMemo(() => {
    const text = decode(data);
    return book.format === 'md' ? markdownPages(text) : plainTextPages(text);
  }, [data, book.format]);
  const { page, goToPage, markRendered, onScroll, position, goTo, revealRange } = usePagedSync({ pageCount: pages.length, target, onNavigate, scrollRef });

  useImperativeHandle(
    ref,
    () => ({
      next: () => goToPage(page + 1),
      prev: () => goToPage(page - 1),
      goToPage,
      goToToc: (item) => item.page && goToPage(item.page),
      goToHighlight: (h) => {
        if (h.anchor.kind !== 'text') return;
        if (h.anchor.page !== page) {
          goToPage(h.anchor.page);
          return;
        }
        const range = articleRef.current && rangeFromOffsets(articleRef.current, h.anchor.start, h.anchor.end);
        range?.startContainer.parentElement?.scrollIntoView({ block: 'center' });
      },
      position,
      goTo,
      goToHit: (hit) => {
        setFound(hit);
        if (hit?.page) goToPage(hit.page);
      },
      search: async (query, onHits, signal) => {
        const hits: SearchHit[] = [];
        for (let i = 0; i < pages.length && hits.length < MAX_HITS; i++) {
          // Parsed the same way as the page on screen, so match numbers agree.
          const { body } = new DOMParser().parseFromString(pages[i], 'text/html');
          findAll(domText(body).raw, query, MAX_HITS - hits.length).forEach(({ before, match, after }, nth) =>
            hits.push({ id: `${i}-${nth}`, query, nth, label: `Page ${i + 1}`, page: i + 1, before, match, after }),
          );
          if (i % 20 === 19) {
            onHits([...hits], (i + 1) / pages.length);
            await breathe();
            if (signal.aborted) return;
          }
        }
        onHits(hits, 1);
      },
    }),
    [goToPage, page, position, goTo, pages],
  );

  useSelectionWatcher(articleRef, (range) => {
    const article = articleRef.current;
    if (!range || !article) return onSelection(null);
    const offsets = textOffsets(article, range);
    onSelection({
      text: range.toString(),
      rect: rectOf(range),
      anchor: offsets ? { kind: 'text', page, ...offsets } : null,
      position: position(),
      label: `Page ${page}`,
      clear: clearDomSelection,
    });
  });

  // Clicking inside a saved highlight opens its menu (CSS highlights aren't elements,
  // so find the character under the pointer instead).
  const onArticleClick = (e: React.MouseEvent) => {
    const article = articleRef.current;
    if (!highlights.onClick || !article || !window.getSelection()?.isCollapsed) return;
    const doc = document as Document & {
      caretPositionFromPoint?(x: number, y: number): { offsetNode: Node; offset: number } | null;
      caretRangeFromPoint?(x: number, y: number): Range | null;
    };
    const caret = doc.caretPositionFromPoint?.(e.clientX, e.clientY);
    const range = caret ? null : doc.caretRangeFromPoint?.(e.clientX, e.clientY);
    const node = caret?.offsetNode ?? range?.startContainer;
    const offset = caret?.offset ?? range?.startOffset ?? 0;
    if (!node || !article.contains(node)) return;
    const before = document.createRange();
    before.selectNodeContents(article);
    before.setEnd(node, offset);
    const at = before.toString().length;
    const hit = [...highlights.items]
      .reverse()
      .find((h) => h.anchor.kind === 'text' && h.anchor.page === page && at >= h.anchor.start && at < h.anchor.end);
    if (!hit || hit.anchor.kind !== 'text') return;
    const hitRange = rangeFromOffsets(article, hit.anchor.start, hit.anchor.end);
    if (hitRange) highlights.onClick(hit.id, rectOf(hitRange));
  };

  // Paint highlights with the CSS Custom Highlight API (no DOM changes needed).
  useLayoutEffect(() => {
    const article = articleRef.current;
    if (!supportsHighlights || !article) return;
    const byColor = new Map<HighlightColor, Range[]>();
    for (const h of highlights.items) {
      if (h.anchor.kind !== 'text' || h.anchor.page !== page) continue;
      const range = rangeFromOffsets(article, h.anchor.start, h.anchor.end);
      if (range) byColor.set(h.color, [...(byColor.get(h.color) ?? []), range]);
    }
    for (const color of COLOR_NAMES) {
      const ranges = byColor.get(color);
      if (ranges?.length) CSS.highlights.set(`rr-${color}`, new Highlight(...ranges));
      else CSS.highlights.delete(`rr-${color}`);
    }
  }, [highlights.items, page, pages]);

  useEffect(
    () => () => {
      if (supportsHighlights) [...COLOR_NAMES, 'found'].forEach((name) => CSS.highlights.delete(`rr-${name}`));
    },
    [],
  );

  useEffect(() => {
    onMeta({ label: `Page ${page} of ${pages.length}`, page, pageCount: pages.length, toc });
  }, [page, pages.length, toc, onMeta]);

  useLayoutEffect(() => {
    markRendered(page);
  }, [page, prefs.fontScale, markRendered]);

  // Mark the search result and scroll to it.
  useLayoutEffect(() => {
    const article = articleRef.current;
    if (supportsHighlights) CSS.highlights.delete('rr-found');
    if (!article || !found || found.page !== page) return;
    const range = rangeOfHit(article, found);
    if (!range) return;
    if (supportsHighlights) {
      const mark = new Highlight(range);
      mark.priority = 1;
      CSS.highlights.set('rr-found', mark);
    }
    revealRange(range);
  }, [found, page, revealRange]);

  return (
    <div className={cx('paged-scroll text-scroll', `page-theme-${prefs.theme}`)} ref={scrollRef} onScroll={onScroll}>
      <article
        ref={articleRef}
        onClick={onArticleClick}
        className={cx('text-page', book.format === 'md' && 'markdown')}
        style={{ fontSize: `${1.12 * prefs.fontScale}rem` }}
        // Plain text is escaped; Markdown output is sanitised with DOMPurify.
        dangerouslySetInnerHTML={{ __html: pages[page - 1] ?? '' }}
      />
    </div>
  );
});
