# Barracks Music Web

Standalone web dashboard served from this folder. Deploy this repository as a separate Railway service with root directory `/web`.

## Railway variables
- `MUSIC_POOL_DATABASE_URL`: same Neon music_pool connection used by both bots.
- `DISCORD_OAUTH_CLIENT_ID`: Discord application client ID (may match CLIENT_ID if same app).
- `DISCORD_OAUTH_CLIENT_SECRET`: Discord application OAuth2 client secret.
- `WEB_SESSION_SECRET`: long random secret (32+ bytes).
- `WEB_BASE_URL`: public website URL, e.g. https://barracks-music-web.up.railway.app
- `NODE_ENV`: production

Register `WEB_BASE_URL/auth/discord/callback` as an OAuth2 redirect URL in the Discord Developer Portal. Request identify and guilds scopes.

The first release provides Discord sign-in, server discovery, personal playlists, and shared Neon storage. Live playback controls require the companion authenticated bot-control API to be enabled in both bot services; this is the next integration step and must not expose bot tokens to browsers.
