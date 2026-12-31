import { useEffect, useMemo, useState } from 'react';
import type { ChatMessage } from '../../../shared/types';
import { loadPref, savePref } from '../util';

/**
 * How many chat messages arrived since you last looked, remembered per room on this device.
 * On your first visit everything so far counts as read.
 */
export function useUnread(roomId: string, messages: ChatMessage[], joined: boolean, me: string | undefined, visible: boolean) {
  const key = `read:${roomId}`;
  const [readUntil, setReadUntil] = useState(() => loadPref<{ at: number | null }>(key, { at: null }).at);
  const latest = messages[messages.length - 1]?.createdAt ?? 0;

  useEffect(() => {
    if (!joined || (readUntil !== null && (!visible || latest <= readUntil))) return;
    const mark = () => {
      if (readUntil !== null && document.hidden) return;
      setReadUntil(latest);
      savePref(key, { at: latest });
    };
    mark();
    // Messages that came in while the tab was in the background are read on return.
    document.addEventListener('visibilitychange', mark);
    return () => document.removeEventListener('visibilitychange', mark);
  }, [joined, visible, latest, readUntil, key]);

  return useMemo(
    () => (readUntil === null ? 0 : messages.filter((m) => m.kind === 'user' && m.userId !== me && m.createdAt > readUntil).length),
    [messages, readUntil, me],
  );
}
