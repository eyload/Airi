'use strict';
// Разбор ссылок на видео. Возвращает { provider, id, url, ... } или null.
//   YouTube: watch?v=, youtu.be/, /shorts/, /live/, /embed/
//   VK Видео: vk.com / vk.ru / vkvideo.ru — video-OID_ID, ?z=video..., video_ext.php?oid=&id=&hash=

const YT_HOSTS = new Set(['youtube.com', 'youtube-nocookie.com', 'music.youtube.com']);
const VK_HOSTS = new Set(['vk.com', 'vk.ru', 'vkvideo.ru']);
const YT_ID = /^[\w-]{11}$/;

function parseVideo(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  const host = u.hostname.toLowerCase().replace(/^(www|m)\./, '');

  if (host === 'youtu.be' || YT_HOSTS.has(host)) {
    let id = null;
    if (host === 'youtu.be') id = u.pathname.split('/')[1];
    else {
      id = u.searchParams.get('v');
      const m = u.pathname.match(/^\/(?:embed|shorts|live|v)\/([\w-]{11})/);
      if (!id && m) id = m[1];
    }
    if (id && YT_ID.test(id)) return { provider: 'youtube', id, url: `https://www.youtube.com/watch?v=${id}` };
    return null;
  }

  if (VK_HOSTS.has(host)) {
    let oid = u.searchParams.get('oid');
    let vid = u.searchParams.get('id');
    const hash = u.searchParams.get('hash');
    if (!oid || !vid) {
      let s = u.pathname + '?' + u.search;
      try { s = decodeURIComponent(s); } catch { /* оставляем как есть */ }
      const m = s.match(/video(-?\d+)_(\d+)/);
      if (m) { oid = m[1]; vid = m[2]; }
    }
    if (/^-?\d+$/.test(oid || '') && /^\d+$/.test(vid || '')) {
      return {
        provider: 'vk', id: `${oid}_${vid}`, oid, vid,
        hash: hash && /^[\w]{4,40}$/.test(hash) ? hash : undefined,
        url: `https://vkvideo.ru/video${oid}_${vid}`,
      };
    }
  }
  return null;
}

module.exports = { parseVideo };
