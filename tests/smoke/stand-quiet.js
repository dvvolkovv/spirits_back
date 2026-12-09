/**
 * Остывание стенда между слоями смоука.
 *
 * ЗАЧЕМ. Слой API прямо перед браузерным пингует ВСЕ 18 ассистентов, а каждый
 * ход в setImmediate тянет за собой консолидацию в Neo4j и извлечение задач.
 * Браузерный слой стартовал по занятому стенду, и первый же запрос страницы
 * после входа — `GET /webhook/profile`, он читает Neo4j, — не укладывался в
 * свои 20 секунд. Разом краснели семь тестов: админка, онбординг, чат,
 * переключатель приватности. Выкат 08.12.2026: 53 минуты и 7 красных против
 * 21 passed за 15 минут на том же коде, когда стенд успел остыть.
 *
 * Ретрай `SMOKE_ATTEMPTS=2` от этого не спасает: порядок слоёв одинаков на
 * каждой попытке, красно на обеих — и флейк выглядит настоящей регрессией,
 * то есть откатывает хороший выкат.
 *
 * КАК. Не фиксированная пауза (её пришлось бы взять с потолка и она всё равно
 * была бы то мала, то велика), а условие: несколько замеров ПОДРЯД той самой
 * ручки быстрее порога. Меряем ровно то, обо что спотыкался браузер.
 *
 * ЧЕГО НЕ ДЕЛАЕТ. Не валит выкат: это остывание, а не проверка. Если стенд
 * так и не успокоился за MAX_WAIT_MS — говорим об этом вслух и идём дальше,
 * пусть судят сами тесты, у них сообщение понятнее. По той же причине выход
 * всегда нулевой.
 */

const axios = require('axios');
const { debugHeaders } = require('../debug-secret');

/** Замер быстрее этого — спокойный. Профиль на свободном стенде ходит за 0,4–1,0 с. */
const QUIET_MS = 3000;
/** Столько спокойных замеров подряд. Один ничего не доказывает: фон идёт волнами. */
const QUIET_STREAK = 3;
/** Дольше не ждём: дальше это не «занят», а «болен», и пусть скажут тесты. */
const MAX_WAIT_MS = 180_000;
/** Пауза между замерами. */
const STEP_MS = 5000;
/** Замер, который не удался. Спокойным не считается никогда. */
const SLOW = Infinity;

/**
 * Остыл ли стенд по уже снятым замерам (мс, от старых к новым).
 * Порог строгий: ровно QUIET_MS — ещё не спокойно.
 */
function isQuiet(samples, { quietMs = QUIET_MS, streak = QUIET_STREAK } = {}) {
  if (!Array.isArray(samples) || samples.length < streak) return false;
  return samples.slice(-streak).every((ms) => ms < quietMs);
}

const BASE_URL = process.env.BASE_URL || 'https://my.linkeon.io';
const TEST_PHONE = process.env.TEST_PHONE || '70000000000';

/** Вход тестовым номером через debug-ручку — тот же путь, что у смоука и Playwright. */
async function login() {
  await axios.get(
    `${BASE_URL}/webhook/898c938d-f094-455c-86af-969617e62f7a/sms/${TEST_PHONE}`,
    { timeout: 10_000 },
  );
  const codeRes = await axios.get(
    `${BASE_URL}/webhook/debug/sms-code/${TEST_PHONE}`,
    { headers: debugHeaders(), timeout: 10_000 },
  );
  const loginRes = await axios.get(
    `${BASE_URL}/webhook/a376a8ed-3bf7-4f23-aaa5-236eea72871b/check-code/${TEST_PHONE}/${codeRes.data.code}`,
    { timeout: 10_000 },
  );
  return loginRes.data['access-token'];
}

/** Один замер профиля. Неудача — SLOW: отказ стенда спокойствием не считается. */
async function probe(token) {
  const started = Date.now();
  try {
    await axios.get(`${BASE_URL}/webhook/profile`, {
      headers: { Authorization: `Bearer ${token}` },
      timeout: QUIET_MS * 4,
    });
    return Date.now() - started;
  } catch {
    return SLOW;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  let token;
  try {
    token = await login();
  } catch (e) {
    // Войти не вышло — мерить нечем. Короткая пауза лучше, чем никакой:
    // браузерный слой всё равно пойдёт следом, а причину назовёт понятнее.
    console.log(`  ⚠ остывание: войти не удалось (${e.message}) — просто пережду 30 с`);
    await sleep(30_000);
    return;
  }

  const samples = [];
  const deadline = Date.now() + MAX_WAIT_MS;
  while (Date.now() < deadline) {
    samples.push(await probe(token));
    if (isQuiet(samples)) {
      const tail = samples.slice(-QUIET_STREAK).map((ms) => `${ms} мс`).join(', ');
      console.log(`  ✓ стенд остыл: ${QUIET_STREAK} замера профиля подряд быстрее ${QUIET_MS} мс (${tail})`);
      return;
    }
    await sleep(STEP_MS);
  }
  const last = samples[samples.length - 1];
  console.log(
    `  ⚠ стенд не успокоился за ${Math.round(MAX_WAIT_MS / 1000)} с `
    + `(последний замер профиля: ${last === SLOW ? 'запрос не прошёл' : last + ' мс'}) — иду дальше`,
  );
}

if (require.main === module) {
  // Выход всегда нулевой: это остывание, а не проверка.
  main().catch((e) => console.log(`  ⚠ остывание прервалось: ${e.message} — иду дальше`));
}

module.exports = { isQuiet, probe, QUIET_MS, QUIET_STREAK, MAX_WAIT_MS, STEP_MS, SLOW };
