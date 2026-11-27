'use strict';
const express = require('express');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const { parseVideo } = require('./lib/video');
const { verifyInitData, verifyLoginWidget, signToken, readToken } = require('./lib/auth');

const PORT = +process.env.PORT || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const BOT_USERNAME = process.env.BOT_USERNAME || '';
const APP_SHORT = process.env.MINIAPP_SHORT_NAME || '';
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'data.json');
const DEV = !BOT_TOKEN;
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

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

app.get('/api/config', (req, res) => res.json({ dev: DEV, botUsername: BOT_USERNAME }));

app.post('/api/auth', (req, res) => {
  const { initData, dev, widget } = req.body || {};
  let tg = initData ? verifyInitData(initData, BOT_TOKEN) : widget ? verifyLoginWidget(widget, BOT_TOKEN) : null;
  if (!tg && DEV && dev && dev.id) tg = { id: String(dev.id).replace(/\W/g, '').slice(0, 20), first_name: String(dev.first_name || 'Гость').slice(0, 40) };
  if (!tg) return res.status(401).json({ error: 'Не удалось проверить вход через Telegram' });

  const id = 'tg' + tg.id;
  const u = (db.users[id] ||= { id, settings: { invites: true, showName: true }, createdAt: Date.now() });
  u.name = tg.first_name || tg.username || 'Гость';
  u.username = tg.username || null;
  u.photo = tg.photo_url || null;
  save();
  res.json({ token: signToken(id, SECRET), user: { ...pub(u), settings: u.settings } });
});

app.get('/api/me', auth, (req, res) => res.json({ ...pub(req.user), settings: req.user.settings }));

app.patch('/api/me/settings', auth, (req, res) => {
  for (const k of ['invites', 'showName']) if (typeof req.body[k] === 'boolean') req.user.settings[k] = req.body[k];
  save();
  res.json(req.user.settings);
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
    id, title: title || 'Киновечер', video, ownerId: req.user.id, members: [req.user.id], chat: [],
    state: { playing: false, time: 0, at: now }, createdAt: now, updatedAt: now,
  };
  save();
  res.json(roomBrief(db.rooms[id]));
}));

// войти в комнату (по ссылке-приглашению) — добавляет в участников
app.get('/api/rooms/:id', auth, (req, res) => {
  const r = getRoom(req, res); if (!r) return;
  if (!r.members.includes(req.user.id)) {
    r.members.push(req.user.id); save();
    broadcast(r.id, { t: 'members', members: membersOf(r), online: online(r.id) });
  }
  res.json({ id: r.id, title: r.title, video: r.video, state: nowState(r), members: membersOf(r), chat: r.chat.slice(-50) });
});

// сменить видео в комнате (управление общее — может любой участник)
app.post('/api/rooms/:id/video', auth, (req, res) => {
  const r = getRoom(req, res); if (!r) return;
  if (!r.members.includes(req.user.id)) return res.status(403).json({ error: 'Вы не в этой комнате' });
  const video = parseVideo(req.body.url);
  if (!video) return res.status(400).json({ error: 'Нужна ссылка на видео с YouTube или VK Видео' });
  r.video = video; r.state = { playing: false, time: 0, at: Date.now() }; r.updatedAt = Date.now(); save();
  broadcast(r.id, { t: 'video', video, state: nowState(r) });
  res.json({ video });
});

app.get('/api/rooms/:id/invite', auth, (req, res) => {
  const r = getRoom(req, res); if (!r) return;
  const link = BOT_USERNAME
    ? `https://t.me/${BOT_USERNAME}${APP_SHORT ? '/' + APP_SHORT : ''}?startapp=r_${r.id}`
    : `${req.protocol}://${req.get('host')}/#/room/${r.id}`;
  res.json({ link });
});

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
  });
});

// ───────── WebSocket: синхронизация плеера и чат ─────────
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });
const live = new Map(); // roomId -> Set<ws>

const send = (ws, o) => ws.readyState === 1 && ws.send(JSON.stringify(o));
function broadcast(rid, o, except) { live.get(rid)?.forEach((ws) => ws !== except && send(ws, o)); }
const online = (rid) => [...new Set([...(live.get(rid) || [])].map((w) => w.uid))];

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
  ws.alive = true; ws.hits = [];
  ws.on('pong', () => { ws.alive = true; });

  send(ws, { t: 'hello', state: nowState(r), members: membersOf(r), online: online(r.id) });
  broadcast(r.id, { t: 'members', members: membersOf(r), online: online(r.id) }, ws);

  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    const room = db.rooms[ws.rid]; if (!room || !m || typeof m.t !== 'string') return;
    const now = Date.now();
    ws.hits = ws.hits.filter((x) => now - x < 10000);
    if (ws.hits.push(now) > 40) return; // простой лимит: 40 сообщений / 10 с

    switch (m.t) {
      case 'play': case 'pause': case 'seek': {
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
    }
  });

  ws.on('close', () => {
    const set = live.get(ws.rid);
    set?.delete(ws);
    if (set && !set.size) live.delete(ws.rid);
    else broadcast(ws.rid, { t: 'members', members: membersOf(db.rooms[ws.rid]), online: online(ws.rid) });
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
      const s = statsOf(db.users[id]);
      s.sec += dt; s.byProvider[r.video.provider] = (s.byProvider[r.video.provider] || 0) + dt; s.days[today] = (s.days[today] || 0) + dt;
      const v = (s.videos[vk] ||= { p: r.video.provider, id: r.video.id, title: r.title, sec: 0, last: 0 });
      v.sec += dt; v.last = now; v.title = r.title;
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
