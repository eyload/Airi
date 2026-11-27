'use strict';
// Проверка пользовательского профиля: ник и аватар.

// Ник: 1–24 символа, без управляющих и невидимых символов, пробелы схлопываются
function cleanName(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.replace(/[\u0000-\u001F\u007F-\u009F​-‏‪-‮⁠-⁤﻿]/g, '').replace(/\s+/g, ' ').trim();
  return s.length >= 1 && [...s].length <= 24 ? s : null;
}

// Аватар принимаем только как JPEG (клиент сам сжимает и обрезает до квадрата)
const MAX_AVATAR = 300 * 1024;
function isJpeg(buf) {
  return Buffer.isBuffer(buf) && buf.length > 200 && buf.length <= MAX_AVATAR && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

module.exports = { cleanName, isJpeg, MAX_AVATAR };
