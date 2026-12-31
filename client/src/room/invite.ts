import { useCallback } from 'react';
import type { AppConfig } from '../../../shared/types';
import { inDiscord } from '../activity';
import { useToast } from '../components/Toasts';
import { useSession } from '../session';
import type { RoomApi } from './useRoom';

/** The site's own address. Inside Discord the page runs on a discordsays.com address that is useless to others. */
export const siteOrigin = (config: AppConfig) => (inDiscord ? config.publicUrl : window.location.origin);

/** Copies the room's link; for private rooms that is the secret invite link. */
export function useCopyInvite(room: RoomApi) {
  const toast = useToast();
  const { config } = useSession();
  const { inviteLink } = room;
  return useCallback(async () => {
    try {
      const url = await inviteLink(siteOrigin(config));
      try {
        await navigator.clipboard.writeText(url);
        toast.show('Invite link copied. Paste it in Discord.', 'success');
      } catch {
        window.prompt('Copy this link:', url);
      }
    } catch (err) {
      toast.error(err);
    }
  }, [inviteLink, toast, config]);
}
