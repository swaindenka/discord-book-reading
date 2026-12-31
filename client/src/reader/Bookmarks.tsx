import { useCallback, useEffect, useMemo, useState } from 'react';
import { Bookmark as BookmarkIcon, BookmarkPlus, Download, Pencil, Trash2 } from 'lucide-react';
import type { BookInfo, Bookmark, Position } from '../../../shared/types';
import { LIMITS } from '../../../shared/types';
import { api } from '../api';
import { useToast } from '../components/Toasts';
import { Menu } from '../components/ui';
import { downloadText, markdownQuote, markdownText } from '../download';

const fraction = (p: Position) => (p.kind === 'page' ? p.page + (p.scroll ?? 0) : (p.percent ?? 0));

/** Your own bookmarks in one book; nobody else sees them. */
export function useBookmarks(bookId: string) {
  const toast = useToast();
  const [items, setItems] = useState<Bookmark[]>([]);

  useEffect(() => {
    let alive = true;
    setItems([]);
    api
      .bookmarks(bookId)
      .then((res) => alive && setItems(res.bookmarks))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [bookId]);

  const add = useCallback(
    async (position: Position, label: string, quote = '') => {
      try {
        const { bookmark } = await api.addBookmark(bookId, { position, label, quote: quote.trim().slice(0, LIMITS.bookmarkQuote) });
        setItems((list) => [...list, bookmark]);
        toast.show('Saved to your bookmarks.', 'success');
      } catch (err) {
        toast.error(err);
      }
    },
    [bookId, toast],
  );
  const setNote = useCallback(
    async (id: string, note: string) => {
      try {
        await api.setBookmarkNote(id, note);
        setItems((list) => list.map((b) => (b.id === id ? { ...b, note } : b)));
        return true;
      } catch (err) {
        toast.error(err);
        return false;
      }
    },
    [toast],
  );
  const remove = useCallback(
    async (id: string) => {
      try {
        await api.deleteBookmark(id);
        setItems((list) => list.filter((b) => b.id !== id));
      } catch (err) {
        toast.error(err);
      }
    },
    [toast],
  );
  const sorted = useMemo(() => [...items].sort((a, b) => fraction(a.position) - fraction(b.position) || a.createdAt - b.createdAt), [items]);
  return { items: sorted, add, setNote, remove };
}

/** A short text field with Save and Cancel, used for notes. */
export function NoteEditor({
  value,
  maxLength,
  label,
  onSave,
  onCancel,
}: {
  value: string;
  maxLength: number;
  label: string;
  onSave: (note: string) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState(value);
  return (
    <form
      className="note-editor"
      onSubmit={(e) => {
        e.preventDefault();
        onSave(text.trim());
      }}
    >
      <textarea
        className="input"
        rows={3}
        autoFocus
        value={text}
        maxLength={maxLength}
        aria-label={label}
        placeholder="Write a note…"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            onSave(text.trim());
          }
          if (e.key === 'Escape') {
            e.stopPropagation();
            e.nativeEvent.stopImmediatePropagation();
            onCancel();
          }
        }}
      />
      <div className="form-actions">
        <button type="button" className="btn small ghost" onClick={onCancel}>
          Cancel
        </button>
        <button className="btn small primary">Save note</button>
      </div>
    </form>
  );
}

function exportBookmarks(book: BookInfo, items: Bookmark[]) {
  const lines = [`# My notes on ${markdownText(book.title)}`, ''];
  if (book.author) lines.push(`by ${markdownText(book.author)}`, '');
  for (const b of items) {
    lines.push(`## ${markdownText(b.label || 'Bookmark')}`, '');
    if (b.quote) lines.push(markdownQuote(b.quote), '');
    if (b.note) lines.push(b.note, '');
  }
  downloadText(`${book.title} - my notes.md`, lines.join('\n'), 'text/markdown');
}

export function BookmarksMenu({
  book,
  bookmarks,
  onAdd,
  onGo,
}: {
  book: BookInfo;
  bookmarks: ReturnType<typeof useBookmarks>;
  onAdd: () => void;
  onGo: (position: Position) => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const { items } = bookmarks;
  return (
    <Menu
      label={`Your bookmarks (${items.length})`}
      align="start"
      trigger={
        <span className="hl-trigger">
          <BookmarkIcon size={16} aria-hidden />
          {items.length > 0 && <span className="hl-count">{items.length}</span>}
        </span>
      }
    >
      {(close) => (
        <div className="hl-menu">
          <div className="hl-menu-head">
            <strong>Your bookmarks</strong>
            {items.length > 0 && (
              <button className="btn small ghost" onClick={() => exportBookmarks(book, items)}>
                <Download size={14} /> Export
              </button>
            )}
          </div>
          <button className="btn small block" onClick={onAdd}>
            <BookmarkPlus size={15} /> Bookmark this page
          </button>
          <p className="muted small hl-empty">Only you can see these.</p>
          <div className="hl-list">
            {items.map((b) => (
              <div key={b.id} className="hl-item">
                {editing === b.id ? (
                  <NoteEditor
                    value={b.note}
                    maxLength={LIMITS.bookmarkNote}
                    label="Bookmark note"
                    onCancel={() => setEditing(null)}
                    onSave={async (note) => (await bookmarks.setNote(b.id, note)) && setEditing(null)}
                  />
                ) : (
                  <>
                    <button
                      className="hl-item-main"
                      onClick={() => {
                        close();
                        onGo(b.position);
                      }}
                    >
                      <span className="hl-item-text">
                        <strong className="clamp-1">{b.label || 'Bookmark'}</strong>
                        {b.quote && <span className="clamp-2 muted">“{b.quote}”</span>}
                        {b.note && <span className="hl-note">{b.note}</span>}
                      </span>
                    </button>
                    <button className="icon-btn ghost" aria-label={`Edit note for ${b.label}`} title="Note" onClick={() => setEditing(b.id)}>
                      <Pencil size={14} />
                    </button>
                    <button className="icon-btn ghost" aria-label={`Delete bookmark ${b.label}`} title="Delete" onClick={() => void bookmarks.remove(b.id)}>
                      <Trash2 size={14} />
                    </button>
                  </>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </Menu>
  );
}
