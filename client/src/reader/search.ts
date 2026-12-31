import type { SearchHit } from './types';

/** Enough to browse; more would only slow the list down. */
export const MAX_HITS = 200;
const CONTEXT = 48;

const FOLD: Record<string, string> = { '‘': "'", '’': "'", '‚': "'", '“': '"', '”': '"', '„': '"', '–': '-', '—': '-', '‐': '-', '‑': '-' };

/**
 * Lower-cases, drops accents and soft hyphens, straightens quotes and squeezes white space,
 * so "Café’s  end" is found by "cafe's end". `map[i]` is where folded character i came from.
 */
export function fold(text: string): { text: string; map: number[] } {
  let out = '';
  const map: number[] = [];
  let space = true;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\u00ad' || c === '\u200b') continue;
    if (/\s/.test(c)) {
      if (space) continue;
      space = true;
      out += ' ';
      map.push(i);
      continue;
    }
    space = false;
    const plain = (FOLD[c] ?? c).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[\u0300-\u036f]/g, '').replace(/ı/g, 'i');
    for (const p of plain) {
      out += p;
      for (let n = 0; n < p.length; n++) map.push(i);
    }
  }
  return { text: out, map };
}

export const foldQuery = (query: string) => fold(query).text.trim();

export interface Match {
  /** Offsets in the original text. */
  start: number;
  end: number;
  before: string;
  match: string;
  after: string;
}

export function findAll(raw: string, query: string, limit = MAX_HITS): Match[] {
  const needle = foldQuery(query);
  if (!needle) return [];
  const { text, map } = fold(raw);
  const out: Match[] = [];
  for (let at = text.indexOf(needle); at >= 0 && out.length < limit; at = text.indexOf(needle, at + needle.length)) {
    const end = at + needle.length;
    const start = map[at];
    const stop = map[end - 1] + 1;
    const tidy = (s: string) => s.replace(/\s+/g, ' ');
    out.push({
      start,
      end: stop,
      before: (at > CONTEXT ? '…' : '') + tidy(raw.slice(map[Math.max(0, at - CONTEXT)], start)),
      match: tidy(raw.slice(start, stop)),
      after: tidy(raw.slice(stop, map[Math.min(map.length - 1, end + CONTEXT)] + 1)) + (end + CONTEXT < text.length ? '…' : ''),
    });
  }
  return out;
}

const BLOCK = new Set(
  'ADDRESS ARTICLE ASIDE BLOCKQUOTE BODY DD DIV DL DT FIGCAPTION FIGURE FOOTER H1 H2 H3 H4 H5 H6 HEADER HR LI MAIN NAV OL P PRE SECTION TABLE TBODY TD TH TR UL'.split(' '),
);

/** The text of a page with line breaks between blocks, and which text node each stretch came from. */
export function domText(root: Node) {
  const pieces: { node: Text; at: number }[] = [];
  let raw = '';
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      pieces.push({ node: node as Text, at: raw.length });
      raw += (node as Text).data;
      return;
    }
    // EPUB pages are XHTML, where tag names keep their lower case.
    const tag = node.nodeName.toUpperCase();
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'HEAD') return;
    if (tag === 'BR') {
      raw += '\n';
      return;
    }
    const block = BLOCK.has(tag);
    if (block) raw += '\n';
    for (let child = node.firstChild; child; child = child.nextSibling) walk(child);
    if (block) raw += '\n';
  };
  walk(root);

  const locate = (offset: number, isEnd: boolean): [Text, number] | null => {
    for (let i = pieces.length - 1; i >= 0; i--) {
      const { node, at } = pieces[i];
      if (isEnd ? at < offset : at <= offset) return [node, Math.min(offset - at, node.data.length)];
    }
    return null;
  };
  const range = (start: number, end: number): Range | null => {
    const from = locate(start, false);
    const to = locate(end, true);
    if (!from || !to) return null;
    const r = root.ownerDocument!.createRange();
    r.setStart(...from);
    r.setEnd(...to);
    return r;
  };
  return { raw, range };
}

/** Finds the match a search result stands for once its page is on screen. */
export function rangeOfHit(root: Node, hit: SearchHit): Range | null {
  const { raw, range } = domText(root);
  const match = findAll(raw, hit.query, hit.nth + 1)[hit.nth];
  return match ? range(match.start, match.end) : null;
}

/** Lets the page stay responsive during long searches. */
export const breathe = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
