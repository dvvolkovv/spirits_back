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

  it('курсив внутри жирного снимается вместе с жирным; жирный курсив — как раньше', () => {
    expect(markdownToTelegramText('**Важно: *срок* до**')).toBe('Важно: срок до');
    expect(markdownToTelegramText('***жирный курсив***')).toBe('жирный курсив');
  });

  // Адреса разделов кабинета ассистенты дают путём (/profile?open=zoom): в
  // Telegram путь бот принял бы за команду.
  it('ссылка с путём — от кабинета, //чужой адрес и прочие схемы — только текст', () => {
    expect(markdownToTelegramText('[Профиль](/profile?open=zoom)')).toBe('Профиль: https://my.linkeon.io/profile?open=zoom');
    expect(markdownToTelegramText('[x](//evil.com)')).toBe('x');
    expect(markdownToTelegramText('[x](javascript:alert(1))')).toBe('x');
  });

  it('почта и телефон — «текст: адрес» без схемы', () => {
    expect(markdownToTelegramText('[Позвонить](tel:+79000000000)')).toBe('Позвонить: +79000000000');
    expect(markdownToTelegramText('[Почта](mailto:help@linkeon.io)')).toBe('Почта: help@linkeon.io');
    expect(markdownToTelegramText('[help@linkeon.io](mailto:help@linkeon.io)')).toBe('help@linkeon.io');
  });

  it('строка-разделитель (* * *, - - -, ***, ___) — удаляется', () => {
    expect(markdownToTelegramText('до\n* * *\nпосле')).toBe('до\nпосле');
    expect(markdownToTelegramText('до\n- - -\nпосле')).toBe('до\nпосле');
    expect(markdownToTelegramText('***')).toBe('');
    expect(markdownToTelegramText('до\n___\nпосле')).toBe('до\nпосле');
  });

  it('цитата — без ведущего «>», пункт в цитате — пунктом', () => {
    expect(markdownToTelegramText('> **жирный**\n> - пункт в цитате\n>> вложенная\n>'))
      .toBe('жирный\n• пункт в цитате\nвложенная');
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

  it('картинка не по http (data:, путь) — вырезается целиком: не шлём и base64 в тексте не оставляем', () => {
    const p = splitRelayReply('Схема:\n![](data:image/png;base64,iVBORw0KGgo=)\n![x](/static/a.png)\nготово');
    expect(p.images).toEqual([]);
    expect(p.text).toBe('Схема:\n\nготово');
  });

  it('адрес со скобками — целиком: и у картинки, и у ссылки', () => {
    const p = splitRelayReply('![](https://a/x_(1).png)\n[Wiki](https://en.wikipedia.org/wiki/Foo_(bar))');
    expect(p.images).toEqual(['https://a/x_(1).png']);
    expect(p.text).toBe('Wiki: https://en.wikipedia.org/wiki/Foo_(bar)');
  });
});

// Метки веба (spirits_front src/utils/customMarkdown.tsx) модель копирует из
// общей с вебом истории лички; в Telegram их рисовать некому.
describe('метки веба {{…}}', () => {
  it('ссылка — «текст: адрес», путь — от кабинета, полный адрес — как есть', () => {
    expect(markdownToTelegramText('Откройте {{link: Кабинет | url: /profile?open=zoom}}.'))
      .toBe('Откройте Кабинет: https://my.linkeon.io/profile?open=zoom.');
    expect(markdownToTelegramText('{{link: Сайт | url: https://linkeon.io}}')).toBe('Сайт: https://linkeon.io');
  });

  it('кнопка — её подпись', () => {
    expect(markdownToTelegramText('Нажмите {{button: Пополнить | action: open_tokens | variant: primary | icon: Coins}} внизу'))
      .toBe('Нажмите Пополнить внизу');
  });

  it('озвучка, звонок, встреча и прочие — вырезаются', () => {
    const p = splitRelayReply(
      'Итог звонка.\n{{audio:id=0b8c3f2e-1111-4222-8333-944445555666}}\n' +
      '{{voice_call: id=0b8c3f2e-1111-4222-8333-944445555666}}\n' +
      'Встреча {{meeting_join: code=ABCDEF title=Планёрка}}\nдалее',
    );
    expect(p.text).toBe('Итог звонка.\n\nВстреча\nдалее');
  });

  // Маркеры старого пути бота (extractOutgoingMarkers в tg-bot.service.ts):
  // модель копирует их из истории группы (history холодного старта — из
  // tg_bot_messages), а в ходе через релей картинки и файлы приходят
  // инструментами — маркер не исполняется, а вырезается.
  it('маркеры старого пути бота вырезаются целиком, без исполнения', () => {
    const p = splitRelayReply(
      'Вот:\n{{image: кот}}\n{{file: url=https://x/a.pdf | name=a.pdf}}\n' +
      '{{image_edit: source=https://x/1.png | prompt=фон}} {{image_compose: sources=https://x/1.png,https://x/2.png | prompt=вместе}} ' +
      '{{upscale: source=https://x/1.png}} {{video: прибой}}\nПривет, {{name}}!',
    );
    expect(p.images).toEqual([]);
    expect(p.text).toBe('Вот:\n\nПривет, {{name}}!');
  });

  // У настоящих меток (кабинет и старый путь бота) двоеточие есть всегда;
  // голые {{link}} и {{image}} — заглушки в тексте («подставьте {{link}}»).
  it('{{link}} и {{image}} без двоеточия остаются', () => {
    expect(markdownToTelegramText('Подставьте {{link}} и {{image}}, а также {{file}}, {{video}}, {{button}}, {{audio}}.'))
      .toBe('Подставьте {{link}} и {{image}}, а также {{file}}, {{video}}, {{button}}, {{audio}}.');
  });

  it('фигурные скобки вне набора меток веба — обычный текст, не трогаем', () => {
    expect(markdownToTelegramText('Привет, {{name}}! {{что-то:новое}} {{linkage}} {{audiobook: x}}'))
      .toBe('Привет, {{name}}! {{что-то:новое}} {{linkage}} {{audiobook: x}}');
  });
});

describe('таблица с пустыми ячейками', () => {
  it('столбцы не съезжают', () => {
    expect(markdownToTelegramText('| a |  | c |\n|---|---|---|\n| 1 |  | 3 |')).toBe('a —  — c\n1 —  — 3');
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
    ['начала меток веба', '{{link: x'.repeat(N / 10)],
    ['адрес и открывающие скобки', '![](https://x' + '('.repeat(N)],
    ['начала ссылок с путём', '[a](/x'.repeat(N / 6)],
    ['ссылка и открывающие скобки', '[a](javascript:' + '('.repeat(N)],
    ['звёздочки через пробел и буква в конце', '* '.repeat(N / 2) + 'x'],
    ['уголки цитаты', '>'.repeat(N) + 'x'],
    ['начала меток озвучки', '{{audio'.repeat(N / 7)],
    ['начала маркеров бота', '{{image_'.repeat(N / 8)],
    ['скобки метки и пробелы', '{{' + ' '.repeat(N)],
    ['маркер без закрывающих скобок', '{{image:' + 'x'.repeat(N)],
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
