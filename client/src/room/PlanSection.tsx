import { useState, type FormEvent } from 'react';
import { CalendarDays, CalendarPlus, Check, ListTree, Plus, Trash2 } from 'lucide-react';
import type { PlanItem, RoomState } from '../../../shared/types';
import { LIMITS } from '../../../shared/types';
import type { TocItem } from '../reader/types';
import { useToast } from '../components/Toasts';
import { downloadCalendarInvite, fromLocalInput, relative, toLocalInput } from '../schedule';
import { useSession } from '../session';
import { cx } from '../util';
import type { RoomPerspective } from './common';
import { siteOrigin } from './invite';
import type { RoomApi } from './useRoom';

const DAY = 86_400_000;

function tomorrowEvening() {
  const d = new Date(Date.now() + DAY);
  d.setHours(20, 0, 0, 0);
  return d.getTime();
}

/** Same clock time `days` later, also across daylight-saving changes. */
function addDays(at: number, days: number) {
  const d = new Date(at);
  d.setDate(d.getDate() + days);
  return d.getTime();
}

/** Spreads the open book's chapters over dates: "2 chapters every 7 days, starting Friday". */
function FromContents({ toc, onAdd, onCancel }: { toc: TocItem[]; onAdd: (items: { label: string; at: number }[]) => void; onCancel: () => void }) {
  const top = Math.min(...toc.map((t) => t.depth));
  const chapters = toc.filter((t) => t.depth === top);
  const [start, setStart] = useState(toLocalInput(tomorrowEvening()));
  const [days, setDays] = useState(7);
  const [per, setPer] = useState(1);
  const from = fromLocalInput(start);
  const items: { label: string; at: number }[] = [];
  if (from) {
    for (let i = 0; i < chapters.length; i += per) {
      const group = chapters.slice(i, i + per).map((c) => c.label);
      const label = group.length > 1 ? `${group[0]} – ${group[group.length - 1]}` : group[0];
      items.push({ label: label.slice(0, LIMITS.planLabel), at: addDays(from, (i / per) * days) });
    }
  }
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        onAdd(items);
      }}
    >
      <label className="field">
        <span>First date</span>
        <input className="input" type="datetime-local" value={start} required onChange={(e) => setStart(e.target.value)} />
      </label>
      <div className="row">
        <label className="field">
          <span>Chapters each time</span>
          <input className="input" type="number" min={1} max={50} value={per} onChange={(e) => setPer(Math.max(1, Math.floor(Number(e.target.value)) || 1))} />
        </label>
        <label className="field">
          <span>Days in between</span>
          <input className="input" type="number" min={1} max={90} value={days} onChange={(e) => setDays(Math.max(1, Math.floor(Number(e.target.value)) || 1))} />
        </label>
      </div>
      {items.length > 0 && (
        <p className="muted small">
          {items.length} date{items.length === 1 ? '' : 's'}, the last one on {new Date(items[items.length - 1].at).toLocaleDateString()}.
        </p>
      )}
      <div className="form-actions">
        <button type="button" className="btn small ghost" onClick={onCancel}>
          Cancel
        </button>
        <button className="btn small primary" disabled={!items.length || items.length > LIMITS.planItems}>
          {items.length > LIMITS.planItems ? `At most ${LIMITS.planItems} dates` : 'Add to schedule'}
        </button>
      </div>
    </form>
  );
}

/** Chapter-by-chapter schedule: everyone sees it, moderators edit it. */
export function PlanSection({ state, view, room, toc }: { state: RoomState; view: RoomPerspective; room: RoomApi; toc: TocItem[] }) {
  const toast = useToast();
  const { config } = useSession();
  const [mode, setMode] = useState<'view' | 'add' | 'contents'>('view');
  const [label, setLabel] = useState('');
  const [when, setWhen] = useState(() => toLocalInput(tomorrowEvening()));
  const { plan } = state.settings;
  const current = plan.find((item) => !item.done);
  const bookId = state.activeBookId;
  const titleOf = (id: string | null) => state.books.find((b) => b.id === id)?.title;
  const severalBooks = new Set(plan.map((p) => p.bookId)).size > 1;

  const save = (next: PlanItem[]) => room.actions.moderate({ type: 'plan.set', plan: next });
  const addAll = async (items: { label: string; at: number }[]) => {
    if (plan.length + items.length > LIMITS.planItems) {
      toast.show(`A schedule can have up to ${LIMITS.planItems} entries. Remove some first.`, 'error');
      return false;
    }
    return save([...plan, ...items.map((item) => ({ ...item, id: '', bookId, done: false }))]);
  };

  const add = async (e: FormEvent) => {
    e.preventDefault();
    const at = fromLocalInput(when);
    if (!at || !label.trim()) return;
    if (await addAll([{ label: label.trim(), at }])) {
      setLabel('');
      setWhen(toLocalInput(addDays(at, 7)));
    }
  };

  if (!view.isMod && plan.length === 0) return null;
  return (
    <section className="panel-section">
      <div className="section-head">
        <h3 className="section-title">
          <CalendarDays size={14} aria-hidden /> Reading schedule
        </h3>
        {plan.some((item) => !item.done && item.at > Date.now()) && (
          <button
            className="btn small ghost push-right"
            title="Add the dates to your calendar"
            onClick={() =>
              downloadCalendarInvite(
                plan.filter((item) => !item.done && item.at > Date.now()).map((item) => ({ at: item.at, title: `${state.name}: ${item.label}` })),
                `${siteOrigin(config)}/room/${state.id}`,
              )
            }
          >
            <CalendarPlus size={14} /> Calendar
          </button>
        )}
        {view.isMod && plan.length > 0 && (
          <button className="btn small ghost" onClick={() => window.confirm('Clear the whole schedule?') && void save([])}>
            Clear
          </button>
        )}
      </div>
      {plan.length === 0 && <p className="muted small">Plan which chapters to read by when. Everyone sees the dates in their own time zone.</p>}
      <ul className="plan-list">
        {plan.map((item) => {
          const late = !item.done && item.at < Date.now();
          return (
            <li key={item.id} className={cx('plan-item', item.done && 'done', item === current && 'current')}>
              {view.isMod ? (
                <input
                  type="checkbox"
                  checked={item.done}
                  aria-label={`${item.label} is read`}
                  onChange={(e) => void save(plan.map((p) => (p.id === item.id ? { ...p, done: e.target.checked } : p)))}
                />
              ) : (
                <span className="plan-mark" aria-label={item.done ? 'Read' : undefined}>
                  {item.done && <Check size={13} />}
                </span>
              )}
              <div className="plan-text">
                <span className="clamp-2">{item.label}</span>
                <span className={cx('small', late ? 'over-time' : 'muted')}>
                  {new Date(item.at).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}
                  {item === current && ` · ${relative(item.at)}`}
                  {severalBooks && item.bookId && ` · ${titleOf(item.bookId)}`}
                </span>
              </div>
              {view.isMod && (
                <button className="icon-btn ghost" aria-label={`Remove ${item.label}`} title="Remove" onClick={() => void save(plan.filter((p) => p.id !== item.id))}>
                  <Trash2 size={14} />
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {view.isMod && mode === 'view' && (
        <div className="row wrap">
          <button className="btn small" onClick={() => setMode('add')}>
            <Plus size={14} /> Add a date
          </button>
          {toc.length > 1 && (
            <button className="btn small" onClick={() => setMode('contents')}>
              <ListTree size={14} /> From the book's chapters
            </button>
          )}
        </div>
      )}
      {view.isMod && mode === 'contents' && (
        <FromContents
          toc={toc}
          onCancel={() => setMode('view')}
          onAdd={async (items) => {
            if (await addAll(items)) setMode('view');
          }}
        />
      )}
      {view.isMod && mode === 'add' && (
        <form className="form" onSubmit={add}>
          <label className="field">
            <span>What to read</span>
            <input
              className="input"
              value={label}
              maxLength={LIMITS.planLabel}
              list="plan-chapters"
              placeholder="Chapters 1–3"
              autoFocus
              onChange={(e) => setLabel(e.target.value)}
            />
            <datalist id="plan-chapters">
              {toc.slice(0, 200).map((t, i) => (
                <option key={i} value={t.label} />
              ))}
            </datalist>
          </label>
          <label className="field">
            <span>By when (your time zone)</span>
            <input className="input" type="datetime-local" value={when} required onChange={(e) => setWhen(e.target.value)} />
          </label>
          <div className="form-actions">
            <button type="button" className="btn small ghost" onClick={() => setMode('view')}>
              Done
            </button>
            <button className="btn small primary" disabled={!label.trim()}>
              Add
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
