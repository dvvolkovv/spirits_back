// Стоимость ОДНОГО запуска claude (хода) по счёту самого CLI.
//
// С Claude CLI 2.1.280 total_cost_usd в result-событии у сессии, поднятой через
// --resume, — стоимость ВСЕЙ сессии, а не хода: CLI пишет в транскрипт записи
// {"type":"cost-state","totalCostUSD":…} и при resume продолжает счёт с
// последней. Бэкенд принимал эту сумму за стоимость хода, и каждый следующий
// ответ длинной сессии стоил дороже предыдущего: жалоба 14.10.2026 — ход за
// $0.16 списан как $6.21.
//
// Стоимость хода = total_cost_usd − база, где база — totalCostUSD последней
// записи cost-state ДО запуска. В неё входит всё, чего не видно в usage:
// субагенты, Haiku внутри WebSearch/WebFetch, плата за поиск. Ход 13.10.2026 с
// четырьмя субагентами и 192 поисками: usage основной модели — $1.57, ход — $10.57.

import fs from "fs";

// Запись cost-state CLI пишет в конце каждого запуска, то есть у самого хвоста
// файла. Мегабайта хватает с запасом; не нашлась в хвосте — читаем файл целиком.
const TAIL_BYTES = 1024 * 1024;

/** totalCostUSD последней записи cost-state в тексте транскрипта; null — записей нет. */
export function lastCostRecord(text) {
  let end = text.length;
  while (end > 0) {
    const start = text.lastIndexOf("\n", end - 1) + 1;
    const line = text.slice(start, end);
    if (line.includes('"cost-state"')) {
      try {
        const e = JSON.parse(line);
        if (e && e.type === "cost-state" && Number.isFinite(e.totalCostUSD) && e.totalCostUSD >= 0) return e;
      } catch { /* оборванная строка на границе хвоста или мусор */ }
    }
    end = start - 1;
  }
  return null;
}

export function lastCostState(text) {
  return lastCostRecord(text)?.totalCostUSD ?? null;
}

// Служебные записи CLI: обращения к модели за ними нет, тариф им не нужен.
const SERVICE_MODELS = new Set(["<synthetic>"]);

/** Любое число внутри записи расхода — чтобы заметить рост, не перечисляя поля. */
function usageWeight(usage) {
  if (!usage || typeof usage !== "object") return 0;
  let w = 0;
  for (const v of Object.values(usage)) if (typeof v === "number" && Number.isFinite(v)) w += v;
  return w;
}

/**
 * Модели, которых коснулся ИМЕННО этот запуск: ключи modelUsage, чей расход
 * вырос между записью до и записью после. Новый ключ — тоже рост.
 */
export function runModels(before, after) {
  const was = (before && before.modelUsage) || {};
  const now = (after && after.modelUsage) || {};
  const touched = [];
  for (const [model, usage] of Object.entries(now)) {
    if (SERVICE_MODELS.has(model)) continue;
    if (usageWeight(usage) > usageWeight(was[model])) touched.push(model);
  }
  return touched;
}

/**
 * Знает ли CLI настоящую цену ИМЕННО этого запуска.
 *
 * ⚠️ `hasUnknownModelCost` — флаг НА СЕССИЮ, а не на ход: зажёгшись однажды, он
 * горит до её конца. 14.12.2026 на релее умерла авторизация Claude, сутки все
 * ходы сползали на k3.1-pro, и после починки задетые разговоры продолжали
 * считаться по запасной формуле — 19 280 токенов там, где чистая сессия брала
 * 2 352. Поэтому флаг сам по себе больше не приговор: смотрим, какие модели
 * выросли в этом запуске.
 *
 * Не цена, если: провайдер не claude; записи после запуска нет; запуск трогал
 * модель мимо claude-*; флаг зажёгся именно на этом запуске (до него не горел)
 * — тогда CLI не знает тариф чего-то, что мы приняли за свою модель; флаг
 * горит, а в modelUsage ничего не выросло — приписать расход нечему.
 */
export function hasKnownRunCost(provider, before, after) {
  if (provider !== "claude" || after === null || after === undefined) return false;
  const touched = runModels(before, after);
  if (touched.some((model) => !/^claude-/.test(model))) return false;
  if (after.hasUnknownModelCost !== true) return true;
  return Boolean(before) && before.hasUnknownModelCost === true && touched.length > 0;
}

/** Last valid cost record, including tariff quality; null when absent or unreadable. */
export function readCostRecord(file) {
  try {
    const size = fs.statSync(file).size;
    if (size > TAIL_BYTES) {
      const fd = fs.openSync(file, "r");
      try {
        const buf = Buffer.alloc(TAIL_BYTES);
        const n = fs.readSync(fd, buf, 0, TAIL_BYTES, size - TAIL_BYTES);
        const found = lastCostRecord(buf.subarray(0, n).toString("utf8"));
        if (found !== null) return found;
      } finally {
        fs.closeSync(fd);
      }
    }
    const found = lastCostRecord(fs.readFileSync(file, "utf8"));
    return found;
  } catch {
    return null;
  }
}

/**
 * Стоимость запуска: итог CLI минус база. Отрицательной не бывает. Если CLI
 * когда-нибудь перестанет продолжать счёт с cost-state, разница уйдёт в минус —
 * тогда это ноль, и бэкенд посчитает ход по одному usage.
 */
export function runCost(total, base) {
  return Math.max(0, total - base);
}

/**
 * База хода И запись, из которой она взята, за один проход по транскрипту:
 * запись нужна целиком, чтобы потом сравнить modelUsage до и после запуска.
 */
export function costBaselineWithRecord(file) {
  const record = readCostRecord(file);
  if (record) return { base: record.totalCostUSD, record };
  try { fs.accessSync(file, fs.constants.R_OK); return { base: 0, record: null }; }
  catch { return { base: null, record: null }; }
}

/** Cost before this run: zero for a readable legacy transcript, null when unreadable. */
export function costBaseline(file) {
  return costBaselineWithRecord(file).base;
}
