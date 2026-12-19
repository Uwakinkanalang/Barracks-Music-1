import pg from 'pg';
import crypto from 'node:crypto';
import path from 'node:path';
import express from 'express';
import { fileURLToPath } from 'node:url';
import { registerMusicControlRoutes } from '../src/services/music/webControl.js';
import { fetchPublicSpotifyPlaylist } from '../src/services/music/spotifyPlaylist.js';

const { Pool } = pg;
const here = path.dirname(fileURLToPath(import.meta.url));
const pool = new Pool({ connectionString: process.env.MUSIC_POOL_DATABASE_URL || process.env.DATABASE_URL, max: 5, ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : undefined });
const clientId = process.env.DISCORD_OAUTH_CLIENT_ID || process.env.CLIENT_ID;
const clientSecret = process.env.DISCORD_OAUTH_CLIENT_SECRET;
const sessionSecret = process.env.WEB_SESSION_SECRET;
const baseUrl = process.env.WEB_BASE_URL || '';
const cookieName = 'barracks_music_session';

function sign(value) {
  return crypto.createHmac('sha256', sessionSecret).update(value).digest('hex');
}
function safeEqual(a, b) {
  const aa = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function cookie(req) {
  const raw = req.headers.cookie || '';
  const entry = raw.split(';').map(v => v.trim()).find(v => v.startsWith(cookieName + '='));
  if (!entry) return null;
  const [id, sig] = decodeURIComponent(entry.slice(cookieName.length + 1)).split('.');
  return id && safeEqual(sign(id), sig) ? id : null;
}
function setCookie(res, id) {
  const value = encodeURIComponent(id + '.' + sign(id));
  res.setHeader('Set-Cookie', cookieName + '=' + value + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000');
}
function clearCookie(res) {
  res.setHeader('Set-Cookie', cookieName + '=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0');
}
async function auth(req, res, next) {
  try {
    const id = cookie(req);
    if (!id) return res.status(401).json({ error: 'Please sign in with Discord.' });
    const result = await pool.query(`SELECT s.discord_access_token, s.discord_refresh_token, s.expires_at, u.discord_id, u.username, u.global_name, u.avatar, u.created_at
      FROM barracks_music_sessions s JOIN barracks_music_users u ON u.discord_id=s.discord_id
      WHERE s.session_id=$1 AND s.expires_at > NOW()`, [id]);
    if (!result.rowCount) return res.status(401).json({ error: 'Your session expired. Please sign in again.' });
    req.user = result.rows[0];
    req.sessionId = id;
    next();
  } catch (error) { next(error); }
}
function requireConfig(res) {
  const missing = [];
  if (!clientId) missing.push('CLIENT_ID');
  if (!clientSecret) missing.push('DISCORD_OAUTH_CLIENT_SECRET');
  if (!sessionSecret) missing.push('WEB_SESSION_SECRET');
  if (!process.env.MUSIC_POOL_DATABASE_URL && !process.env.DATABASE_URL) missing.push('MUSIC_POOL_DATABASE_URL');
  if (missing.length) { res.status(503).json({ error: 'Website setup is incomplete.', missing }); return false; }
  return true;
}

const guildCache = new Map();
async function refreshDiscordSession(req) {
  if (!req.user?.discord_refresh_token) return false;
  const response = await fetch('https://discord.com/api/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'refresh_token',
      refresh_token: req.user.discord_refresh_token,
    }),
  });
  const token = await response.json().catch(() => ({}));
  if (!response.ok || !token.access_token) return false;
  const expiresIn = Math.max(60, Number(token.expires_in || 604800));
  await pool.query(`UPDATE barracks_music_sessions
    SET discord_access_token=$2, discord_refresh_token=$3, expires_at=NOW()+($4 * INTERVAL '1 second')
    WHERE session_id=$1`, [
      req.sessionId, token.access_token, token.refresh_token || req.user.discord_refresh_token, expiresIn,
    ]);
  req.user.discord_access_token = token.access_token;
  req.user.discord_refresh_token = token.refresh_token || req.user.discord_refresh_token;
  req.user.expires_at = new Date(Date.now() + expiresIn * 1000);
  return true;
}
async function fetchUserGuilds(req) {
  const cached = guildCache.get(req.user.discord_id);
  if (cached && cached.expiresAt > Date.now()) return cached.guilds;
  const requestGuilds = () => fetch('https://discord.com/api/users/@me/guilds', {
    headers: { Authorization: 'Bearer ' + req.user.discord_access_token },
  });
  let response = await requestGuilds();
  if (response.status === 401) {
    if (!await refreshDiscordSession(req)) return null;
    response = await requestGuilds();
  }
  if (!response.ok) return null;
  const guilds = await response.json();
  guildCache.set(req.user.discord_id, { guilds, expiresAt: Date.now() + 10_000 });
  return guilds;
}
// Any member of the selected server may use the website player. Voice-channel membership
// is verified separately by the bot before it accepts a playback control.
async function canManageGuild(req, guildId) {
  const guilds = await fetchUserGuilds(req);
  return Boolean(guilds && guilds.some(item => item.id === guildId));
}
function botApiBase(bot) {
  if (bot === 'bbot') {
    const base = process.env.BOT_API_BASE_URL || 'https://barracks-bot-production-97626ceb.up.railway.app';
    return base.endsWith('/') ? base.slice(0, -1) : base;
  }
  return 'http://127.0.0.1:' + (process.env.PORT || 3000);
}
async function callBotApi(bot, endpoint, options = {}) {
  const secret = process.env.MUSIC_WEB_API_SECRET || '';
  if (!secret) throw new Error('Music control API is not configured yet.');
  const response = await fetch(botApiBase(bot) + endpoint, {
    ...options,
    headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'The selected music bot could not complete that request.');
  return data;
}

export async function registerMusicWeb(app, client) {
app.use(express.json({ limit: '256kb' }));
registerMusicControlRoutes(app, client);
app.use(express.static(path.join(here, 'public'), { etag: true, maxAge: '1h' }));
await pool.query(`
CREATE TABLE IF NOT EXISTS barracks_music_users (
  discord_id TEXT PRIMARY KEY, username TEXT NOT NULL, global_name TEXT, avatar TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS barracks_music_sessions (
  session_id TEXT PRIMARY KEY, discord_id TEXT NOT NULL REFERENCES barracks_music_users(discord_id) ON DELETE CASCADE,
  discord_access_token TEXT NOT NULL, discord_refresh_token TEXT, expires_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS barracks_music_sessions_expiry_idx ON barracks_music_sessions(expires_at);
CREATE TABLE IF NOT EXISTS barracks_music_playlists (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), owner_discord_id TEXT NOT NULL REFERENCES barracks_music_users(discord_id) ON DELETE CASCADE,
  name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private','public')),
  cover_url TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS barracks_music_playlist_tracks (
  playlist_id UUID NOT NULL REFERENCES barracks_music_playlists(id) ON DELETE CASCADE,
  position INTEGER NOT NULL, title TEXT NOT NULL, artist TEXT NOT NULL DEFAULT '', source_url TEXT, artwork_url TEXT,
  duration_ms BIGINT, added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (playlist_id, position)
);
CREATE TABLE IF NOT EXISTS barracks_music_likes (
  discord_id TEXT NOT NULL REFERENCES barracks_music_users(discord_id) ON DELETE CASCADE,
  source_url TEXT NOT NULL, title TEXT NOT NULL, artist TEXT NOT NULL DEFAULT '', artwork_url TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (discord_id, source_url)
);
CREATE TABLE IF NOT EXISTS barracks_music_history (
  id BIGSERIAL PRIMARY KEY, discord_id TEXT NOT NULL REFERENCES barracks_music_users(discord_id) ON DELETE CASCADE,
  source_url TEXT NOT NULL, title TEXT NOT NULL, artist TEXT NOT NULL DEFAULT '', artwork_url TEXT,
  played_via TEXT NOT NULL DEFAULT 'web', played_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS barracks_music_history_user_idx ON barracks_music_history(discord_id, played_at DESC);
CREATE TABLE IF NOT EXISTS barracks_music_spotify (
  discord_id TEXT PRIMARY KEY REFERENCES barracks_music_users(discord_id) ON DELETE CASCADE,
  spotify_id TEXT NOT NULL, display_name TEXT NOT NULL DEFAULT '',
  access_token TEXT NOT NULL, refresh_token TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL,
  connected_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`);

app.get('/health', async (_req, res) => {
  try { await pool.query('SELECT 1'); res.json({ status: 'healthy', database: true }); }
  catch { res.status(503).json({ status: 'unhealthy', database: false }); }
});
app.get('/api/config', (_req, res) => res.json({ brand: 'Barracks Music', loginConfigured: Boolean(clientId && clientSecret && sessionSecret) }));
app.get('/auth/discord', (req, res) => {
  if (!requireConfig(res)) return;
  const state = crypto.randomBytes(24).toString('hex');
  res.setHeader('Set-Cookie', 'barracks_music_oauth_state=' + state + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600');
  const redirectUri = baseUrl ? baseUrl.replace(/\/$/, '') + '/auth/discord/callback' : req.protocol + '://' + req.get('host') + '/auth/discord/callback';
  const url = new URL('https://discord.com/oauth2/authorize');
  url.searchParams.set('client_id', clientId); url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', redirectUri); url.searchParams.set('scope', 'identify guilds');
  url.searchParams.set('state', state);
  res.redirect(url.toString());
});
app.get('/auth/discord/callback', async (req, res, next) => {
  try {
    if (!requireConfig(res)) return;
    const stateCookie = (req.headers.cookie || '').split(';').map(v=>v.trim()).find(v=>v.startsWith('barracks_music_oauth_state='))?.split('=')[1];
    if (!req.query.code || !stateCookie || !safeEqual(stateCookie, req.query.state)) return res.status(400).send('Discord sign-in could not be verified. Please try again.');
    const redirectUri = baseUrl ? baseUrl.replace(/\/$/, '') + '/auth/discord/callback' : req.protocol + '://' + req.get('host') + '/auth/discord/callback';
    const tokenResponse = await fetch('https://discord.com/api/oauth2/token', { method:'POST', headers:{'Content-Type':'application/x-www-form-urlencoded'}, body:new URLSearchParams({client_id:clientId,client_secret:clientSecret,grant_type:'authorization_code',code:String(req.query.code),redirect_uri:redirectUri}) });
    const token = await tokenResponse.json();
    if (!tokenResponse.ok) return res.status(502).send('Discord sign-in failed. Check the OAuth redirect URL and application secret.');
    const userResponse = await fetch('https://discord.com/api/users/@me', { headers:{Authorization:'Bearer '+token.access_token} });
    const user = await userResponse.json();
    if (!userResponse.ok || !user.id) return res.status(502).send('Could not read your Discord profile.');
    await pool.query(`INSERT INTO barracks_music_users(discord_id,username,global_name,avatar) VALUES($1,$2,$3,$4)
      ON CONFLICT(discord_id) DO UPDATE SET username=EXCLUDED.username,global_name=EXCLUDED.global_name,avatar=EXCLUDED.avatar,updated_at=NOW()`,
      [user.id,user.username,user.global_name || null,user.avatar || null]);
    const sessionId = crypto.randomBytes(32).toString('hex');
    await pool.query('INSERT INTO barracks_music_sessions(session_id,discord_id,discord_access_token,discord_refresh_token,expires_at) VALUES($1,$2,$3,$4,NOW()+($5 * INTERVAL \'1 second\'))',
      [sessionId,user.id,token.access_token,token.refresh_token || null,Number(token.expires_in || 604800)]);
    setCookie(res,sessionId);
    res.redirect('/');
  } catch(error) { next(error); }
});
app.post('/auth/logout', auth, async (req,res,next) => {
  try { await pool.query('DELETE FROM barracks_music_sessions WHERE session_id=$1',[req.sessionId]); clearCookie(res); res.json({ok:true}); } catch(e){next(e);}
});
app.get('/api/music/search', async (req,res,next) => {
  try {
    const term=String(req.query.q||'').trim().slice(0,100);
    if(!term) return res.json([]);
    const url=new URL('https://itunes.apple.com/search');
    url.searchParams.set('term',term);
    url.searchParams.set('media','music');
    url.searchParams.set('entity','song');
    url.searchParams.set('limit','20');
    const response=await fetch(url,{headers:{'User-Agent':'BarracksMusic/1.0'}});
    if(!response.ok) return res.status(502).json({error:'Music search is temporarily unavailable.'});
    const data=await response.json();
    res.json((data.results||[]).filter(x=>x.previewUrl).map(x=>({
      id:String(x.trackId),title:x.trackName,artist:x.artistName,album:x.collectionName,
      artwork:x.artworkUrl100?.replace('100x100','600x600')||null,
      previewUrl:x.previewUrl,durationMs:x.trackTimeMillis||null,source:'Apple Music preview'
    })));
  } catch(error) { next(error); }
});
app.get('/api/me', auth, (req,res) => res.json({ id:req.user.discord_id, username:req.user.global_name || req.user.username, avatar:req.user.avatar ? 'https://cdn.discordapp.com/avatars/'+req.user.discord_id+'/'+req.user.avatar+'.png?size=128' : null, createdAt:req.user.created_at }));
// Which of the user's servers actually have Barracks Music and/or B-Bot installed (cached briefly).
const presenceCache = new Map();
async function botInGuild(bot, guildId) {
  const key = bot + ':' + guildId, hit = presenceCache.get(key);
  if (hit && hit.expires > Date.now()) return hit.present;
  try {
    await callBotApi(bot, '/internal/music/channels?guildId=' + encodeURIComponent(guildId), { signal: AbortSignal.timeout(8000) });
    presenceCache.set(key, { present: true, expires: Date.now() + 10 * 60 * 1000 });
    return true;
  } catch (error) {
    // A clear "not available" answer is final. A timeout or network error is only a guess, so it is not cached.
    if (/not available|invalid server/i.test(error?.message || '')) presenceCache.set(key, { present: false, expires: Date.now() + 2 * 60 * 1000 });
    return false;
  }
}
async function guildsWithBots(req) {
  const guilds = await fetchUserGuilds(req);
  if (!guilds) return null;
  const list = guilds.slice(0, 100), found = [];
  let next = 0;
  async function worker() {
    while (next < list.length) {
      const index = next++, g = list[index];
      const [music, bbot] = await Promise.all([botInGuild('music', g.id), botInGuild('bbot', g.id)]);
      const bots = [];
      if (music) bots.push('music');
      if (bbot) bots.push('bbot');
      if (bots.length) found.push({ index, id: g.id, name: g.name, icon: g.icon, bots });
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));
  return found.sort((x, y) => x.index - y.index).map(({ index, ...g }) => g);
}
app.get('/api/guilds', auth, async (req,res,next) => {
  try {
    const guilds=await guildsWithBots(req);
    if(!guilds) return res.status(502).json({error:'Could not load your Discord servers.'});
    res.json(guilds);
  } catch(e){next(e);}
});
// Finds servers where a bot is playing right now, so the website can attach to a session started in Discord.
app.get('/api/player/active', auth, async (req,res,next) => {
  try {
    const guilds=await guildsWithBots(req);
    if(!guilds) return res.status(502).json({error:'Could not load your Discord servers.'});
    const found=[];
    await Promise.all(guilds.flatMap(g=>g.bots.map(async bot=>{
      try {
        const state=await callBotApi(bot,'/internal/music/state?guildId='+encodeURIComponent(g.id));
        if(state.connected||state.current) found.push({bot,guildId:g.id,guildName:g.name,title:state.current?.title||null,paused:Boolean(state.paused)});
      } catch {}
    })));
    res.json(found);
  } catch(e){next(e);}
});
app.get('/api/player/channels', auth, async (req,res,next) => {
  try {
    const bot = req.query.bot === 'bbot' ? 'bbot' : 'music';
    const guildId = String(req.query.guildId || '');
    if (!/^\d{17,20}$/.test(guildId)) return res.status(400).json({ error: 'Choose a Discord server.' });
    if (!await canManageGuild(req, guildId)) return res.status(403).json({ error: 'You need to be a member of that server to use the website player.' });
    res.json(await callBotApi(bot, '/internal/music/channels?guildId=' + encodeURIComponent(guildId)));
  } catch(e) { next(e); }
});
app.get('/api/player/state', auth, async (req,res,next) => {
  try {
    const bot = req.query.bot === 'bbot' ? 'bbot' : 'music';
    const guildId = String(req.query.guildId || '');
    if (!/^\d{17,20}$/.test(guildId)) return res.status(400).json({ error: 'Choose a Discord server.' });
    if (!await canManageGuild(req, guildId)) return res.status(403).json({ error: 'You need to be a member of that server to use the website player.' });
    res.json(await callBotApi(bot, '/internal/music/state?guildId=' + encodeURIComponent(guildId)));
  } catch(e) { next(e); }
});
app.post('/api/player/control', auth, async (req,res,next) => {
  try {
    const bot = req.body?.bot === 'bbot' ? 'bbot' : 'music';
    const guildId = String(req.body?.guildId || '');
    if (!/^\d{17,20}$/.test(guildId)) return res.status(400).json({ error: 'Choose a Discord server.' });
    if (!await canManageGuild(req, guildId)) return res.status(403).json({ error: 'You need to be a member of that server to use the website player.' });
    const result = await callBotApi(bot, '/internal/music/control', { method: 'POST', body: JSON.stringify({ ...req.body, guildId, userId: req.user.discord_id }) });
    res.json(result);
  } catch(e) { next(e); }
});
app.get('/api/playlists', auth, async (req,res,next) => {
  try {
    const r=await pool.query(`SELECT p.id,p.name,p.description,p.visibility,p.cover_url,p.created_at,COUNT(t.position)::int AS track_count
      FROM barracks_music_playlists p LEFT JOIN barracks_music_playlist_tracks t ON t.playlist_id=p.id
      WHERE p.owner_discord_id=$1 OR p.visibility='public' GROUP BY p.id ORDER BY p.updated_at DESC`,[req.user.discord_id]);
    res.json(r.rows);
  } catch(e){next(e);}
});
app.post('/api/playlists', auth, async (req,res,next) => {
  try {
    const name=String(req.body?.name||'').trim().slice(0,80);
    if(!name) return res.status(400).json({error:'Enter a playlist name.'});
    const r=await pool.query('INSERT INTO barracks_music_playlists(owner_discord_id,name,description,visibility) VALUES($1,$2,$3,$4) RETURNING *',
      [req.user.discord_id,name,String(req.body.description||'').slice(0,500),req.body.visibility==='public'?'public':'private']);
    res.status(201).json(r.rows[0]);
  } catch(e){next(e);}
});
app.get('/api/playlists/:id', auth, async (req,res,next) => {
  try {
    const r=await pool.query(`SELECT p.*,COALESCE(json_agg(json_build_object('position',t.position,'title',t.title,'artist',t.artist,'source_url',t.source_url,'artwork_url',t.artwork_url,'duration_ms',t.duration_ms) ORDER BY t.position) FILTER (WHERE t.position IS NOT NULL),'[]') AS tracks
      FROM barracks_music_playlists p LEFT JOIN barracks_music_playlist_tracks t ON t.playlist_id=p.id
      WHERE p.id=$1 AND (p.owner_discord_id=$2 OR p.visibility='public') GROUP BY p.id`,[req.params.id,req.user.discord_id]);
    if(!r.rowCount) return res.status(404).json({error:'Playlist not found.'});
    res.json(r.rows[0]);
  } catch(e){next(e);}
});
app.post('/api/playlists/:id/tracks', auth, async (req,res,next) => {
  try {
    const playlist=await pool.query('SELECT id FROM barracks_music_playlists WHERE id=$1 AND owner_discord_id=$2',[req.params.id,req.user.discord_id]);
    if(!playlist.rowCount) return res.status(404).json({error:'Playlist not found.'});
    const title=String(req.body?.title||'').trim().slice(0,200);
    const source=String(req.body?.source_url||'').trim().slice(0,1000);
    if(!title||!source) return res.status(400).json({error:'Track title and source URL are required.'});
    const position=await pool.query('SELECT COALESCE(MAX(position),0)+1 AS next FROM barracks_music_playlist_tracks WHERE playlist_id=$1',[req.params.id]);
    const r=await pool.query('INSERT INTO barracks_music_playlist_tracks(playlist_id,position,title,artist,source_url,artwork_url,duration_ms) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *',
      [req.params.id,position.rows[0].next,title,String(req.body.artist||'').slice(0,200),source,String(req.body.artwork_url||'').slice(0,1000),Number(req.body.duration_ms)||null]);
    res.status(201).json(r.rows[0]);
  } catch(e){next(e);}
});
app.delete('/api/playlists/:id', auth, async (req,res,next) => {
  try { const r=await pool.query('DELETE FROM barracks_music_playlists WHERE id=$1 AND owner_discord_id=$2 RETURNING id',[req.params.id,req.user.discord_id]); if(!r.rowCount)return res.status(404).json({error:'Playlist not found.'}); res.json({ok:true}); } catch(e){next(e);}
});
// Liked songs (uses the existing barracks_music_likes table; source_url is the track key)
app.get('/api/likes', auth, async (req,res,next) => {
  try {
    const r=await pool.query('SELECT source_url,title,artist,artwork_url,created_at FROM barracks_music_likes WHERE discord_id=$1 ORDER BY created_at DESC LIMIT 500',[req.user.discord_id]);
    res.json(r.rows);
  } catch(e){next(e);}
});
app.post('/api/likes', auth, async (req,res,next) => {
  try {
    const key=String(req.body?.key||'').trim().slice(0,1000);
    const title=String(req.body?.title||'').trim().slice(0,200);
    if(!key||!title) return res.status(400).json({error:'Song title and key are required.'});
    await pool.query('INSERT INTO barracks_music_likes(discord_id,source_url,title,artist,artwork_url) VALUES($1,$2,$3,$4,$5) ON CONFLICT(discord_id,source_url) DO NOTHING',
      [req.user.discord_id,key,title,String(req.body.artist||'').slice(0,200),String(req.body.artwork||'').slice(0,1000)||null]);
    res.status(201).json({ok:true});
  } catch(e){next(e);}
});
app.delete('/api/likes', auth, async (req,res,next) => {
  try {
    const key=String(req.query.key||'').slice(0,1000);
    await pool.query('DELETE FROM barracks_music_likes WHERE discord_id=$1 AND source_url=$2',[req.user.discord_id,key]);
    res.json({ok:true});
  } catch(e){next(e);}
});
// Play history
app.get('/api/history', auth, async (req,res,next) => {
  try {
    const r=await pool.query('SELECT source_url,title,artist,artwork_url,played_via,played_at FROM barracks_music_history WHERE discord_id=$1 ORDER BY played_at DESC LIMIT 100',[req.user.discord_id]);
    res.json(r.rows);
  } catch(e){next(e);}
});
app.post('/api/history', auth, async (req,res,next) => {
  try {
    const key=String(req.body?.key||'').trim().slice(0,1000);
    const title=String(req.body?.title||'').trim().slice(0,200);
    if(!key||!title) return res.status(400).json({error:'Song title and key are required.'});
    const last=await pool.query('SELECT source_url,played_at FROM barracks_music_history WHERE discord_id=$1 ORDER BY played_at DESC LIMIT 1',[req.user.discord_id]);
    if(last.rowCount&&last.rows[0].source_url===key&&Date.now()-new Date(last.rows[0].played_at).getTime()<60000) return res.json({ok:true,skipped:true});
    await pool.query('INSERT INTO barracks_music_history(discord_id,source_url,title,artist,artwork_url,played_via) VALUES($1,$2,$3,$4,$5,$6)',
      [req.user.discord_id,key,title,String(req.body.artist||'').slice(0,200),String(req.body.artwork||'').slice(0,1000)||null,req.body.via==='discord'?'discord':'web']);
    res.status(201).json({ok:true});
  } catch(e){next(e);}
});
app.delete('/api/history', auth, async (req,res,next) => {
  try { await pool.query('DELETE FROM barracks_music_history WHERE discord_id=$1',[req.user.discord_id]); res.json({ok:true}); } catch(e){next(e);}
});
// Lyrics from LRCLIB (community lyrics database). Returns time-synced lyrics when available.
app.get('/api/lyrics', auth, async (req,res,next) => {
  try {
    const title=String(req.query.title||'').trim().slice(0,150);
    const artist=String(req.query.artist||'').trim().slice(0,150);
    const duration=Math.round(Number(req.query.duration)||0);
    if(!title) return res.status(400).json({error:'Song title is required.'});
    const headers={'User-Agent':'BarracksMusic/1.0 (https://barracks-music-1-production.up.railway.app)'};
    const pick=x=>x&&(x.syncedLyrics||x.plainLyrics)?{synced:x.syncedLyrics||null,plain:x.plainLyrics||null,title:x.trackName,artist:x.artistName}:null;
    let found=null;
    try {
      const u=new URL('https://lrclib.net/api/get');
      u.searchParams.set('track_name',title);u.searchParams.set('artist_name',artist);
      if(duration) u.searchParams.set('duration',String(duration));
      const r=await fetch(u,{headers,signal:AbortSignal.timeout(8000)});
      if(r.ok) found=pick(await r.json());
    } catch {}
    if(!found){
      const u=new URL('https://lrclib.net/api/search');
      u.searchParams.set('q',(title+' '+artist).trim());
      const r=await fetch(u,{headers,signal:AbortSignal.timeout(8000)});
      if(r.ok){const list=await r.json();found=pick(list.find(x=>x.syncedLyrics)||list.find(x=>x.plainLyrics));}
    }
    res.json(found||{synced:null,plain:null});
  } catch(e){ res.status(502).json({error:'Lyrics are temporarily unavailable.'}); }
});

// ---- Spotify: "Log in with Spotify" so the website can read the user's own playlists ----
const spotifyClientId = process.env.SPOTIFY_CLIENT_ID, spotifyClientSecret = process.env.SPOTIFY_CLIENT_SECRET;
const spotifyConfigured = Boolean(spotifyClientId && spotifyClientSecret);
const spotifyScopes = 'playlist-read-private playlist-read-collaborative';
const spotifyRedirect = req => process.env.SPOTIFY_REDIRECT_URI || ((baseUrl ? baseUrl.replace(/\/$/, '') : req.protocol + '://' + req.get('host')) + '/auth/spotify/callback');
async function spotifyTokenRequest(body) {
  const r = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: 'Basic ' + Buffer.from(spotifyClientId + ':' + spotifyClientSecret).toString('base64') },
    body: new URLSearchParams(body), signal: AbortSignal.timeout(10000)
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error_description || d.error || 'Spotify rejected the request.');
  return d;
}
async function userSpotifyToken(discordId) {
  const row = (await pool.query('SELECT * FROM barracks_music_spotify WHERE discord_id=$1', [discordId])).rows[0];
  if (!row) return null;
  if (new Date(row.expires_at).getTime() > Date.now() + 60000) return row.access_token;
  try {
    const d = await spotifyTokenRequest({ grant_type: 'refresh_token', refresh_token: row.refresh_token });
    await pool.query('UPDATE barracks_music_spotify SET access_token=$2, refresh_token=$3, expires_at=$4 WHERE discord_id=$1',
      [discordId, d.access_token, d.refresh_token || row.refresh_token, new Date(Date.now() + (d.expires_in || 3600) * 1000)]);
    return d.access_token;
  } catch (error) {
    // Only forget the link when Spotify says it was revoked, not on a temporary network problem.
    if (/invalid_grant|revoked/i.test(error.message || '')) await pool.query('DELETE FROM barracks_music_spotify WHERE discord_id=$1', [discordId]);
    return null;
  }
}
app.get('/auth/spotify', auth, (req, res) => {
  if (!spotifyConfigured) return res.status(503).send('Spotify is not set up on this server yet.');
  const state = crypto.randomBytes(24).toString('hex');
  res.append('Set-Cookie', 'barracks_music_spotify_state=' + state + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600');
  const url = new URL('https://accounts.spotify.com/authorize');
  url.searchParams.set('client_id', spotifyClientId); url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', spotifyRedirect(req)); url.searchParams.set('scope', spotifyScopes);
  url.searchParams.set('state', state);
  res.redirect(url.toString());
});
app.get('/auth/spotify/callback', auth, async (req, res) => {
  try {
    if (req.query.error) return res.redirect('/#spotify');
    const stateCookie = (req.headers.cookie || '').split(';').map(v => v.trim()).find(v => v.startsWith('barracks_music_spotify_state='))?.split('=')[1];
    if (!req.query.code || !stateCookie || !safeEqual(stateCookie, req.query.state)) return res.status(400).send('Spotify sign-in could not be verified. Please try again.');
    const d = await spotifyTokenRequest({ grant_type: 'authorization_code', code: String(req.query.code), redirect_uri: spotifyRedirect(req) });
    const meResponse = await fetch('https://api.spotify.com/v1/me', { headers: { Authorization: 'Bearer ' + d.access_token }, signal: AbortSignal.timeout(10000) });
    if (meResponse.status === 403) return res.status(403).send('Spotify says this account is not allowed to use this app yet. The site owner must add your Spotify email under User Management in the Spotify developer dashboard, then you can try again.');
    const me = meResponse.ok ? await meResponse.json() : {};
    await pool.query(`INSERT INTO barracks_music_spotify(discord_id, spotify_id, display_name, access_token, refresh_token, expires_at)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT (discord_id) DO UPDATE SET spotify_id=EXCLUDED.spotify_id, display_name=EXCLUDED.display_name,
      access_token=EXCLUDED.access_token, refresh_token=EXCLUDED.refresh_token, expires_at=EXCLUDED.expires_at, connected_at=NOW()`,
      [req.user.discord_id, me.id || '', me.display_name || me.id || 'Spotify', d.access_token, d.refresh_token, new Date(Date.now() + (d.expires_in || 3600) * 1000)]);
    res.append('Set-Cookie', 'barracks_music_spotify_state=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0');
    res.redirect('/#spotify');
  } catch (error) { res.status(400).send('Could not connect Spotify: ' + (error.message || 'unknown error')); }
});
app.get('/api/spotify/status', auth, async (req, res) => {
  try {
    const row = (await pool.query('SELECT spotify_id, display_name FROM barracks_music_spotify WHERE discord_id=$1', [req.user.discord_id])).rows[0];
    res.json({ configured: spotifyConfigured, connected: Boolean(row), name: row?.display_name || null, url: row ? 'https://open.spotify.com/user/' + encodeURIComponent(row.spotify_id) : null });
  } catch { res.status(500).json({ error: 'Could not check your Spotify connection right now.' }); }
});
app.post('/api/spotify/disconnect', auth, async (req, res) => {
  try { await pool.query('DELETE FROM barracks_music_spotify WHERE discord_id=$1', [req.user.discord_id]); res.json({ ok: true }); }
  catch { res.status(500).json({ error: 'Could not disconnect Spotify right now.' }); }
});
app.get('/api/spotify/playlists', auth, async (req, res) => {
  try {
    const token = await userSpotifyToken(req.user.discord_id);
    if (!token) return res.json({ playlists: [], connected: false });
    const playlists = [];
    let next = 'https://api.spotify.com/v1/me/playlists?limit=50';
    for (let page = 0; page < 4 && next; page++) {
      const r = await fetch(next, { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(10000) });
      if (!r.ok) return res.json({ playlists, error: 'Spotify did not return your playlists (HTTP ' + r.status + ').' });
      const d = await r.json();
      for (const p of (d.items || []).filter(Boolean)) {
        playlists.push({ id: p.id, name: p.name, image: p.images?.[0]?.url || null, tracks: p.tracks?.total ?? p.items?.total ?? null,
          url: p.external_urls?.spotify || 'https://open.spotify.com/playlist/' + p.id, isPublic: p.public !== false, owner: p.owner?.display_name || '' });
      }
      next = d.next;
    }
    res.json({ playlists });
  } catch { res.status(502).json({ error: 'Could not load your Spotify playlists right now.' }); }
});
app.get('/api/spotify/playlist', auth, async (req, res) => {
  const link = String(req.query.url || '');
  try {
    const data = await fetchPublicSpotifyPlaylist(link);
    if (data) return res.json({ ...data, source: 'public' });
  } catch { /* private playlist or blocked: try the user's own Spotify login below */ }
  const id = (link.match(/playlist\/([A-Za-z0-9]+)/) || [])[1];
  if (!id) return res.status(400).json({ error: 'Paste a Spotify playlist link (open.spotify.com/playlist/...).' });
  const token = await userSpotifyToken(req.user.discord_id);
  if (!token) return res.status(400).json({ error: 'That playlist is private or unavailable. Connect Spotify to open your own playlists.' });
  try {
    const headers = { Authorization: 'Bearer ' + token };
    const info = await fetch('https://api.spotify.com/v1/playlists/' + id + '?fields=name', { headers, signal: AbortSignal.timeout(10000) });
    const tracks = [];
    let next = 'https://api.spotify.com/v1/playlists/' + id + '/items?limit=100';
    for (let page = 0; page < 2 && next; page++) {
      const r = await fetch(next, { headers, signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error('blocked');
      const d = await r.json();
      for (const entry of d.items || []) {
        const item = entry?.item || entry?.track;
        if (item && item.name && item.type !== 'episode') tracks.push({ id: item.id, title: item.name, artist: (item.artists || []).map(a => a.name).join(', ') });
      }
      next = d.next;
    }
    res.json({ name: info.ok ? (await info.json()).name : 'Spotify playlist', tracks, truncated: Boolean(next), source: 'api' });
  } catch { res.status(400).json({ error: 'Spotify would not let this account read that playlist.' }); }
});
app.use((error,_req,res,_next)=>{ console.error('[Barracks Music Web]',error); res.status(500).json({error:'Something went wrong. Please try again.'}); });
}
