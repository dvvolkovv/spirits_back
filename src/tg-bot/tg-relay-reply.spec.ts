import { markdownToTelegramText, relayHistoryText, splitRelayReply } from './tg-relay-reply';

describe('markdownToTelegramText', () => {
  it('заголовки, жирный, курсив, код, списки', () => {
    const md = '## План\n**Итог:** *готово*\n- первое\n* второе\n`npm ci`';
    expect(markdownToTelegramText(md)).toBe('План\nИтог: готово\n• первое\n• второе\nnpm ci');
  });

  it('таблица — строками, разделитель выкинут', () => {
    const md = '| Месяц | Сумма |\n|---|---:|\n| Январь | 100 |';
    expect(markdownToTelegramText(md)).toBe('Месяц — Сумма\nЯнварь — 100');
  });

  it('ссылки — «текст: адрес», голый адрес не дублируется', () => {
    expect(markdownToTelegramText('[Кабинет](https://my.linkeon.io/profile)')).toBe('Кабинет: https://my.linkeon.io/profile');
    expect(markdownToTelegramText('[https://x.io](https://x.io)')).toBe('https://x.io');
  });

  it('код в ограждении — как есть, без значков ограждения', () => {
    expect(markdownToTelegramText('```\n**не трогать**\n```')).toBe('**не трогать**');
  });

  it('подчёркивания в именах файлов не трогает, лишние пустые строки схлопывает', () => {
    expect(markdownToTelegramText('файл my_plan_v2.xlsx\n\n\n\nконец')).toBe('файл my_plan_v2.xlsx\n\nконец');
  });

  // Служебные реплики релея (notice) приходят курсивом через подчёркивания.
  it('курсив _…_ — без подчёркиваний, внутри слов не трогает', () => {
    expect(markdownToTelegramText('_(Ответила запасная модель.)_')).toBe('(Ответила запасная модель.)');
    expect(markdownToTelegramText('файл my_plan_v2.xlsx')).toBe('файл my_plan_v2.xlsx');
    expect(markdownToTelegramText('пример: _важно_, дальше')).toBe('пример: важно, дальше');
  });

  it('курсив звёздочками и подчёркиваниями в одной строке', () => {
    expect(markdownToTelegramText('*важно* и _тоже_')).toBe('важно и тоже');
  });

  // Звёздочка рядом с буквой или цифрой — не курсив: формулы, умножение, маски.
  it('звёздочки в формуле, умножении и масках файлов остаются', () => {
    expect(markdownToTelegramText('Формула `=B2*C2*D2` в ячейке E2')).toBe('Формула =B2*C2*D2 в ячейке E2');
    expect(markdownToTelegramText('2*3*4 = 24')).toBe('2*3*4 = 24');
    expect(markdownToTelegramText('Файлы *.xlsx и *.csv')).toBe('Файлы *.xlsx и *.csv');
  });

  it('курсив звёздочками в обычной фразе по-прежнему снимается', () => {
    expect(markdownToTelegramText('Это *очень важно* для нас.')).toBe('Это очень важно для нас.');
  });

  it('инлайн-код — как есть, разметка внутри не обрабатывается', () => {
    expect(markdownToTelegramText('`**не жирный**` и `[a](https://x.io)` и `_x_`'))
      .toBe('**не жирный** и [a](https://x.io) и _x_');
  });
});

describe('splitRelayReply', () => {
  it('картинки, видео и метки веба уходят из текста', () => {
    const raw =
      'Вот обложка:\n![](https://s3.linkeon.io/img/a.png)\n' +
      '[VIDEO_JOB:0b8c3f2e-1111-4222-8333-944445555666]\n' +
      '[CALENDAR_PROPOSAL:abc]\n**Готово.**';
    const p = splitRelayReply(raw);
    expect(p.images).toEqual(['https://s3.linkeon.io/img/a.png']);
    expect(p.text).toBe('Вот обложка:\n\nГотово.');
  });

  // Видео хода бот берёт из video_jobs (runChannelTurn.videoJobIds): метку
  // модель пишет, только копируя её из общей с вебом истории лички, — это
  // старый ролик, и бот прислал бы его ещё раз.
  it('метка видео вырезается, но id не возвращается', () => {
    const p = splitRelayReply('Готово.\n[VIDEO_JOB:0b8c3f2e-1111-4222-8333-944445555666]');
    expect(p.text).toBe('Готово.');
    expect(p).not.toHaveProperty('videoJobIds');
    expect(Object.keys(p).sort()).toEqual(['images', 'text']);
  });

  it('повторы не задваиваются', () => {
    const p = splitRelayReply('![](https://a/1.png) ![x](https://a/1.png)');
    expect(p.images).toEqual(['https://a/1.png']);
  });
});

describe('relayHistoryText', () => {
  it('текст, картинки и имена файлов — чтобы бот помнил, что прислал', () => {
    const p = splitRelayReply('Готово ![](https://a/1.png)');
    expect(relayHistoryText(p, [{ name: 'plan.xlsx' }])).toBe('Готово\n🖼 https://a/1.png\n📎 plan.xlsx');
  });
});

// Бэктрекинг регулярок на злом ответе модели держал бы весь API: pm2 — один
// процесс. Замеры ревьюера: 32 000 «[» — 344 мс, рост квадратичный.
describe('разбор не встаёт на злых строках', () => {
  const N = 100_000;
  it.each([
    ['пробелы и буква в конце', ' '.repeat(N) + 'x'],
    ['буква, пробелы, буква', 'a' + ' '.repeat(N) + 'b'],
    ['разделитель таблицы и пробелы', '---' + ' '.repeat(N) + 'x'],
    ['открывающие скобки', '['.repeat(N)],
    ['начала картинок', '!['.repeat(N)],
    ['начала ссылок', '[a](https://x'.repeat(N / 10)],
    ['начала метки календаря', '[CALENDAR_PROPOSAL:'.repeat(N / 10)],
  ])('%s — быстрее 200 мс', (_name, s) => {
    const t0 = Date.now();
    splitRelayReply(s);
    markdownToTelegramText(s);
    expect(Date.now() - t0).toBeLessThan(200);
  });

  it('вход длиннее 200 000 знаков обрезается с «…»', () => {
    const t = markdownToTelegramText('a'.repeat(250_000));
    expect(t).toHaveLength(200_001);
    expect(t.endsWith('a…')).toBe(true);
    const p = splitRelayReply('b'.repeat(250_000));
    expect(p.text).toHaveLength(200_001);
    expect(p.text.endsWith('b…')).toBe(true);
  });
});
