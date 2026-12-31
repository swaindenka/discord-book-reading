# Running the site inside Discord (Activity)

People can open the reading room right inside a Discord voice channel, next to the voice chat. It is the same site, the same rooms and the same accounts: some people can read in Discord while others use their browser.

> **Status: experimental.** Sign-in, live syncing and links are covered by an automated test that plays Discord's part, but this has not been tried inside the real Discord app yet. Try it with a friend before you announce it. The normal website isn't affected either way.

## Set it up

You need a working site with Discord sign-in on an `https://` address (see [DEPLOYMENT.md](DEPLOYMENT.md)).

1. Open your application in the [Discord Developer Portal](https://discord.com/developers/applications) and turn on **Activities** in its settings.
2. Under **URL Mappings**, set the root mapping (`/`) to your site's address without `https://`, for example `reading-room.onrender.com`.
3. Under **Installation**, allow the app to be added to servers and to user accounts, then add it to your server with the install link.
4. On your server's settings page (Render: *Environment*), set `DISCORD_ACTIVITY=true` and restart.
5. In Discord, join a voice channel, open the Activities launcher and start your app.

The first time, Discord asks each person to allow the sign-in. After that it happens by itself.

Until Discord has verified the app, only its developers and testers can start it, and only on small servers. The portal shows the current rules.

## What is different inside Discord

- Links (the dictionary, links in chat) open in your normal browser.
- Invite links always use the site's own address, so they work for everyone.
- File downloads (exports, calendar, backups) and desktop notifications may be blocked by Discord. Use the website for those.
- On Render's free plan, the first start after a quiet spell takes about a minute. Open the website once before the session starts.

## If it doesn't work

| What you see | What to check |
| --- | --- |
| A blank frame | `DISCORD_ACTIVITY=true` is set and the server was restarted; the URL mapping has no `https://` and no path |
| "Discord sign-in failed" | `DISCORD_CLIENT_ID` and `DISCORD_CLIENT_SECRET` belong to the same application as the Activity |
| "You need to be a member…" | `DISCORD_GUILD_IDS` limits sign-in to members of those servers |
| Signed in, but pages don't sync | The live connection (`/socket.io`) is blocked: the root URL mapping has to cover the whole site |

## For developers

- `client/src/activity.ts` holds everything specific to Discord. It loads the Embedded App SDK only when Discord opened the page.
- `POST /auth/activity` turns the SDK's code into a session. The cookie (`rr_activity`) is partitioned, so it only exists inside Discord's frame.
- `e2e/activity.spec.ts` is the test with the stand-in for Discord.
- The SDK declares a dependency on an old `zod` with a known memory-use problem but ships its own bundled copy instead of using it. `package.json` overrides the unused one. The bundled copy only ever reads messages from Discord itself.
