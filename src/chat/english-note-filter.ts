/**
 * Английская рабочая заметка между шагами работы в русском ходе.
 *
 * Opus изредка пишет между вызовами инструментов короткую реплику для себя
 * по-английски — «Files are present. Let me look at the scratch working
 * dirs…», «Now leaving comments on the uploaded files.», — хотя и правило 6
 * релея, и служебное напоминание каждого хода требуют, чтобы промежуточные
 * реплики тоже были по-русски. Пишет её сразу после английского вывода
 * инструмента (ls, ошибки). Человек минуту видит только эту строку и решает,
 * что ассистент «переключился на английский» (жалоба 17.12.2026, Алексей).
 * По транскриптам релея за 30 дней — 47 таких реплик из 2323 промежуточных в
 * русских сессиях: ровный фон, не регрессия, промптом не лечится. Поэтому
 * отсекаем в потоке.
 *
 * Отсекается только то, что точно заметка: русский ход (язык профиля ru и
 * реплика человека не латиницей), кусок текста, за которым сразу идёт шаг
 * работы, одна строка не длиннее MAX_NOTE_CHARS, по-английски. Итоговый ответ
 * (после него шага нет) не трогается никогда, даже английский: человек мог сам
 * попросить текст на английском.
 *
 * Русский текст идёт без задержки. Придерживается только кусок, начавшийся
 * латиницей, — до первой кириллицы, переноса строки или шага работы.
 */

const MAX_NOTE_CHARS = 300;

/** Буквы, по которым судим о языке: без адресов, путей, имён файлов и кода. */
function scriptLetters(text: string): { cyr: number; lat: number; latWords: number } {
  const rest = text
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\]\([^)]*\)/g, ']')
    .replace(/`[^`]*`/g, ' ')
    .split(/\s+/)
    .filter((w) => !/[/\\_@\d]|\.[a-z]{2,4}\b/i.test(w))
    .join(' ');
  const latWords = rest.match(/[a-z]{2,}/gi) || [];
  return {
    cyr: (rest.match(/[а-яё]/gi) || []).length,
    lat: latWords.join('').length,
    latWords: latWords.length,
  };
}

export function isEnglishNote(text: string): boolean {
  const t = (text || '').trim();
  if (!t || t.length > MAX_NOTE_CHARS || t.includes('\n')) return false;
  const { cyr, lat, latWords } = scriptLetters(t);
  return latWords >= 2 && cyr <= lat * 0.2;
}

/** Реплика человека набрана латиницей — тогда и ассистент вправе отвечать по-английски. */
export function writtenInLatin(text: string): boolean {
  const { cyr, lat } = scriptLetters(text || '');
  return lat > cyr;
}

/**
 * Стоит в потоке релея перед BlockJoiner: text() — кусок текста модели, tool()
 * — шаг работы, flush() — конец потока или служебная реплика. Каждый метод
 * возвращает текст, который пора отдать ('' — нечего).
 */
export class EnglishNoteFilter {
  private held = '';
  // Кусок между шагами уже признан не заметкой — дальше текст идёт сразу.
  private passing = false;
  /** Сколько заметок отсечено за ход — в chat_quality. */
  dropped = 0;

  constructor(private readonly active: boolean) {}

  static forTurn(userLanguage: string, userMessage: string): EnglishNoteFilter {
    return new EnglishNoteFilter(userLanguage === 'ru' && !writtenInLatin(userMessage));
  }

  text(next: string): string {
    if (!this.active || this.passing || typeof next !== 'string') return next;
    this.held += next;
    if (this.mayBeNote()) return '';
    this.passing = true;
    return this.release();
  }

  tool(): string {
    this.passing = false;
    if (isEnglishNote(this.held)) {
      this.held = '';
      this.dropped++;
      return '';
    }
    return this.release();
  }

  flush(): string {
    this.passing = false;
    return this.release();
  }

  private mayBeNote(): boolean {
    const t = this.held.trim();
    if (!t) return true;
    if (t.length > MAX_NOTE_CHARS || t.includes('\n')) return false;
    const { cyr, lat } = scriptLetters(t);
    return cyr <= lat * 0.2;
  }

  private release(): string {
    const out = this.held;
    this.held = '';
    return out;
  }
}
