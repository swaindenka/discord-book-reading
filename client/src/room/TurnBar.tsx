import { useEffect, useRef } from 'react';
import { CalendarPlus, Check, ChevronDown, ChevronUp, Hand, LogOut, Mic, Play, SkipForward, UserPlus } from 'lucide-react';
import { downloadCalendarInvite, formatSession, isUpcoming } from '../schedule';
import type { RoomState } from '../../../shared/types';
import { Avatar } from '../components/ui';
import { cx, formatDuration } from '../util';
import { useToast } from '../components/Toasts';
import { useNow, type RoomPerspective } from './common';
import { siteOrigin } from './invite';
import { useSession } from '../session';
import type { RoomApi } from './useRoom';

export function TurnBar({
  state,
  view,
  room,
  collapsed = false,
  onCollapsedChange,
}: {
  state: RoomState;
  view: RoomPerspective;
  room: RoomApi;
  /** Collapsed: a small pill in the corner instead of the full bar. */
  collapsed?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
}) {
  const now = useNow(1000);
  const { reader } = state;
  const { actions } = room;
  const elapsed = reader ? now + room.clockOffset.current - reader.since : 0;
  const canStart = !reader && state.queue.length > 0 && (view.isMod || view.nextUp?.id === view.me.id);
  const queueLocked = state.settings.queueLocked && !view.isMod;
  const toast = useToast();
  const { config } = useSession();
  const limitMs = state.settings.turnMinutes * 60_000;
  const overTime = Boolean(reader && limitMs > 0 && elapsed >= limitMs);

  // Remind the reader once per turn when their suggested time is up.
  const reminded = useRef<number | null>(null);
  useEffect(() => {
    if (!overTime || !view.isReader || !reader || reminded.current === reader.since) return;
    reminded.current = reader.since;
    toast.show(`Your ${state.settings.turnMinutes} minutes are up. Finish at a good stopping point.`, 'info');
  }, [overTime, view.isReader, reader, state.settings.turnMinutes, toast]);

  const timer = (
    <span className={cx(overTime && 'over-time')}>
      {formatDuration(elapsed)}
      {limitMs > 0 && ` / ${formatDuration(limitMs)}`}
    </span>
  );

  if (collapsed) {
    return (
      <button
        className={cx('turn-pill', view.isReader && 'my-turn', overTime && 'over')}
        onClick={() => onCollapsedChange?.(false)}
        aria-label="Show turn bar"
        title="Show the turn bar"
      >
        {reader ? (
          <>
            <Avatar id={reader.id} name={reader.name} url={reader.avatarUrl} size={22} online={reader.online} />
            <span className="turn-pill-name clamp-1">{view.isReader ? 'Your turn' : reader.name}</span>
            <span className={cx('turn-pill-time', overTime && 'over-time')}>{formatDuration(elapsed)}</span>
          </>
        ) : (
          <span className="turn-pill-name">
            {view.queueIndex >= 0
              ? `#${view.queueIndex + 1} in line`
              : state.queue.length
                ? `${state.queue.length} in line`
                : 'Nobody reading'}
          </span>
        )}
        <ChevronUp size={16} aria-hidden />
      </button>
    );
  }

  return (
    <div className={cx('turn-bar', view.isReader && 'my-turn')}>
      {reader && limitMs > 0 && (
        <div className={cx('turn-meter', overTime && 'over')} aria-hidden>
          <div style={{ width: `${Math.min(100, (elapsed / limitMs) * 100)}%` }} />
        </div>
      )}
      <div className="turn-current">
        {reader ? (
          <>
            <Avatar id={reader.id} name={reader.name} url={reader.avatarUrl} size={34} online={reader.online} />
            <div className="turn-text">
              <strong>{view.isReader ? 'Your turn to read' : `${reader.name} is reading`}</strong>
              <span className="muted small">
                <Mic size={12} aria-hidden /> {timer}
                {overTime && <span className="over-time"> · over time</span>}
                {!reader.online && ' · disconnected'}
                {state.queue.length > 0 && view.nextUp && ` · next: ${view.nextUp.id === view.me.id ? 'you' : view.nextUp.name}`}
              </span>
            </div>
          </>
        ) : (
          <div className="turn-text">
            <strong>Nobody is reading</strong>
            <span className="muted small">
              {isUpcoming(state.settings.nextSessionAt) ? (
                <>
                  Next session: {formatSession(state.settings.nextSessionAt)}{' '}
                  <button
                    className="link-btn"
                    onClick={() =>
                      downloadCalendarInvite(
                        [{ at: state.settings.nextSessionAt!, title: `Reading: ${state.name}` }],
                        `${siteOrigin(config)}/room/${state.id}`,
                      )
                    }
                  >
                    <CalendarPlus size={12} aria-hidden /> Add to calendar
                  </button>
                </>
              ) : state.queue.length ? (
                `${state.queue.length} waiting in line`
              ) : (
                'Join the queue to take a turn'
              )}
            </span>
          </div>
        )}
      </div>

      <div className="turn-actions">
        {view.isReader ? (
          <>
            <button className="btn ghost" onClick={actions.passTurn} title="Hand the turn to the next person without reading">
              <SkipForward size={16} /> Pass
            </button>
            <button className="btn success" onClick={actions.finishTurn}>
              <Check size={16} /> Finish turn
            </button>
          </>
        ) : (
          <>
            {canStart && (
              <button className="btn success" onClick={actions.startTurn}>
                <Play size={16} /> {view.nextUp?.id === view.me.id ? 'Start reading' : 'Start next turn'}
              </button>
            )}
            {view.queueIndex >= 0 ? (
              <>
                <span className="queue-position">
                  <Hand size={14} aria-hidden /> #{view.queueIndex + 1} in line
                </span>
                <button className="btn ghost" onClick={actions.leaveQueue}>
                  <LogOut size={16} /> Leave queue
                </button>
              </>
            ) : (
              <button
                className="btn primary"
                onClick={actions.joinQueue}
                disabled={queueLocked}
                title={queueLocked ? 'The queue is locked by a moderator' : 'Get in line to read'}
              >
                <UserPlus size={16} /> {queueLocked ? 'Queue locked' : 'Join queue'}
              </button>
            )}
          </>
        )}
        {onCollapsedChange && (
          <button
            className="icon-btn ghost turn-collapse"
            onClick={() => onCollapsedChange(true)}
            aria-label="Hide turn bar"
            title="Hide the turn bar"
          >
            <ChevronDown size={18} />
          </button>
        )}
      </div>
    </div>
  );
}
