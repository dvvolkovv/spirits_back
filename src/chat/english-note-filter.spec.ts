import { EnglishNoteFilter, isEnglishNote, writtenInLatin } from './english-note-filter';

/**
 * Реплики — настоящие, из транскриптов релея (русские сессии, 30 дней до
 * 17.12.2026). Классификатор на том корпусе отсекал ровно 47 таких заметок из
 * 2323 промежуточных реплик и ни одной русской.
 */
const NOTES = [
  'Files are present. Let me look at the scratch working dirs and the text of v7.',
  'Now leaving comments on the uploaded files.',
  'Quick visual check via HTML→PDF render.',
  'TMPDIR is in claude-1002.',
  'Try garant.',
  'Clean. Copy outputs.',
  'There\'s a working notes file garcuev_rabochie_zametki.md — useful.',
  'The workbook is there. Let me look at the structure of the «Цены» sheet and the parameters.',
];

const RUSSIAN = [
  'Сверяю ссылки между разделами в последней версии договора и готовлю правки.',
  'OCR распознал устав, читаю п. 3.5.',
  'korporativny_dogovor_otel_expo_v8.docx — чистовая версия.',
  '[Скачать korporativny_dogovor_otel_expo_v8.docx](https://my.linkeon.io/smm-media/linkeon-chat-files/ed54bb01/korporativny_dogovor_otel_expo_v8.docx)',
  'That picture is the "Благо Твори 2027" leaflet. Скачаю её.',
];

describe('isEnglishNote', () => {
  it.each(NOTES)('английская рабочая заметка: %j', (t) => {
    expect(isEnglishNote(t)).toBe(true);
  });

  it.each(RUSSIAN)('русская реплика — не заметка: %j', (t) => {
    expect(isEnglishNote(t)).toBe(false);
  });

  it('несколько строк или длинный текст — уже не заметка, а содержание', () => {
    expect(isEnglishNote('My favourite TV series\n\nMy favourite TV series is "The Mentalist".')).toBe(false);
    expect(isEnglishNote('Let me look at it. '.repeat(20))).toBe(false);
  });

  it('одно слово, пробелы, имя файла — судить не о чем', () => {
    expect(isEnglishNote('Done.')).toBe(false);
    expect(isEnglishNote('  \n ')).toBe(false);
    expect(isEnglishNote('v8_pravki.docx')).toBe(false);
  });
});

describe('writtenInLatin', () => {
  it('реплика человека латиницей / кириллицей', () => {
    expect(writtenInLatin('Please translate the contract into English')).toBe(true);
    expect(writtenInLatin('да внести правки в части несоответствия разделов')).toBe(false);
    expect(writtenInLatin('проверь https://example.com/some/long/english/path')).toBe(false);
    expect(writtenInLatin('')).toBe(false);
  });
});

/** Прогон событий потока через фильтр: что ушло бы человеку. */
function run(f: EnglishNoteFilter, events: (string | { tool: true } | { end: true })[]): string {
  let out = '';
  for (const e of events) {
    if (typeof e === 'string') out += f.text(e);
    else if ('tool' in e) out += f.tool();
    else out += f.flush();
  }
  return out;
}
const TOOL = { tool: true as const };
const END = { end: true as const };

describe('EnglishNoteFilter', () => {
  it('английская заметка перед шагом работы отсекается, русский текст идёт', () => {
    const f = EnglishNoteFilter.forTurn('ru', 'внеси правки в договор');
    const out = run(f, [
      'Files are present. ', 'Let me look at the scratch working dirs.', TOOL,
      'Сверяю ссылки.', TOOL,
      'Я внёс правки в договор.', END,
    ]);
    expect(out).toBe('Сверяю ссылки.Я внёс правки в договор.');
    expect(f.dropped).toBe(1);
  });

  it('русский текст не задерживается: отдаётся с первым куском', () => {
    const f = EnglishNoteFilter.forTurn('ru', 'привет');
    expect(f.text('Сверяю')).toBe('Сверяю');
    expect(f.text(' ссылки')).toBe(' ссылки');
  });

  it('латинское начало русской реплики придерживается только до первой кириллицы', () => {
    const f = EnglishNoteFilter.forTurn('ru', 'привет');
    expect(f.text('OCR')).toBe('');
    expect(f.text(' распознал')).toBe('OCR распознал');
    expect(f.text(' устав.')).toBe(' устав.');
  });

  it('итоговый ответ (после него шага нет) не трогается, даже английский', () => {
    const f = EnglishNoteFilter.forTurn('ru', 'напиши два предложения на английском');
    const out = run(f, ['Here is the text.', ' It is short.', END]);
    expect(out).toBe('Here is the text. It is short.');
    expect(f.dropped).toBe(0);
  });

  it('английский многострочный текст перед шагом — содержание, не заметка', () => {
    const f = EnglishNoteFilter.forTurn('ru', 'подготовь письмо');
    const text = 'Dear Mr. Smith,\n\nplease find the contract attached.';
    expect(run(f, [text, TOOL])).toBe(text);
    expect(f.dropped).toBe(0);
  });

  it('пробелы перед шагом проходят как есть', () => {
    const f = EnglishNoteFilter.forTurn('ru', 'привет');
    expect(run(f, ['\n', TOOL])).toBe('\n');
  });

  it('человек пишет латиницей — фильтр выключен', () => {
    const f = EnglishNoteFilter.forTurn('ru', 'Please check the attached contract');
    expect(f.text('Let me look at the file.')).toBe('Let me look at the file.');
    expect(f.tool()).toBe('');
    expect(f.dropped).toBe(0);
  });

  it('язык профиля не русский — фильтр выключен', () => {
    const f = EnglishNoteFilter.forTurn('en', 'проверь договор');
    expect(f.text('Let me look at the file.')).toBe('Let me look at the file.');
    expect(f.dropped).toBe(0);
  });

  it('конец потока отдаёт придержанное', () => {
    const f = EnglishNoteFilter.forTurn('ru', 'привет');
    expect(f.text('Done reading the file.')).toBe('');
    expect(f.flush()).toBe('Done reading the file.');
    expect(f.flush()).toBe('');
  });
});
