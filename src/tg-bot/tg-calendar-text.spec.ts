import { cardText, resultText, reminderText, whenText } from './tg-calendar-text';
import { TG_LANGS, TG_TEXTS } from './tg-i18n';

/** Что человек видит на карточке события и в напоминании. */
describe('тексты карточек календаря', () => {
  const NOW = '2026-12-28T20:00:00'; // местное время человека, понедельник
  const when = (event: any, lang = 'ru') => whenText(lang, { title: 'X', ...event }, NOW);

  it('когда: сегодня и завтра словом, дальше — день недели и дата', () => {
    expect(when({ datetime: '2026-12-28T21:00:00' })).toBe('сегодня, 21:00');
    expect(when({ datetime: '2026-12-29T09:00:00' })).toBe('завтра, вторник, 29 декабря, 09:00');
    expect(when({ datetime: '2026-12-31T15:30' })).toBe('четверг, 31 декабря, 15:30');
    expect(when({ datetime: '2027-02-01T15:30:00' })).toBe('понедельник, 1 февраля 2027 г., 15:30');
    expect(when({})).toBe('');
    expect(when({ datetime: 'завтра' })).toBe('');
  });

  it('повтор — правилом и концом, а не списком дат', () => {
    expect(when({ datetime: '2026-12-29T08:00:00', recurrence: { freq: 'daily', until: '2027-01-10' } })).toBe('каждый день, 08:00 — до 10 января 2027 г.');
    expect(when({ datetime: '2026-12-29T08:00:00', recurrence: { freq: 'daily', interval: 2, count: 5 } })).toBe('каждые 2 дн., 08:00 — всего 5');
    expect(when({ datetime: '2026-12-30T08:00:00', recurrence: { freq: 'weekly', byDay: ['WE', 'MO'], count: 6 } })).toBe('каждую неделю (пн, ср), 08:00 — всего 6');
    expect(when({ datetime: '2026-12-29T08:00:00', recurrence: { freq: 'weekly', interval: 2 } })).toBe('каждые 2 нед. (вт), 08:00');
  });

  it('набор дат — первые три и сколько ещё', () => {
    const dates = [29, 30, 31].map((d) => `2026-12-${d}T10:00:00`);
    expect(when({ dates: dates.slice(0, 2) })).toBe('29 дек., 10:00; 30 дек., 10:00');
    expect(when({ dates: [...dates, '2027-01-02T10:00:00', '2027-01-03T10:00:00'] })).toBe('29 дек., 10:00; 30 дек., 10:00; 31 дек., 10:00 (+2)');
  });

  it('карточка: название, когда, заметка и пересечение в поясе человека', () => {
    const p = { event: { title: 'Созвон', datetime: '2026-12-29T15:00:00', note: 'повестка' }, conflicts: [{ title: 'Приём', at: '2026-12-29T12:00:00Z' }], timezone: 'Europe/Moscow' };
    expect(cardText('ru', p as any, NOW)).toBe('Созвон\nзавтра, вторник, 29 декабря, 15:00\nповестка\n\nВ это время уже есть: Приём (15:00)');
    expect(cardText('ru', { ...p, conflicts: [], event: { title: 'Купить хлеб' } } as any, NOW)).toBe('Купить хлеб');
  });

  it('итог говорит, что случилось и придёт ли напоминание', () => {
    const p = { event: { title: 'Позвонить', datetime: '2026-12-29T09:00:00' }, kind: 'task' };
    const r = (o: any, kind = 'task', event: any = p.event) => resultText('ru', { ...p, event, kind } as any, o, NOW);
    expect(r({ outcome: 'accepted', reminder: true })).toBe('✓ Напомню: Позвонить\nзавтра, вторник, 29 декабря, 09:00');
    expect(r({ outcome: 'accepted' }, 'task', { title: 'Позвонить' })).toBe('✓ Записано в дела: Позвонить');
    expect(r({ outcome: 'accepted', reminder: false })).toBe('✓ Записано в дела: Позвонить\nзавтра, вторник, 29 декабря, 09:00\nНапоминание завести не получилось.');
    expect(r({ outcome: 'accepted', created: 1, failed: 0 }, 'event')).toBe('✓ В календаре: Позвонить\nзавтра, вторник, 29 декабря, 09:00');
    expect(r({ outcome: 'accepted', created: 3, failed: 2 }, 'event')).toContain('Записано 3 из 5.');
    const own = r({ outcome: 'accepted', storedIn: 'linkeon', reminder: true }, 'event');
    expect(own).toContain('✓ Записано: Позвонить');
    expect(own).toContain('Напомню за 30 минут');
    expect(own).toContain('/profile?open=calendars');
    expect(r({ outcome: 'accepted', storedIn: 'linkeon' }, 'event')).not.toContain('Напомню');
    expect(r({ outcome: 'already_accepted' })).toContain('✓ Уже добавлено: Позвонить');
    expect(r({ outcome: 'dismissed' })).toBe('Отклонено: Позвонить');
    expect(r({ outcome: 'already_dismissed' })).toBe('Отклонено: Позвонить');
    expect(r({ outcome: 'failed', error: 'CalDAV PUT failed: 500' })).toBe('Позвонить\nзавтра, вторник, 29 декабря, 09:00\n\nНе получилось записать. Нажмите «Добавить» ещё раз.');
  });

  it('напоминание: дело — названием, встреча — временем; опоздание названо', () => {
    const base = { title: 'Позвонить', occurrence: '2026-12-29T09:00:00', source: 'linkeon_task' };
    expect(reminderText('ru', base as any)).toBe('⏰ Позвонить');
    expect(reminderText('ru', { ...base, source: 'linkeon_event' } as any)).toBe('⏰ В 09:00 — Позвонить');
    expect(reminderText('ru', base as any, '09:00')).toBe('⏰ Позвонить\nДолжно было прийти в 09:00.');
  });

  it('семь языков: время 24-часовое, ни пустых мест, ни русского', () => {
    for (const lang of TG_LANGS) {
      const t = [
        when({ datetime: '2026-12-29T15:00:00' }, lang),
        when({ datetime: '2026-12-30T15:00:00', recurrence: { freq: 'weekly', byDay: ['MO'], until: '2027-03-01' } }, lang),
        resultText(lang, { event: { title: 'X', datetime: '2026-12-29T15:00:00' }, kind: 'event' } as any, { outcome: 'accepted', storedIn: 'linkeon', reminder: true } as any, NOW),
        reminderText(lang, { title: 'X', occurrence: '2026-12-29T15:00:00', source: 'linkeon_event' } as any, '14:30'),
      ].join('\n');
      expect(t).toContain('15:00');
      expect(t).not.toMatch(/\{\w+\}|undefined|Invalid/);
      if (lang !== 'ru') expect(t).not.toMatch(/[а-яё]/i);
      // Кнопка в сообщении о сбое называется так же, как на карточке.
      expect(TG_TEXTS[lang].cal_failed).toContain(TG_TEXTS[lang].cal_add_btn);
    }
  });
});
