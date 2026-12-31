import { Fragment, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { BookOpen, Pencil, Reply, Send, Trash2, X } from 'lucide-react';
import type { ChatMessage, RoomState } from '../../../shared/types';
import { LIMITS } from '../../../shared/types';
import { Avatar } from '../components/ui';
import { useToast } from '../components/Toasts';
import { cx, formatDay, formatTime } from '../util';
import type { RoomPerspective } from './common';
import type { RoomApi } from './useRoom';

const URL_PATTERN = /(https?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]])/g;

function linkify(text: string): ReactNode[] {
  return text.split(URL_PATTERN).map((part, i) =>
    i % 2 === 1 ? (
      <a key={i} href={part} target="_blank" rel="noopener noreferrer nofollow">
        {part}
      </a>
    ) : (
      <Fragment key={i}>{part}</Fragment>
    ),
  );
}

/** Unsent text per room, so switching tabs doesn't lose it. */
const drafts = new Map<string, string>();

const GROUP_MS = 5 * 60_000;

export function ChatPanel({
  state,
  view,
  room,
  active,
}: {
  state: RoomState;
  view: RoomPerspective;
  room: RoomApi;
  active: boolean;
}) {
  const { messages, actions } = room;
  const [draft, setDraftState] = useState(() => drafts.get(state.id) ?? '');
  const setDraft = (text: string) => {
    setDraftState(text);
    drafts.set(state.id, text);
  };
  const [replyTo, setReplyTo] = useState<ChatMessage | null>(null);
  const [editing, setEditing] = useState<{ id: string; body: string } | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const toast = useToast();
  const listRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const before = useRef<{ first?: string; height: number }>({ height: 0 });

  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const first = messages[0]?.id;
    if (stickToBottom.current) el.scrollTop = el.scrollHeight;
    // Older messages were added on top: keep the ones being read in place.
    else if (before.current.first && first !== before.current.first) el.scrollTop += el.scrollHeight - before.current.height;
    before.current = { first, height: el.scrollHeight };
  }, [messages, active]);

  useEffect(() => {
    if (active) inputRef.current?.focus({ preventScroll: true });
  }, [active]);

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    const body = draft.trim();
    if (!body) return;
    const answered = replyTo;
    stickToBottom.current = true;
    // Clear the box right away, so the next message can be typed while this one is on its way.
    setDraft('');
    setReplyTo(null);
    inputRef.current?.focus();
    if (!(await actions.sendChat(body, answered?.id)) && !drafts.get(state.id)) {
      setDraft(body);
      setReplyTo(answered);
    }
  };

  const older = async () => {
    if (loadingOlder || !messages[0]) return;
    setLoadingOlder(true);
    stickToBottom.current = false;
    await room.loadOlder(messages[0].id).catch(toast.error);
    setLoadingOlder(false);
  };

  const saveEdit = async () => {
    if (!editing) return;
    const body = editing.body.trim();
    const original = messages.find((m) => m.id === editing.id)?.body;
    if (!body || body === original || (await actions.editMessage(editing.id, body))) {
      setEditing(null);
      inputRef.current?.focus();
    }
  };

  const startEdit = (m: ChatMessage) => {
    setReplyTo(null);
    setEditing({ id: m.id, body: m.body });
  };

  const showMessage = (id: string) => {
    const el = document.getElementById(`message-${id}`);
    if (!el) return toast.show('That message is further up. Load older messages to see it.');
    el.scrollIntoView({ block: 'center' });
    el.classList.remove('flash');
    void el.offsetWidth;
    el.classList.add('flash');
  };

  const mine = (m: ChatMessage) => m.userId !== null && m.userId === view.me.id;
  const canDelete = (m: ChatMessage) => view.isMod || mine(m);
  const mention = `@${view.me.name.toLowerCase()}`;

  return (
    <div className="chat">
      <div
        className="chat-list"
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
        }}
      >
        {messages.length === 0 && (
          <p className="muted small center chat-empty">No messages yet. Say hi to {state.name}!</p>
        )}
        {room.moreMessages && messages.length > 0 && (
          <button className="btn small ghost chat-older" onClick={older} disabled={loadingOlder}>
            {loadingOlder ? 'Loading…' : 'Load older messages'}
          </button>
        )}
        {messages.map((m, i) => {
          const prev = messages[i - 1];
          const newDay = !prev || formatDay(prev.createdAt) !== formatDay(m.createdAt);
          const grouped =
            !m.replyTo && !newDay && prev && prev.kind === 'user' && m.kind === 'user' && prev.userId === m.userId && m.createdAt - prev.createdAt < GROUP_MS;
          return (
            <Fragment key={m.id}>
              {newDay && <div className="chat-day">{formatDay(m.createdAt)}</div>}
              {m.kind === 'system' ? (
                <div className="chat-system">
                  <BookOpen size={12} aria-hidden />
                  <span>{m.body}</span>
                  <time className="muted">{formatTime(m.createdAt)}</time>
                </div>
              ) : (
                <div
                  id={`message-${m.id}`}
                  className={cx(
                    'chat-message',
                    grouped && 'grouped',
                    m.userId === view.me.id && 'mine',
                    m.body.toLowerCase().includes(mention) && 'mentioned',
                  )}
                >
                  {!grouped ? (
                    <Avatar id={m.userId ?? m.authorName} name={m.authorName} url={m.authorAvatar} size={32} />
                  ) : (
                    <time className="chat-gutter-time muted">{formatTime(m.createdAt)}</time>
                  )}
                  <div className="chat-content">
                    {m.replyTo && (
                      <button className="chat-quote" onClick={() => m.replyTo?.authorName && showMessage(m.replyTo.id)} disabled={!m.replyTo.authorName}>
                        <Reply size={12} aria-hidden />
                        {m.replyTo.authorName ? (
                          <>
                            <strong>{m.replyTo.authorName}</strong> <span>{m.replyTo.excerpt}</span>
                          </>
                        ) : (
                          <span>Deleted message</span>
                        )}
                      </button>
                    )}
                    {!grouped && (
                      <div className="chat-meta">
                        <strong>{m.authorName}</strong>
                        <time className="muted small">{formatTime(m.createdAt)}</time>
                      </div>
                    )}
                    {editing?.id === m.id ? (
                      <div className="chat-edit">
                        <textarea
                          className="input"
                          rows={2}
                          autoFocus
                          aria-label="Edit message"
                          value={editing.body}
                          maxLength={LIMITS.chatMessage}
                          onChange={(e) => setEditing({ id: m.id, body: e.target.value })}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') setEditing(null);
                            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                              e.preventDefault();
                              void saveEdit();
                            }
                          }}
                        />
                        <div className="form-actions">
                          <button className="btn small ghost" onClick={() => setEditing(null)}>
                            Cancel
                          </button>
                          <button className="btn small primary" onClick={saveEdit} disabled={!editing.body.trim()}>
                            Save
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="chat-body">
                        {linkify(m.body)}
                        {m.editedAt && <span className="muted small"> (edited)</span>}
                      </div>
                    )}
                  </div>
                  {editing?.id !== m.id && (
                    <div className="chat-tools">
                      <button
                        className="icon-btn ghost"
                        aria-label={`Reply to ${m.authorName}`}
                        title="Reply"
                        onClick={() => {
                          setReplyTo(m);
                          inputRef.current?.focus();
                        }}
                      >
                        <Reply size={14} />
                      </button>
                      {mine(m) && (
                        <button className="icon-btn ghost" aria-label="Edit message" title="Edit" onClick={() => startEdit(m)}>
                          <Pencil size={14} />
                        </button>
                      )}
                      {canDelete(m) && (
                        <button className="icon-btn ghost" aria-label="Delete message" title="Delete" onClick={() => actions.deleteMessage(m.id)}>
                          <Trash2 size={14} />
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}
            </Fragment>
          );
        })}
      </div>
      {replyTo && (
        <div className="chat-replying small">
          <Reply size={13} aria-hidden />
          <span className="clamp-1">
            Replying to <strong>{replyTo.authorName}</strong>: {replyTo.body}
          </span>
          <button className="icon-btn ghost" aria-label="Cancel reply" onClick={() => setReplyTo(null)}>
            <X size={14} />
          </button>
        </div>
      )}
      <form className="chat-form" onSubmit={submit}>
        <textarea
          ref={inputRef}
          className="input chat-input"
          rows={1}
          value={draft}
          maxLength={LIMITS.chatMessage}
          placeholder={`Message ${state.name}`}
          aria-label="Chat message"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setReplyTo(null);
            if (e.key === 'ArrowUp' && !draft) {
              // Like Discord: arrow up in an empty box edits your last message.
              const last = messages.findLast(mine);
              if (last) {
                e.preventDefault();
                startEdit(last);
              }
            }
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            }
          }}
        />
        <button className="icon-btn primary" aria-label="Send" disabled={!draft.trim()}>
          <Send size={16} />
        </button>
      </form>
    </div>
  );
}
