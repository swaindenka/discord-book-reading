import { useEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';
import { Menu } from '../components/ui';
import { cx } from '../util';
import { foldQuery, MAX_HITS } from './search';
import type { ReaderHandle, SearchHit } from './types';

/** Finds words in the open book. Results stay until the search is cleared. */
export function SearchMenu({ handle }: { handle: RefObject<ReaderHandle | null> }) {
  const [query, setQuery] = useState('');
  const [searched, setSearched] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState(false);
  const [current, setCurrent] = useState(-1);
  const running = useRef<AbortController | null>(null);

  useEffect(() => () => running.current?.abort(), []);

  const run = async (e: FormEvent) => {
    e.preventDefault();
    if (query === searched && hits.length) return go(current + 1);
    running.current?.abort();
    const controller = new AbortController();
    running.current = controller;
    setHits([]);
    setCurrent(-1);
    setError(false);
    setSearched(query);
    setProgress(0);
    handle.current?.goToHit?.(null);
    try {
      await handle.current?.search?.(
        query,
        (found, done) => {
          if (controller.signal.aborted) return;
          setHits(found);
          setProgress(done);
        },
        controller.signal,
      );
    } catch {
      if (!controller.signal.aborted) setError(true);
    }
    if (!controller.signal.aborted) setProgress(null);
  };

  const go = (index: number) => {
    if (!hits.length) return;
    const next = (index + hits.length) % hits.length;
    setCurrent(next);
    handle.current?.goToHit?.(hits[next]);
  };

  const clear = () => {
    running.current?.abort();
    setQuery('');
    setSearched('');
    setHits([]);
    setCurrent(-1);
    setProgress(null);
    handle.current?.goToHit?.(null);
  };

  return (
    <div className={cx('search-tool', current >= 0 && 'active')}>
      <Menu label="Search in this book" align="start" trigger={<Search size={17} />}>
        {(close) => (
          <div className="hl-menu search-menu">
            <form className="search-form" role="search" onSubmit={run}>
              <input
                className="input"
                type="search"
                value={query}
                autoFocus
                maxLength={100}
                placeholder="Search in this book"
                aria-label="Search in this book"
                onChange={(e) => setQuery(e.target.value)}
              />
              <button className="btn primary" disabled={foldQuery(query).length < 2}>
                Search
              </button>
            </form>
            <p className="muted small search-status" role="status">
              {error
                ? "The search didn't work. Please try again."
                : progress !== null
                  ? `Searching… ${Math.round(progress * 100)}%`
                  : searched && hits.length === 0
                    ? `Nothing found for “${searched}”.`
                    : hits.length >= MAX_HITS
                      ? `The first ${MAX_HITS} results`
                      : hits.length > 0 && `${hits.length} result${hits.length === 1 ? '' : 's'}`}
            </p>
            <div className="hl-list">
              {hits.map((hit, i) => (
                <button
                  key={hit.id}
                  className={cx('hl-item hl-item-main', i === current && 'current')}
                  onClick={() => {
                    close();
                    go(i);
                  }}
                >
                  <span className="hl-item-text">
                    <span>
                      {hit.before}
                      <mark>{hit.match}</mark>
                      {hit.after}
                    </span>
                    <span className="muted small">{hit.label}</span>
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}
      </Menu>
      {current >= 0 && (
        <>
          <span className="small tabular">
            {current + 1}/{hits.length}
          </span>
          <button className="icon-btn ghost" aria-label="Previous result" title="Previous result" onClick={() => go(current - 1)}>
            <ChevronUp size={16} />
          </button>
          <button className="icon-btn ghost" aria-label="Next result" title="Next result" onClick={() => go(current + 1)}>
            <ChevronDown size={16} />
          </button>
          <button className="icon-btn ghost" aria-label="End search" title="End search" onClick={clear}>
            <X size={16} />
          </button>
        </>
      )}
    </div>
  );
}
