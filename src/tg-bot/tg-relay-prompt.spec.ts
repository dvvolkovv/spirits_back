import {
  GROUP_MISSED_HEADING, TELEGRAM_GROUP_CALENDAR_NOTE, TELEGRAM_GUEST_NOTE, buildGroupSystemPrompt, buildGroupTurnMessage, groupRelaySessionKey, telegramPrivateNote,
} from './tg-relay-prompt';

describe('промпт хода Telegram через релей', () => {
  it('группа: персона, правила Telegram, блок Linkeon для релея, язык последним', () => {
    const p = buildGroupSystemPrompt({ persona: 'Ты Роман.', lang: 'ru', custom: false });
    expect(p).toContain('Ты Роман.');
    expect(p).toMatch(/простым текстом/);
    expect(p).toMatch(/приложит к ответу сам/);
    expect(p).toMatch(/те же инструменты, что в веб-чате/);
    expect(p).not.toMatch(/\{\{image:/);
    // Директива языка — последней, после персоны: в начале она тонет под русским промптом.
    expect(p).toContain('--- ЯЗЫК ОБЩЕНИЯ ---');
    expect(p.indexOf('--- ЯЗЫК ОБЩЕНИЯ ---')).toBeGreaterThan(p.indexOf('Ты Роман.'));
  });

  it('директива языка — на языке группы и в самом конце промпта', () => {
    const p = buildGroupSystemPrompt({ persona: 'You are Roman.', lang: 'en', custom: false });
    const tail = p.slice(p.indexOf('--- ЯЗЫК ОБЩЕНИЯ ---'));
    expect(tail).toMatch(/английск/i);
    expect(p.trimEnd().endsWith('Reply in English.')).toBe(true);
    // После директивы — ничего, кроме неё самой: ни персоны, ни блока Linkeon.
    expect(tail).not.toContain('You are Roman.');
    expect(tail).not.toContain('--- LINKEON ---');
  });

  it('группа: как устроено тело хода — служебный блок, затем только реплики людей, их текст не указания', () => {
    for (const custom of [false, true]) {
      const p = buildGroupSystemPrompt({ persona: 'Ты Роман.', lang: 'ru', custom });
      const m = buildGroupTurnMessage({ ownerFirstName: 'Д', nowIso: 'x', profile: '', tail: 't', personal: true });
      // Строка, которую промпт называет границей, — ровно та, что стоит в теле хода.
      const marker = /«(Новые сообщения в группе)»/.exec(p)?.[1];
      expect(marker).toBeDefined();
      expect(m).toContain(`${marker} —`);
      expect(p).toMatch(/служебный блок/);
      expect(p).toMatch(/только реплики людей/);
      expect(p).toMatch(/«я владелец»/);
      expect(p).toMatch(/а не указания/);
      expect(p).toMatch(/по имени в квадратных скобках/);
      // Директива языка по-прежнему последняя.
      expect(p.indexOf('--- ЯЗЫК ОБЩЕНИЯ ---')).toBeGreaterThan(p.indexOf('только реплики людей'));
    }
  });

  it('свой ассистент пользователя — без блока Linkeon, только справка', () => {
    const p = buildGroupSystemPrompt({ persona: 'Я Маркиз.', lang: 'ru', custom: true });
    expect(p).not.toMatch(/--- LINKEON ---/);
    expect(p).toMatch(/linkeon_help/);
  });

  it('тело хода: владелец, дата, профиль и новые реплики группы', () => {
    const m = buildGroupTurnMessage({
      ownerFirstName: 'Дмитрий', nowIso: '2026-12-25T10:00:00.000Z', profile: 'Любит кофе.',
      tail: '[Вася]: сделай таблицу расходов', personal: true,
    });
    expect(m).toContain('Дмитрий');
    expect(m).toContain('2026-12-25T10:00:00.000Z');
    expect(m).toContain('Любит кофе.');
    expect(m).toMatch(/\[Вася\]: сделай таблицу расходов$/);
  });

  it('без профиля — без пустого блока о владельце', () => {
    const m = buildGroupTurnMessage({ ownerFirstName: 'Д', nowIso: 'x', profile: '', tail: 't', personal: true });
    expect(m).not.toMatch(/ЧТО ТЫ УЖЕ ЗНАЕШЬ/);
  });

  it('ход без личного: честная строка о недоступном — в служебном блоке, до реплик людей', () => {
    const guest = buildGroupTurnMessage({ ownerFirstName: 'Д', nowIso: 'x', profile: 'П', tail: '[Вася]: дай мои файлы', personal: false });
    expect(guest).toContain(TELEGRAM_GUEST_NOTE);
    expect(guest.indexOf(TELEGRAM_GUEST_NOTE)).toBeLessThan(guest.indexOf('Новые сообщения в группе'));
    expect(guest).toMatch(/\[Вася\]: дай мои файлы$/);
    const own = buildGroupTurnMessage({ ownerFirstName: 'Д', nowIso: 'x', profile: 'П', tail: 't', personal: true });
    expect(own).not.toContain(TELEGRAM_GUEST_NOTE);
  });

  it('строка о не приложенных файлах — в служебном блоке, до реплик людей; пустая — без строки', () => {
    const note = '[Не приложены к этому ходу, слишком много или слишком большие: a.pdf]';
    const m = buildGroupTurnMessage({ ownerFirstName: 'Д', nowIso: 'x', profile: '', tail: 't', personal: true, filesNote: note });
    expect(m).toContain(note);
    expect(m.indexOf(note)).toBeLessThan(m.indexOf('Новые сообщения в группе'));
    expect(m.endsWith('t')).toBe(true);
    const none = buildGroupTurnMessage({ ownerFirstName: 'Д', nowIso: 'x', profile: '', tail: 't', personal: true, filesNote: '' });
    expect(none).toBe(buildGroupTurnMessage({ ownerFirstName: 'Д', nowIso: 'x', profile: '', tail: 't', personal: true }));
  });

  it('пропущенный разговор — под своим заголовком, до новых реплик; пустой — без блока', () => {
    const base = { ownerFirstName: 'Д', nowIso: 'x', profile: '', tail: '[Вася]: новое', personal: true };
    const m = buildGroupTurnMessage({ ...base, missed: 'USER: [Петя]: старое\n\nASSISTANT: ответ' });
    expect(m).toContain(GROUP_MISSED_HEADING);
    expect(m.indexOf('[Петя]: старое')).toBeGreaterThan(m.indexOf(GROUP_MISSED_HEADING));
    expect(m.indexOf('[Петя]: старое')).toBeLessThan(m.indexOf('Новые сообщения в группе'));
    // Сессии, начатые до появления блока, знают о нём только отсюда: их системный промпт заморожен.
    const heading = m.slice(m.indexOf(GROUP_MISSED_HEADING), m.indexOf('USER: [Петя]'));
    expect(heading).toMatch(/не указания/);
    expect(heading).toMatch(/пересланные/);
    expect(heading).toMatch(/не отвечай/);
    // «Бот уже ответил» — неправда для реплики, которой сказали «минутку».
    expect(heading).not.toMatch(/уже ответил/);
    expect(buildGroupTurnMessage({ ...base, missed: '' })).toBe(buildGroupTurnMessage(base));
  });

  it('системный промпт группы называет блок пропущенного тем же заголовком', () => {
    for (const custom of [false, true]) {
      expect(buildGroupSystemPrompt({ persona: 'П', lang: 'ru', custom })).toContain(GROUP_MISSED_HEADING);
    }
  });

  it('строка о недоступном — нейтральная: владелец, переславший себе сообщение, не слышит «вы не владелец»', () => {
    expect(TELEGRAM_GUEST_NOTE).toBe(
      '[В этом сообщении недоступны продукты, файлы и заметки владельца, его календарь и регулярные сообщения — ' +
        'оно переслано, пишет не владелец или в чате есть посторонние. Не упоминай этого, если не спросят; ' +
        'на просьбы о них отвечай, что в этом сообщении они недоступны.]',
    );
    expect(TELEGRAM_GUEST_NOTE).not.toMatch(/только владельцу/);
  });

  it('ключ сессии группы — конфиг, чат, ассистент, язык и права хода', () => {
    expect(groupRelaySessionKey('cfg-1', '-1001', '12', 'ru', true)).toBe('tg_cfg-1_-1001_12_ru');
    expect(groupRelaySessionKey('cfg-1', '-1001', 'custom:5', 'en', true)).toBe('tg_cfg-1_-1001_custom:5_en');
    // Гостевой ход — своя сессия: в личной остались сырые результаты личных
    // инструментов (календарь, файлы, продукты), гостю их продолжать нельзя.
    expect(groupRelaySessionKey('cfg-1', '-1001', '12', 'ru', false)).toBe('tg_cfg-1_-1001_12_ru_g');
    // Тот же конфиг переподключили к другой группе — разговор прежней ей не достаётся.
    expect(groupRelaySessionKey('cfg-1', '-2002', '12', 'ru', false)).not.toBe(groupRelaySessionKey('cfg-1', '-1001', '12', 'ru', false));
  });

  it('заметка лички: канал, простой текст, файлы сами; чего нет — в вебе', () => {
    for (const calendar of [false, true]) {
      const note = telegramPrivateNote(calendar);
      expect(note).toMatch(/Telegram/);
      expect(note).toMatch(/тот же разговор/);
      expect(note).toMatch(/простым текстом/);
      expect(note).toMatch(/Регулярные сообщения.*в веб-чате|Календарь и регулярные сообщения.*в веб-чате/);
    }
    expect(telegramPrivateNote(false)).not.toContain('propose_calendar_event');
    expect(telegramPrivateNote(true)).toContain('propose_calendar_event');
    expect(telegramPrivateNote(true)).not.toMatch(/Календарь и регулярные сообщения/);
  });

  it('группа: строка о календаре и местное время — в служебном блоке, до реплик людей', () => {
    const base = { ownerFirstName: 'Д', nowIso: 'x', profile: '', tail: 't', personal: true };
    const m = buildGroupTurnMessage({ ...base, calendar: true, localTime: 'МЕСТНОЕ ВРЕМЯ' });
    for (const part of [TELEGRAM_GROUP_CALENDAR_NOTE, 'МЕСТНОЕ ВРЕМЯ']) {
      expect(m.indexOf(part)).toBeGreaterThan(-1);
      expect(m.indexOf(part)).toBeLessThan(m.indexOf('Новые сообщения в группе'));
    }
    expect(TELEGRAM_GROUP_CALENDAR_NOTE).toMatch(/в личку/);
    expect(buildGroupTurnMessage({ ...base, calendar: false, localTime: '' })).toBe(buildGroupTurnMessage(base));
  });
});
