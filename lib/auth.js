'use strict';
const crypto = require('crypto');

const eq = (a, b) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// Проверка Telegram WebApp initData: https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
function verifyInitData(initData, botToken, maxAgeSec = 86400) {
  if (!botToken || !initData) return null;
  const p = new URLSearchParams(initData);
  const hash = p.get('hash');
  if (!hash) return null;
  p.delete('hash');
  const check = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join('\n');
  const key = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const calc = crypto.createHmac('sha256', key).update(check).digest('hex');
  if (!eq(calc, hash)) return null;
  if (Date.now() / 1000 - Number(p.get('auth_date')) > maxAgeSec) return null;
  try { const u = JSON.parse(p.get('user')); return u && u.id ? u : null; } catch { return null; }
}

// Telegram Login Widget (вход на сайте вне Telegram): https://core.telegram.org/widgets/login#checking-authorization
function verifyLoginWidget(data, botToken, maxAgeSec = 86400) {
  if (!botToken || !data || typeof data !== 'object' || !data.hash) return null;
  const check = Object.keys(data).filter((k) => k !== 'hash').sort().map((k) => `${k}=${data[k]}`).join('\n');
  const key = crypto.createHash('sha256').update(botToken).digest();
  if (!eq(crypto.createHmac('sha256', key).update(check).digest('hex'), String(data.hash))) return null;
  if (Date.now() / 1000 - Number(data.auth_date) > maxAgeSec) return null;
  return data.id ? { id: data.id, first_name: data.first_name, last_name: data.last_name, username: data.username, photo_url: data.photo_url } : null;
}

// Сессионный токен: base64url(payload).hmac
const b64 = (s) => Buffer.from(s).toString('base64url');
function signToken(uid, secret, ttlSec = 30 * 86400) {
  const body = b64(JSON.stringify({ uid, exp: Math.floor(Date.now() / 1000) + ttlSec }));
  return body + '.' + crypto.createHmac('sha256', secret).update(body).digest('base64url');
}
function readToken(token, secret) {
  const [body, sig] = String(token || '').split('.');
  if (!body || !sig) return null;
  if (!eq(crypto.createHmac('sha256', secret).update(body).digest('base64url'), sig)) return null;
  try {
    const { uid, exp } = JSON.parse(Buffer.from(body, 'base64url').toString());
    return exp > Date.now() / 1000 ? uid : null;
  } catch { return null; }
}

module.exports = { verifyInitData, verifyLoginWidget, signToken, readToken };
