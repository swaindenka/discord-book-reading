import type { RoomPreview } from './rooms/manager.js';

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Fills in the page's title and the tags Discord and others use for link previews. */
export function renderPage(template: string, site: { appName: string; publicUrl: string }, room: RoomPreview | null) {
  let title = site.appName;
  let description = 'Read books together: one shared page, a reading queue, and chat.';
  if (room === 'private') {
    title = `Private reading room · ${site.appName}`;
    description = 'Sign in with Discord to join.';
  } else if (room) {
    title = room.name;
    const book = room.book && `Reading “${room.book.title}”${room.book.author ? ` by ${room.book.author}` : ''}.`;
    description = [book, room.description].filter(Boolean).join(' ') || `A reading room on ${site.appName}.`;
  }
  const meta = [
    ['property', 'og:type', 'website'],
    ['property', 'og:site_name', site.appName],
    ['property', 'og:title', title],
    ['property', 'og:description', description],
    ['property', 'og:image', `${site.publicUrl}/icons/icon-512.png`],
    ['name', 'twitter:card', 'summary'],
    ['name', 'apple-mobile-web-app-title', site.appName],
  ]
    .map(([kind, key, value]) => `<meta ${kind}="${key}" content="${escapeHtml(value)}" />`)
    .join('\n    ');
  // Functions as replacements: titles may contain "$&", which means something in replacement strings.
  return template
    .replace(/<title>.*?<\/title>/s, () => `<title>${escapeHtml(title)}</title>\n    ${meta}`)
    .replace(/<meta name="description"[^>]*>/, () => `<meta name="description" content="${escapeHtml(description)}" />`);
}

/** Lets people install the site on their phone or desktop. */
export function webManifest(appName: string) {
  return {
    name: appName,
    short_name: appName.length > 14 ? appName.split(' ')[0].slice(0, 14) : appName,
    description: 'Read books together.',
    start_url: '/',
    id: '/',
    display: 'standalone',
    background_color: '#121317',
    theme_color: '#121317',
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: '/icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
}
