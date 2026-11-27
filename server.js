'use strict';
const express = require('express');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const { parseVideo } = require('./lib/video');
const { verifyInitData, verifyLoginWidget, signToken, readToken } = require('./lib/auth');
const { crossed, describe: describeAch } = require('./lib/achievements');
const { cleanName, isJpeg, MAX_AVATAR } = require('./lib/profile');

const PORT = +process.env.PORT || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const BOT_USERNAME = process.env.BOT_USERNAME || '';
const APP_SHORT = process.env.MINIAPP_SHORT_NAME || '';
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'data.json');
const DEV = !BOT_TOKEN;
let ICE = [{ urls: 'stun:stun.l.google.com:19302' }]; // для голосового чата; TURN задаётся через ICE_SERVERS (JSON)
try { if (process.env.ICE_SERVERS) ICE = JSON.parse(process.env.ICE_SERVERS); } catch { console.warn('[airi] ICE_SERVERS: неверный JSON'); }
const YT_KEY = process.env.YOUTUBE_API_KEY || '';          // поиск и «популярное» YouTube (YouTube Data API v3)
const YT_REGION = process.env.YOUTUBE_REGION || 'RU';
const VK_TOKEN = process.env.VK_TOKEN || '';                // пользовательский токен VK с правом video (выдаётся поддержкой VK)
const VK_HOST = process.env.VK_API_HOST || 'api.vk.com';
const VK_VER = process.env.VK_API_VERSION || '5.199';
const VIS = ['private', 'friends', 'public'];
const REACTIONS = ['❤️', '😂', '😮', '😢', '🔥', '👏'];
const AVATAR_DIR = process.env.AVATAR_DIR || path.join(path.dirname(DB_FILE), 'avatars');
// Секрет подписи сессий. Если не задан в .env — генерируем один раз и храним рядом с базой,
// чтобы после рестарта сервера никого не выкидывало из аккаунта.
const SECRET = process.env.SESSION_SECRET || (() => {
  const f = path.join(path.dirname(DB_FILE), 'session.secret');
  try { const s = fs.readFileSync(f, 'utf8').trim(); if (s.length >= 32) return s; } catch { /* первый запуск */ }
  const s = crypto.randomBytes(32).toString('hex');
  try { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s, { mode: 0o600 }); } catch { console.warn('[airi] не удалось сохранить session.secret — задайте SESSION_SECRET'); }
  return s;
})();
try { fs.mkdirSync(AVATAR_DIR, { recursive: true }); } catch { console.warn('[airi] не удалось создать папку аватаров'); }

if (DEV && process.env.NODE_ENV === 'production') { console.error('[airi] В production нужен BOT_TOKEN'); process.exit(1); }
if (DEV) console.warn('[airi] BOT_TOKEN не задан → dev-режим: вход без проверки Telegram');

// ───────── хранилище (JSON-файл; для прода можно заменить на PostgreSQL) ─────────
let db = { users: {}, rooms: {} };
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch { /* первый запуск */ }
db.pairs ||= {}; // статистика пар пользователей: 'a|b' -> { sec, last, rooms }
let saveTimer;
const save = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => fs.writeFile(DB_FILE, JSON.stringify(db), () => {}), 400); };
process.on('SIGTERM', () => { try { fs.writeFileSync(DB_FILE, JSON.stringify(db)); } catch {} process.exit(0); });

const pub = (u) => ({ id: u.id, name: u.name, username: u.settings.showName ? u.username || null : null, photo: u.photo || null });
const roomBrief = (r) => ({ id: r.id, title: r.title, video: { provider: r.video.provider, id: r.video.id }, members: r.members.length, updatedAt: r.updatedAt });
const nowState = (r) => ({ playing: r.state.playing, time: r.state.playing ? r.state.time + (Date.now() - r.state.at) / 1000 : r.state.time });
const membersOf = (r) => r.members.map((id) => db.users[id]).filter(Boolean).map(pub);
const canControl = (r, uid) => r.control !== 'host' || uid === r.ownerId; // «управление общее» или только хост
const roomInfo = (r) => ({ ownerId: r.ownerId, control: r.control || 'all', visibility: r.visibility || 'private', queue: r.queue || [] });

// Сообщение от бота (работает, если человек запускал бота и не отключил «Приглашения от бота»)
async function notify(u, text, param) {
  if (!BOT_TOKEN || !u?.tgId || u.settings.invites === false) return false;
  const url = BOT_USERNAME ? `https://t.me/${BOT_USERNAME}${APP_SHORT ? '/' + APP_SHORT : ''}?startapp=${param}` : null;
  try {
    const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(5000),
      body: JSON.stringify({ chat_id: u.tgId, text, ...(url ? { reply_markup: { inline_keyboard: [[{ text: 'Открыть Airi', url }]] } } : {}) }),
    });
    return r.ok;
  } catch { return false; }
}

async function youtubeTitle(id) {
  try {
    const r = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent('https://www.youtube.com/watch?v=' + id)}&format=json`, { signal: AbortSignal.timeout(3000) });
    return r.ok ? (await r.json()).title : null;
  } catch { return null; }
}

// ───────── HTTP ─────────
const app = express();
app.use(express.json({ limit: '10kb' }));
app.use(express.static(path.join(__dirname, 'public')));
// Загруженные аватары: имя файла содержит случайный суффикс, поэтому кэшируем надолго
app.use('/avatars', express.static(AVATAR_DIR, { maxAge: '30d', immutable: true, index: false, setHeaders: (res) => res.setHeader('X-Content-Type-Options', 'nosniff') }));

const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => { console.error(e); res.status(500).json({ error: 'Ошибка сервера' }); });
const auth = (req, res, next) => {
  const m = /^Bearer (.+)$/.exec(req.get('authorization') || '');
  const uid = m && readToken(m[1], SECRET);
  const u = uid && db.users[uid];
  if (!u) return res.status(401).json({ error: 'Нужно войти' });
  req.user = u; next();
};
const getRoom = (req, res) => {
  const r = db.rooms[req.params.id];
  if (!r) { res.status(404).json({ error: 'Комната не найдена' }); return null; }
  return r;
};

app.get('/api/config', (req, res) => res.json({ dev: DEV, botUsername: BOT_USERNAME, ice: ICE, sources: { youtube: !!YT_KEY, vk: !!VK_TOKEN } }));

app.post('/api/auth', (req, res) => {
  const { initData, dev, widget } = req.body || {};
  let tg = initData ? verifyInitData(initData, BOT_TOKEN) : widget ? verifyLoginWidget(widget, BOT_TOKEN) : null;
  if (!tg && DEV && dev && dev.id) tg = { id: String(dev.id).replace(/\W/g, '').slice(0, 20), first_name: String(dev.first_name || 'Гость').slice(0, 40) };
  if (!tg) return res.status(401).json({ error: 'Не удалось проверить вход через Telegram' });

  const id = 'tg' + tg.id;
  const u = (db.users[id] ||= { id, settings: { invites: true, showName: true }, createdAt: Date.now() });
  // данные из Telegram храним отдельно: свой ник и фото, выбранные в Airi, при входе не перезаписываются
  u.tgName = tg.first_name || tg.username || 'Гость';
  u.tgPhoto = tg.photo_url || null;
  if (!u.nameCustom) u.name = u.tgName;
  if (!u.photoCustom) u.photo = u.tgPhoto;
  u.username = tg.username || null;
  u.tgId = /^\d+$/.test(String(tg.id)) ? Number(tg.id) : null; // для сообщений от бота
  save();
  res.json({ token: signToken(id, SECRET), user: meOut(u) });
});

app.get('/api/me', auth, (req, res) => res.json(meOut(req.user)));

app.patch('/api/me/settings', auth, (req, res) => {
  for (const k of ['invites', 'showName']) if (typeof req.body[k] === 'boolean') req.user.settings[k] = req.body[k];
  save();
  res.json(req.user.settings);
});

// ───────── свой ник и аватар ─────────
const rate = new Map(); // простой лимитер: ключ -> метки времени
const tooOften = (key, n, ms) => {
  const now = Date.now(), hits = (rate.get(key) || []).filter((t) => now - t < ms);
  if (hits.length >= n) { rate.set(key, hits); return true; }
  hits.push(now); rate.set(key, hits); return false;
};
const avatarFile = (u) => (typeof u.photo === 'string' && u.photo.startsWith('/avatars/') ? path.join(AVATAR_DIR, path.basename(u.photo)) : null);
const dropAvatarFile = (u) => { const f = avatarFile(u); if (f) fs.unlink(f, () => {}); };
// после смены профиля участники открытых комнат сразу видят новое имя и фото
function refreshPresence(uid) {
  for (const [rid, set] of live) if (db.rooms[rid] && [...set].some((w) => w.uid === uid)) broadcast(rid, presence(db.rooms[rid]));
}
const meOut = (u) => ({ ...pub(u), settings: u.settings, custom: { name: !!u.nameCustom, photo: !!u.photoCustom } });

// имя: { name: 'Новый ник' } или { name: null } — вернуть имя из Telegram
app.patch('/api/me/profile', auth, (req, res) => {
  const u = req.user;
  if (tooOften('prof' + u.id, 20, 60e3)) return res.status(429).json({ error: 'Слишком часто — подождите минуту' });
  if (!('name' in (req.body || {}))) return res.status(400).json({ error: 'Нечего менять' });
  if (req.body.name === null || req.body.name === '') { u.nameCustom = false; u.name = u.tgName || 'Гость'; }
  else {
    const name = cleanName(req.body.name);
    if (!name) return res.status(400).json({ error: 'Ник — от 1 до 24 символов' });
    u.name = name; u.nameCustom = true;
  }
  save(); refreshPresence(u.id);
  res.json(meOut(u));
});

// аватар: тело запроса — JPEG (клиент обрезает до квадрата и сжимает)
app.put('/api/me/avatar', auth, express.raw({ type: 'image/jpeg', limit: MAX_AVATAR }), wrap(async (req, res) => {
  const u = req.user;
  if (tooOften('ava' + u.id, 8, 60e3)) return res.status(429).json({ error: 'Слишком часто — подождите минуту' });
  if (!isJpeg(req.body)) return res.status(400).json({ error: 'Нужна фотография JPEG до 300 КБ' });
  const name = `${u.id.replace(/[^\w-]/g, '')}-${crypto.randomBytes(5).toString('hex')}.jpg`;
  await fs.promises.writeFile(path.join(AVATAR_DIR, name), req.body);
  dropAvatarFile(u);
  u.photo = '/avatars/' + name; u.photoCustom = true;
  save(); refreshPresence(u.id);
  res.json(meOut(u));
}));

// вернуть фото из Telegram
app.delete('/api/me/avatar', auth, (req, res) => {
  const u = req.user;
  dropAvatarFile(u);
  u.photoCustom = false; u.photo = u.tgPhoto || null;
  save(); refreshPresence(u.id);
  res.json(meOut(u));
});

// список моих комнат
app.get('/api/rooms', auth, (req, res) => {
  const list = Object.values(db.rooms).filter((r) => r.members.includes(req.user.id)).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 20);
  res.json(list.map(roomBrief));
});

// создать комнату по ссылке (YouTube / VK Видео)
app.post('/api/rooms', auth, wrap(async (req, res) => {
  const video = parseVideo(req.body.url);
  if (!video) return res.status(400).json({ error: 'Нужна ссылка на видео с YouTube или VK Видео' });
  let title = String(req.body.title || '').trim().slice(0, 60);
  if (!title && video.provider === 'youtube') title = (await youtubeTitle(video.id)) || '';
  const id = crypto.randomBytes(6).toString('base64url');
  const now = Date.now();
  db.rooms[id] = {
    id, title: title || 'Киновечер', video, ownerId: req.user.id, members: [req.user.id], chat: [], queue: [], banned: [],
    control: 'all', visibility: VIS.includes(req.body.visibility) ? req.body.visibility : 'private',
    state: { playing: false, time: 0, at: now }, createdAt: now, updatedAt: now,
  };
  save();
  res.json(roomBrief(db.rooms[id]));
}));

// лента: открытые комнаты и комнаты друзей, где сейчас кто-то смотрит
app.get('/api/rooms/discover', auth, (req, res) => {
  const fr = new Set(list(req.user, 'friends'));
  const card = (r) => ({ ...roomBrief(r), visibility: r.visibility, online: online(r.id).length, host: db.users[r.ownerId] ? pub(db.users[r.ownerId]) : null });
  const open = [], friends = [];
  for (const r of Object.values(db.rooms)) {
    const vis = r.visibility || 'private', on = online(r.id);
    if (!on.length || vis === 'private') continue;
    if (vis === 'public') open.push(r);
    if (vis === 'friends' ? fr.has(r.ownerId) : fr.has(r.ownerId) || on.some((id) => fr.has(id))) friends.push(r);
  }
  const byOnline = (x, y) => online(y.id).length - online(x.id).length;
  res.json({ open: open.sort(byOnline).slice(0, 30).map(card), friends: friends.sort(byOnline).slice(0, 30).map(card) });
});

// войти в комнату (по ссылке-приглашению) — добавляет в участников
app.get('/api/rooms/:id', auth, (req, res) => {
  const r = getRoom(req, res); if (!r) return;
  if ((r.banned || []).includes(req.user.id)) return res.status(403).json({ error: 'Хост убрал вас из этой комнаты' });
  if (!r.members.includes(req.user.id)) { r.members.push(req.user.id); save(); broadcast(r.id, presence(r)); }
  res.json({ id: r.id, title: r.title, video: r.video, state: nowState(r), ...roomInfo(r), members: membersOf(r), voice: voiceOf(r.id), chat: (r.chat || []).slice(-50) });
});

// сменить видео в комнате (управление общее — может любой участник)
app.post('/api/rooms/:id/video', auth, (req, res) => {
  const r = getRoom(req, res); if (!r) return;
  if (!r.members.includes(req.user.id)) return res.status(403).json({ error: 'Вы не в этой комнате' });
  if (!canControl(r, req.user.id)) return res.status(403).json({ error: 'Видео меняет только хост' });
  const video = parseVideo(req.body.url);
  if (!video) return res.status(400).json({ error: 'Нужна ссылка на видео с YouTube или VK Видео' });
  startVideo(r, video, false);
  res.json({ video });
});

app.get('/api/rooms/:id/invite', auth, (req, res) => {
  const r = getRoom(req, res); if (!r) return;
  const link = BOT_USERNAME
    ? `https://t.me/${BOT_USERNAME}${APP_SHORT ? '/' + APP_SHORT : ''}?startapp=r_${r.id}`
    : `${req.protocol}://${req.get('host')}/#/room/${r.id}`;
  res.json({ link });
});

// позвать друга в комнату: сообщение от бота с кнопкой
const lastInvite = new Map();
app.post('/api/rooms/:id/invite-friend', auth, wrap(async (req, res) => {
  const r = getRoom(req, res); if (!r) return;
  const me = req.user, target = db.users[req.body.uid];
  if (!r.members.includes(me.id)) return res.status(403).json({ error: 'Вы не в этой комнате' });
  if (!target || !list(me, 'friends').includes(target.id)) return res.status(400).json({ error: 'Приглашать можно только друзей' });
  const key = r.id + target.id, now = Date.now();
  if (now - (lastInvite.get(key) || 0) < 30000) return res.json({ sent: true });
  lastInvite.set(key, now);
  res.json({ sent: await notify(target, `${me.name} зовёт смотреть «${r.title}»`, 'r_' + r.id) });
}));

// ───────── поиск видео внутри YouTube и VK Видео ─────────
const sCache = new Map();
async function cached(key, ttl, fn) {
  const h = sCache.get(key);
  if (h && h.exp > Date.now()) return h.v;
  const v = await fn();
  sCache.set(key, { v, exp: Date.now() + ttl });
  if (sCache.size > 300) sCache.delete(sCache.keys().next().value);
  return v;
}
const isoSec = (iso) => { const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso || ''); return m ? (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0) : 0; };

async function ytSearch(q, page = '') {
  const get = async (path, params) => {
    const u = new URL('https://www.googleapis.com/youtube/v3/' + path);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    const r = await fetch(u, { headers: { 'X-Goog-Api-Key': YT_KEY }, signal: AbortSignal.timeout(6000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const reason = j.error?.errors?.[0]?.reason || '';
      throw new Error(reason === 'quotaExceeded' || reason === 'rateLimitExceeded' ? 'Лимит запросов к YouTube на сегодня исчерпан — вставьте ссылку' : 'YouTube сейчас недоступен');
    }
    return j;
  };
  let params, next = null;
  if (q) {
    const found = await get('search', { part: 'snippet', type: 'video', videoEmbeddable: 'true', safeSearch: 'moderate', maxResults: '20', q, regionCode: YT_REGION, ...(page ? { pageToken: page } : {}) });
    next = found.nextPageToken || null;
    const ids = (found.items || []).map((i) => i.id?.videoId).filter(Boolean);
    if (!ids.length) return { items: [], next };
    params = { part: 'snippet,contentDetails,status', id: ids.join(',') };
  } else {
    params = { part: 'snippet,contentDetails,status', chart: 'mostPopular', regionCode: YT_REGION, maxResults: '20', ...(page ? { pageToken: page } : {}) };
  }
  const j = await get('videos', params);
  if (!q) next = j.nextPageToken || null;
  const items = (j.items || []).filter((v) => v.status?.embeddable !== false).map((v) => ({
    provider: 'youtube', id: v.id, title: v.snippet.title, channel: v.snippet.channelTitle,
    thumb: (v.snippet.thumbnails.medium || v.snippet.thumbnails.default)?.url || null,
    duration: v.snippet.liveBroadcastContent === 'live' ? 0 : isoSec(v.contentDetails?.duration),
    url: `https://www.youtube.com/watch?v=${v.id}`,
  }));
  return { items, next };
}

async function vkSearch(q) {
  if (!q) return { items: [], next: null };
  const r = await fetch(`https://${VK_HOST}/method/video.search`, {
    method: 'POST', signal: AbortSignal.timeout(6000),
    body: new URLSearchParams({ q, count: '20', adult: '0', sort: '0', v: VK_VER, access_token: VK_TOKEN }), // токен в теле, а не в URL
  });
  const j = await r.json().catch(() => ({}));
  if (j.error) throw new Error([5, 15, 27, 204].includes(j.error.error_code) ? 'У токена VK нет доступа к поиску видео' : 'VK Видео сейчас недоступен');
  const hashOf = (pl) => { try { return new URL(pl).searchParams.get('hash'); } catch { return null; } };
  const items = (j.response?.items || []).filter((v) => v.owner_id != null && v.id != null).map((v) => {
    const hash = hashOf(v.player), img = (v.image || []).slice().sort((a, b) => Math.abs(a.width - 320) - Math.abs(b.width - 320))[0];
    return {
      provider: 'vk', id: `${v.owner_id}_${v.id}`, title: String(v.title || 'Видео'), channel: '', thumb: img?.url || null, duration: v.duration || 0,
      url: hash && /^\w{4,40}$/.test(hash) ? `https://vk.com/video_ext.php?oid=${v.owner_id}&id=${v.id}&hash=${hash}` : `https://vkvideo.ru/video${v.owner_id}_${v.id}`,
    };
  });
  return { items, next: null };
}

const searchHits = new Map();
app.get('/api/search', auth, wrap(async (req, res) => {
  const src = req.query.src, q = String(req.query.q || '').trim().slice(0, 100), page = /^[\w-]{1,100}$/.test(String(req.query.page || '')) ? String(req.query.page) : '';
  if (!['youtube', 'vk'].includes(src)) return res.status(400).json({ error: 'Неизвестный источник' });
  if (!(src === 'youtube' ? YT_KEY : VK_TOKEN)) return res.json({ items: [], configured: false });
  const now = Date.now(), hits = (searchHits.get(req.user.id) || []).filter((t) => now - t < 60000);
  if (hits.length >= 20) return res.status(429).json({ error: 'Слишком часто — подождите минуту' });
  hits.push(now); searchHits.set(req.user.id, hits);
  try {
    const r = await cached(`${src}|${q.toLowerCase()}|${page}`, q ? 10 * 60e3 : 30 * 60e3, () => (src === 'youtube' ? ytSearch(q, page) : vkSearch(q)));
    res.json({ items: r.items, next: r.next, configured: true });
  } catch (e) { res.status(502).json({ error: e.message || 'Поиск недоступен' }); }
}));

// ───────── друзья ─────────
const list = (u, k) => (u[k] ||= []);
const drop = (u, k, id) => { u[k] = list(u, k).filter((x) => x !== id); };
const rel = (me, id) => (list(me, 'friends').includes(id) ? 'friend' : list(me, 'inc').includes(id) ? 'incoming' : list(me, 'out').includes(id) ? 'outgoing' : 'none');
const pairKey = (a, b) => (a < b ? a + '|' + b : b + '|' + a);
const pairOf = (a, b) => db.pairs[pairKey(a, b)];
const statsOf = (u) => (u.stats ||= { sec: 0, byProvider: {}, days: {}, videos: {} });
const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);
const sharedRooms = (a, b) => Object.values(db.rooms).filter((r) => r.members.includes(a) && r.members.includes(b)).sort((x, y) => y.updatedAt - x.updatedAt);

// друзья, заявки и «вместе смотрели» (люди из общих комнат, которые ещё не в друзьях)
app.get('/api/friends', auth, (req, res) => {
  const me = req.user, ok = (id) => db.users[id];
  const friends = list(me, 'friends').filter(ok).map((id) => ({ ...pub(db.users[id]), sec: Math.round(pairOf(me.id, id)?.sec || 0) })).sort((a, b) => b.sec - a.sec);
  const seen = new Map();
  for (const r of Object.values(db.rooms)) {
    if (!r.members.includes(me.id)) continue;
    for (const id of r.members) if (id !== me.id && ok(id) && rel(me, id) === 'none') seen.set(id, (seen.get(id) || 0) + 1);
  }
  res.json({
    friends,
    incoming: list(me, 'inc').filter(ok).map((id) => pub(db.users[id])),
    outgoing: list(me, 'out').filter(ok).map((id) => pub(db.users[id])),
    recent: [...seen].sort((a, b) => b[1] - a[1]).map(([id, n]) => ({ ...pub(db.users[id]), rooms: n })),
  });
});

// добавить в друзья / принять входящую заявку (взаимно → дружба)
app.post('/api/friends/:id', auth, (req, res) => {
  const me = req.user, o = db.users[req.params.id];
  if (!o || o.id === me.id) return res.status(400).json({ error: 'Нельзя добавить этого пользователя' });
  const st = rel(me, o.id);
  if (st === 'incoming') { drop(me, 'inc', o.id); drop(o, 'out', me.id); list(me, 'friends').push(o.id); list(o, 'friends').push(me.id); }
  else if (st === 'none') {
    if (list(me, 'out').length >= 50) return res.status(429).json({ error: 'Слишком много неподтверждённых заявок' });
    list(me, 'out').push(o.id); list(o, 'inc').push(me.id);
  }
  save();
  if (st === 'none') notify(o, `${me.name} хочет добавить вас в друзья в Airi`, 'f_' + me.id);
  else if (st === 'incoming') notify(o, `${me.name} принял(а) вашу заявку в друзья`, 'f_' + me.id);
  res.json({ status: rel(me, o.id) });
});

// удалить из друзей / отклонить входящую / отменить исходящую
app.delete('/api/friends/:id', auth, (req, res) => {
  const me = req.user, o = db.users[req.params.id];
  if (!o) return res.status(404).json({ error: 'Пользователь не найден' });
  for (const k of ['friends', 'inc', 'out']) { drop(me, k, o.id); drop(o, k, me.id); }
  save();
  res.json({ status: 'none' });
});

// поиск по точному @username (только тех, кто разрешил показывать username)
app.get('/api/users', auth, (req, res) => {
  const q = String(req.query.q || '').replace(/^@/, '').trim().toLowerCase();
  if (!/^\w{3,32}$/.test(q)) return res.json([]);
  const u = Object.values(db.users).find((x) => x.id !== req.user.id && x.settings.showName && x.username && x.username.toLowerCase() === q);
  res.json(u ? [{ ...pub(u), status: rel(req.user, u.id) }] : []);
});

app.get('/api/users/:id', auth, (req, res) => {
  const u = db.users[req.params.id], me = req.user;
  if (!u) return res.status(404).json({ error: 'Пользователь не найден' });
  const status = u.id === me.id ? 'self' : rel(me, u.id);
  const rooms = sharedRooms(me.id, u.id);
  const p = pairOf(me.id, u.id);
  res.json({
    user: pub(u), status, rooms: rooms.map(roomBrief),
    together: { sec: Math.round(p?.sec || 0), rooms: rooms.length, last: p?.last || 0 },
    theirSec: status === 'friend' ? Math.round(statsOf(u).sec) : null, // общее время друга видно только друзьям
  });
});

// ссылка-приглашение в друзья
app.get('/api/me/invite', auth, (req, res) => {
  const link = BOT_USERNAME
    ? `https://t.me/${BOT_USERNAME}${APP_SHORT ? '/' + APP_SHORT : ''}?startapp=f_${req.user.id}`
    : `${req.protocol}://${req.get('host')}/#/user/${req.user.id}`;
  res.json({ link });
});

// ───────── статистика просмотра ─────────
app.get('/api/stats', auth, (req, res) => {
  const me = req.user, s = statsOf(me), now = Date.now();
  const days = [];
  for (let i = 6; i >= 0; i--) { const d = dayKey(now - i * 864e5); days.push({ d, sec: Math.round(s.days[d] || 0) }); }
  let streak = 0;
  for (let i = (s.days[dayKey(now)] || 0) >= 60 ? 0 : 1; i < 400; i++) { if ((s.days[dayKey(now - i * 864e5)] || 0) >= 60) streak++; else break; }
  const top = Object.values(s.videos).sort((a, b) => b.sec - a.sec).slice(0, 5).map((v) => ({ provider: v.p, id: v.id, title: v.title, sec: Math.round(v.sec) }));
  const withFriends = list(me, 'friends').filter((id) => db.users[id])
    .map((id) => ({ user: pub(db.users[id]), sec: Math.round(pairOf(me.id, id)?.sec || 0) }))
    .filter((x) => x.sec > 0).sort((a, b) => b.sec - a.sec).slice(0, 5);
  res.json({
    totalSec: Math.round(s.sec), videos: Object.keys(s.videos).length, byProvider: s.byProvider, days, streak, top, withFriends,
    rooms: Object.values(db.rooms).filter((r) => r.members.includes(me.id)).length, friends: list(me, 'friends').length,
    ach: describeAch(s.sec, me.ach),
  });
});

// ───────── WebSocket: синхронизация плеера и чат ─────────
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });
const live = new Map(); // roomId -> Set<ws>

const send = (ws, o) => ws.readyState === 1 && ws.send(JSON.stringify(o));
function broadcast(rid, o, except) { live.get(rid)?.forEach((ws) => ws !== except && send(ws, o)); }
const online = (rid) => [...new Set([...(live.get(rid) || [])].map((w) => w.uid))];
const voiceOf = (rid) => {
  const m = new Map();
  live.get(rid)?.forEach((w) => { if (w.voice) m.set(w.uid, { id: w.uid, muted: w.voice.muted }); });
  return [...m.values()];
};
const presence = (r) => ({ t: 'members', members: membersOf(r), online: online(r.id), voice: voiceOf(r.id) });
function startVideo(r, video, playing) {
  const now = Date.now();
  r.video = video; r.state = { playing, time: 0, at: now }; r.updatedAt = now; save();
  broadcast(r.id, { t: 'video', video, state: nowState(r), queue: r.queue || [] });
}

server.on('upgrade', (req, socket, head) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname !== '/ws') return socket.destroy();
  const uid = readToken(u.searchParams.get('token'), SECRET);
  const room = db.rooms[u.searchParams.get('room')];
  if (!uid || !db.users[uid] || !room || !room.members.includes(uid)) return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => { ws.uid = uid; ws.rid = room.id; wss.emit('connection', ws); });
});

wss.on('connection', (ws) => {
  const r = db.rooms[ws.rid];
  if (!live.has(r.id)) live.set(r.id, new Set());
  live.get(r.id).add(ws);
  ws.alive = true; ws.hits = []; ws.rtcHits = []; ws.voice = null;
  ws.on('pong', () => { ws.alive = true; });

  send(ws, { t: 'hello', state: nowState(r), ...roomInfo(r), members: membersOf(r), online: online(r.id), voice: voiceOf(r.id) });
  broadcast(r.id, presence(r), ws);

  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    const room = db.rooms[ws.rid]; if (!room || !m || typeof m.t !== 'string') return;
    const now = Date.now();
    const bucket = m.t === 'rtc' ? ws.rtcHits : ws.hits; // сигналинг голоса считаем отдельно: ICE-кандидатов много
    while (bucket.length && now - bucket[0] >= 10000) bucket.shift();
    if (bucket.push(now) > (m.t === 'rtc' ? 300 : 40)) return;
    const host = ws.uid === room.ownerId;
    room.queue ||= [];
    const qIndex = () => room.queue.findIndex((q) => q.id === m.id);
    const sendQueue = () => { save(); broadcast(room.id, { t: 'queue', queue: room.queue }); };

    switch (m.t) {
      case 'play': case 'pause': case 'seek': {
        if (!canControl(room, ws.uid)) return send(ws, { t: 'state', state: nowState(room) }); // режим «только хост» → откатываем
        const time = Number(m.time);
        if (!Number.isFinite(time) || time < 0 || time > 86400) return;
        const playing = m.t === 'seek' ? room.state.playing : m.t === 'play';
        room.state = { playing, time, at: now }; room.updatedAt = now; save();
        broadcast(room.id, { t: 'state', state: nowState(room), by: ws.uid }, ws);
        break;
      }
      case 'sync': send(ws, { t: 'state', state: nowState(room) }); break;
      case 'chat': {
        const text = String(m.text || '').trim().slice(0, 500);
        if (!text) return;
        const msg = { id: crypto.randomBytes(4).toString('hex'), uid: ws.uid, name: db.users[ws.uid].name, text, ts: now };
        room.chat.push(msg); if (room.chat.length > 100) room.chat.splice(0, room.chat.length - 100);
        room.updatedAt = now; save();
        broadcast(room.id, { t: 'chat', msg });
        break;
      }
      case 'react':
        if (REACTIONS.includes(m.e)) broadcast(room.id, { t: 'react', e: m.e, uid: ws.uid });
        break;
      case 'ended': { // видео доиграло: следующее из очереди или остановка (первый из клиентов выигрывает)
        if (m.key !== room.video.provider + ':' + room.video.id) return;
        if (room.queue.length) startVideo(room, room.queue.shift().video, true);
        else if (room.state.playing) { room.state = { playing: false, time: nowState(room).time, at: now }; save(); broadcast(room.id, { t: 'state', state: nowState(room) }); }
        break;
      }
      case 'qadd': {
        const v = parseVideo(m.url);
        if (!v || room.queue.length >= 30) return;
        (async () => {
          const given = String(m.title || '').trim().slice(0, 100);
          const title = given || (v.provider === 'youtube' ? await youtubeTitle(v.id) : null);
          room.queue.push({ id: crypto.randomBytes(4).toString('hex'), video: v, title: title || (v.provider === 'vk' ? 'VK Видео' : 'YouTube'), by: ws.uid });
          sendQueue();
        })();
        break;
      }
      case 'qrm': {
        const i = qIndex();
        if (i < 0 || (!canControl(room, ws.uid) && room.queue[i].by !== ws.uid)) return;
        room.queue.splice(i, 1); sendQueue();
        break;
      }
      case 'qplay': {
        const i = qIndex();
        if (i < 0 || !canControl(room, ws.uid)) return;
        startVideo(room, room.queue.splice(i, 1)[0].video, true);
        break;
      }
      case 'qnext':
        if (canControl(room, ws.uid) && room.queue.length) startVideo(room, room.queue.shift().video, true);
        break;
      case 'cfg': { // настройки комнаты — только хост
        if (!host) return;
        if (['all', 'host'].includes(m.control)) room.control = m.control;
        if (VIS.includes(m.visibility)) room.visibility = m.visibility;
        save(); broadcast(room.id, { t: 'room', ...roomInfo(room) });
        break;
      }
      case 'kick': {
        if (!host || m.id === room.ownerId || !room.members.includes(m.id)) return;
        room.members = room.members.filter((x) => x !== m.id);
        (room.banned ||= []).push(m.id); save();
        live.get(room.id)?.forEach((w) => { if (w.uid === m.id) { send(w, { t: 'kicked' }); w.close(); } });
        broadcast(room.id, presence(room));
        break;
      }
      case 'voice': { // вход/выход из голосового чата и mute (аудио идёт напрямую между участниками, WebRTC)
        if (m.on) {
          if (!ws.voice && voiceOf(room.id).filter((v) => v.id !== ws.uid).length >= 8) return send(ws, { t: 'voicefull' });
          ws.voice = { muted: !!m.muted };
        } else ws.voice = null;
        broadcast(room.id, presence(room));
        break;
      }
      case 'rtc': { // пересылка WebRTC-сигналов между участниками голосового чата
        if (!ws.voice || typeof m.to !== 'string' || !m.data || JSON.stringify(m.data).length > 20000) return;
        live.get(room.id)?.forEach((w) => { if (w.uid === m.to && w.voice) send(w, { t: 'rtc', from: ws.uid, data: m.data }); });
        break;
      }
    }
  });

  ws.on('close', () => {
    const set = live.get(ws.rid);
    set?.delete(ws);
    if (set && !set.size) live.delete(ws.rid);
    else broadcast(ws.rid, presence(db.rooms[ws.rid]));
  });
});

setInterval(() => wss.clients.forEach((ws) => { if (!ws.alive) return ws.terminate(); ws.alive = false; ws.ping(); }), 30000);

const TICK = 10000;
setInterval(() => {
  const now = Date.now(), dt = TICK / 1000, today = dayKey(now);
  for (const [rid] of live) {
    const r = db.rooms[rid];
    if (!r || !r.state.playing || now - r.state.at > 6 * 3600e3) continue; // забытое «играет» (видео кончилось) не считаем
    const ids = online(rid).filter((id) => db.users[id]);
    const vk = r.video.provider + ':' + r.video.id;
    for (const id of ids) {
      const s = statsOf(db.users[id]), before = s.sec;
      s.sec += dt; s.byProvider[r.video.provider] = (s.byProvider[r.video.provider] || 0) + dt; s.days[today] = (s.days[today] || 0) + dt;
      const v = (s.videos[vk] ||= { p: r.video.provider, id: r.video.id, title: r.title, sec: 0, last: 0 });
      v.sec += dt; v.last = now; v.title = r.title;
      for (const a of crossed(before, s.sec)) { // новое достижение: запоминаем и сообщаем в комнате
        (db.users[id].ach ||= {})[a.id] = now;
        live.get(rid)?.forEach((w) => { if (w.uid === id) send(w, { t: 'ach', ach: { id: a.id, icon: a.icon, title: a.title, desc: a.desc } }); });
      }
      const dk = Object.keys(s.days);
      if (dk.length > 60) dk.sort().slice(0, dk.length - 60).forEach((k) => delete s.days[k]);
      const vkeys = Object.keys(s.videos);
      if (vkeys.length > 60) vkeys.sort((a, b) => s.videos[a].last - s.videos[b].last).slice(0, vkeys.length - 60).forEach((k) => delete s.videos[k]);
    }
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
      const p = (db.pairs[pairKey(ids[i], ids[j])] ||= { sec: 0, last: 0, rooms: {} });
      p.sec += dt; p.last = now; p.rooms[rid] = 1;
    }
    save();
  }
}, TICK);

server.listen(PORT, () => console.log(`[airi] http://localhost:${PORT}`));
