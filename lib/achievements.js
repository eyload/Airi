'use strict';
// Достижения за просмотренные минуты. Порог — в минутах совместного просмотра (время в комнате, пока идёт воспроизведение).
const LIST = [
  { id: 'w10',   min: 10,    icon: 'play',   title: 'Первые кадры',     desc: 'Посмотреть 10 минут' },
  { id: 'w60',   min: 60,    icon: 'clock',  title: 'Целый сеанс',      desc: 'Посмотреть 1 час' },
  { id: 'w180',  min: 180,   icon: 'ticket', title: 'Киновечер',        desc: 'Посмотреть 3 часа' },
  { id: 'w600',  min: 600,   icon: 'film',   title: 'Заядлый зритель',  desc: 'Посмотреть 10 часов' },
  { id: 'w1500', min: 1500,  icon: 'star',   title: 'Киноман',          desc: 'Посмотреть 25 часов' },
  { id: 'w3000', min: 3000,  icon: 'flame',  title: 'Марафонец',        desc: 'Посмотреть 50 часов' },
  { id: 'w6000', min: 6000,  icon: 'trophy', title: 'Хранитель экрана', desc: 'Посмотреть 100 часов' },
  { id: 'w15000', min: 15000, icon: 'crown', title: 'Легенда зала',     desc: 'Посмотреть 250 часов' },
  { id: 'w30000', min: 30000, icon: 'whale', title: 'Кит Airi',         desc: 'Посмотреть 500 часов' },
];

// Достижения, порог которых лежит в (beforeSec, afterSec] — то есть получены именно сейчас
const crossed = (beforeSec, afterSec) => LIST.filter((a) => beforeSec < a.min * 60 && afterSec >= a.min * 60);

// Полный список для профиля: получено ли, когда, и прогресс до следующего
function describe(totalSec, got = {}) {
  const items = LIST.map((a) => ({ ...a, done: totalSec >= a.min * 60, at: got[a.id] || 0 }));
  const nextItem = items.find((a) => !a.done) || null;
  const prev = [...items].reverse().find((a) => a.done);
  const from = prev ? prev.min * 60 : 0;
  const next = nextItem && { id: nextItem.id, title: nextItem.title, min: nextItem.min, leftSec: Math.ceil(nextItem.min * 60 - totalSec), pct: Math.max(0, Math.min(1, (totalSec - from) / (nextItem.min * 60 - from))) };
  return { items, next, done: items.filter((a) => a.done).length, total: items.length };
}

module.exports = { LIST, crossed, describe };
