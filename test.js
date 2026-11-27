'use strict';
const assert = require('assert');
const crypto = require('crypto');
const { parseVideo } = require('./lib/video');
const { verifyInitData, verifyLoginWidget, signToken, readToken } = require('./lib/auth');
const { LIST, crossed, describe } = require('./lib/achievements');
const { cleanName, isJpeg } = require('./lib/profile');

// ── YouTube
const yt = (u) => parseVideo(u)?.id;
assert.strictEqual(yt('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
assert.strictEqual(yt('https://youtu.be/dQw4w9WgXcQ?t=42'), 'dQw4w9WgXcQ');
assert.strictEqual(yt('https://m.youtube.com/shorts/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
assert.strictEqual(yt('https://youtube.com/live/dQw4w9WgXcQ?feature=share'), 'dQw4w9WgXcQ');
assert.strictEqual(yt('https://www.youtube.com/embed/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
assert.strictEqual(yt('https://www.youtube.com/watch?v=short'), undefined);

// ── VK Видео
const vk = parseVideo('https://vk.com/video-22822305_456241864');
assert.deepStrictEqual([vk.provider, vk.oid, vk.vid, vk.hash], ['vk', '-22822305', '456241864', undefined]);
assert.strictEqual(parseVideo('https://vkvideo.ru/video-22822305_456241864').id, '-22822305_456241864');
assert.strictEqual(parseVideo('https://vk.com/video?z=video-22822305_456241864%2Fclub22822305%2Fpl_-22822305_-2').id, '-22822305_456241864');
assert.strictEqual(parseVideo('https://m.vk.ru/video123_456').id, '123_456');
const ext = parseVideo('https://vk.com/video_ext.php?oid=-22822305&id=456241864&hash=abcdef123456');
assert.deepStrictEqual([ext.oid, ext.vid, ext.hash], ['-22822305', '456241864', 'abcdef123456']);

// ── мусор / чужие сайты / инъекции
for (const bad of ['', 'hello', 'javascript:alert(1)', 'https://evil.com/watch?v=dQw4w9WgXcQ', 'https://vk.com/id1', 'https://vk.com/video_ext.php?oid=1"><script>&id=2', 'https://notyoutube.com/watch?v=dQw4w9WgXcQ'])
  assert.strictEqual(parseVideo(bad), null, bad);
assert.strictEqual(parseVideo('https://vk.com/video_ext.php?oid=1&id=2&hash=%22%3E%3Cx').hash, undefined);

// ── Telegram initData
const BOT = '123456:TEST-TOKEN';
function makeInitData(user, authDate, token = BOT) {
  const p = new URLSearchParams({ auth_date: String(authDate), query_id: 'AAH', user: JSON.stringify(user) });
  const check = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
  const key = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  p.set('hash', crypto.createHmac('sha256', key).update(check).digest('hex'));
  return p.toString();
}
const now = Math.floor(Date.now() / 1000);
const u = { id: 42, first_name: 'Аня', username: 'anya' };
assert.strictEqual(verifyInitData(makeInitData(u, now), BOT).id, 42);
assert.strictEqual(verifyInitData(makeInitData(u, now), 'other:token'), null, 'чужой токен бота');
assert.strictEqual(verifyInitData(makeInitData(u, now - 90000), BOT), null, 'просрочено');
assert.strictEqual(verifyInitData(makeInitData(u, now).replace('42', '43'), BOT), null, 'подмена данных');
assert.strictEqual(verifyInitData('', BOT), null);

// ── Telegram Login Widget (вход вне Telegram)
function makeWidget(data, token = BOT) {
  const check = Object.keys(data).sort().map((k) => `${k}=${data[k]}`).join('\n');
  const key = crypto.createHash('sha256').update(token).digest();
  return { ...data, hash: crypto.createHmac('sha256', key).update(check).digest('hex') };
}
const wd = { id: 42, first_name: 'Аня', username: 'anya', auth_date: now };
assert.strictEqual(verifyLoginWidget(makeWidget(wd), BOT).id, 42);
assert.strictEqual(verifyLoginWidget(makeWidget(wd), 'other:token'), null);
assert.strictEqual(verifyLoginWidget({ ...makeWidget(wd), id: 43 }, BOT), null, 'подмена id');
assert.strictEqual(verifyLoginWidget(makeWidget({ ...wd, auth_date: now - 90000 }), BOT), null, 'просрочено');

// ── сессионный токен
const t = signToken('tg42', 'sec');
assert.strictEqual(readToken(t, 'sec'), 'tg42');
assert.strictEqual(readToken(t, 'other'), null);
assert.strictEqual(readToken(t.slice(0, -2) + 'xx', 'sec'), null);
assert.strictEqual(readToken(signToken('tg42', 'sec', -1), 'sec'), null, 'истёк');

// ── достижения
assert.deepStrictEqual(crossed(0, 599).map((a) => a.id), [], 'меньше 10 минут');
assert.deepStrictEqual(crossed(599, 600).map((a) => a.id), ['w10'], 'ровно 10 минут');
assert.deepStrictEqual(crossed(600, 700), [], 'уже получено — повторно не выдаём');
assert.deepStrictEqual(crossed(0, 3600).map((a) => a.id), ['w10', 'w60'], 'перескок через несколько порогов');
assert.ok(LIST.every((a, i) => !i || a.min > LIST[i - 1].min), 'пороги растут');
const d0 = describe(0), d1 = describe(30 * 60, { w10: 123 });
assert.strictEqual(d0.done, 0); assert.strictEqual(d0.next.id, 'w10'); assert.strictEqual(d0.next.pct, 0);
assert.strictEqual(d1.done, 1); assert.strictEqual(d1.items[0].at, 123); assert.strictEqual(d1.next.id, 'w60');
assert.strictEqual(d1.next.leftSec, 30 * 60); assert.ok(Math.abs(d1.next.pct - (1800 - 600) / (3600 - 600)) < 1e-9);
assert.strictEqual(describe(1e9).next, null, 'всё получено');

// ── ник и аватар
assert.strictEqual(cleanName('  Аня   Смирнова '), 'Аня Смирнова');
assert.strictEqual(cleanName(''), null);
assert.strictEqual(cleanName('   '), null);
assert.strictEqual(cleanName('x'.repeat(25)), null, 'длиннее 24');
assert.strictEqual(cleanName('я'.repeat(24)), 'я'.repeat(24));
assert.strictEqual(cleanName('a\u202Eb\u200Bc'), 'abc', 'невидимые и управляющие символы убираются');
assert.strictEqual(cleanName(123), null);
const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(500)]);
assert.ok(isJpeg(jpg));
assert.ok(!isJpeg(Buffer.concat([Buffer.from('<svg'), Buffer.alloc(500)])), 'не JPEG');
assert.ok(!isJpeg(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(400 * 1024)])), 'слишком большой');
assert.ok(!isJpeg('text'));

console.log('OK: все проверки прошли');
