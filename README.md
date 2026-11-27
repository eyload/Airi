# Airi — совместный просмотр (Telegram Mini App)

Сервер: Node.js + Express + WebSocket. Видео: YouTube и VK Видео.

## Запуск
    npm install
    cp .env.example .env   # заполни BOT_TOKEN, BOT_USERNAME, SESSION_SECRET
    node --env-file=.env server.js
Без BOT_TOKEN сервер стартует в dev-режиме: вход без Telegram (для проверки в браузере).

## Подключение к Telegram
1. @BotFather → /newapp (или Menu Button) → URL твоего HTTPS-домена.
2. BOT_USERNAME / MINIAPP_SHORT_NAME → ссылки-приглашения вида t.me/bot/app?startapp=ID.

## Вход через Telegram
- Внутри Telegram: проверка подписи initData (HMAC по токену бота).
- В обычном браузере: кнопка Telegram Login Widget. Нужно один раз выполнить у @BotFather /setdomain и указать свой домен.
- Сессия — подписанный токен на 30 дней.

## Друзья и статистика
- Друзья: заявка → принятие (взаимно), поиск по точному @username, ссылка-приглашение `startapp=f_<id>`.
- Статистика: время копится на сервере, пока в комнате идёт воспроизведение (раз в 10 с каждому, кто онлайн в комнате).
  У каждого: всего времени, видео, комнаты, серия дней, график за 7 дней, топ видео.
  У пар: время вместе, общие комнаты, последний раз. Общее время друга видно только его друзьям.
- Ссылки: `startapp=r_<комната>` — в комнату, `f_<пользователь>` — профиль для добавления в друзья.

## Как работает синхронизация
Состояние комнаты (играет/пауза/время) хранит сервер. Play/пауза/перемотка любого участника
рассылаются всем по WebSocket; клиенты применяют их к плееру (YouTube IFrame API / VK.VideoPlayer).

## Поддерживаемые ссылки
YouTube: watch?v=, youtu.be/, /shorts/, /live/, /embed/
VK Видео: vk.com | vk.ru | vkvideo.ru — video-OID_ID, ?z=video..., video_ext.php?oid=&id=&hash=
(закрытые VK-видео работают только со ссылкой video_ext.php с параметром hash)

    npm test   # парсер ссылок, проверка подписи Telegram, токены
