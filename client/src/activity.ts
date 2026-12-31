import type { AppConfig } from '../../shared/types';
import { api } from './api';

// Support for running inside Discord as an Activity. Discord opens the site in a frame with a
// `frame_id` in the address; the SDK then talks to the Discord app around it.

const KEY = 'rr:activity';

/** True when Discord opened this page as an Activity. */
export const inDiscord = (() => {
  if (typeof window === 'undefined' || window.top === window) return false;
  try {
    if (new URLSearchParams(window.location.search).has('frame_id')) {
      sessionStorage.setItem(KEY, window.location.search);
      return true;
    }
    return sessionStorage.getItem(KEY) !== null;
  } catch {
    return false;
  }
})();

type Sdk = InstanceType<typeof import('@discord/embedded-app-sdk').DiscordSDK>;
let sdk: Promise<Sdk> | null = null;

function connect(clientId: string) {
  sdk ??= (async () => {
    const { DiscordSDK } = await import('@discord/embedded-app-sdk');
    // The SDK reads the launch parameters from the address, which changes as people move around the site.
    const launch = sessionStorage.getItem(KEY) ?? '';
    const here = window.location.pathname + window.location.search;
    if (launch && window.location.search !== launch) window.history.replaceState(null, '', window.location.pathname + launch);
    const instance = new DiscordSDK(clientId);
    window.history.replaceState(null, '', here);
    await instance.ready();
    return instance;
  })();
  sdk.catch(() => (sdk = null));
  return sdk;
}

/** Signs in with the Discord account that opened the Activity. Discord may ask for permission once. */
export async function signInThroughDiscord(config: AppConfig) {
  const clientId = config.activityClientId;
  if (!clientId) throw new Error("This site isn't set up to run inside Discord yet.");
  const discord = await connect(clientId);
  const { code } = await discord.commands.authorize({
    client_id: clientId,
    response_type: 'code',
    state: '',
    prompt: 'none',
    scope: config.guildRestricted ? ['identify', 'guilds.members.read'] : ['identify'],
  });
  await api.activityLogin(code);
}

/** Links can't open new tabs from inside the frame; Discord opens them in the person's browser. */
export function openLinksThroughDiscord(config: AppConfig) {
  document.addEventListener('click', (e) => {
    const link = (e.target as Element | null)?.closest?.<HTMLAnchorElement>('a[target="_blank"]');
    if (!link || !config.activityClientId) return;
    e.preventDefault();
    void connect(config.activityClientId)
      .then((discord) => discord.commands.openExternalLink({ url: link.href }))
      .catch(() => window.open(link.href, '_blank', 'noopener'));
  });
}
