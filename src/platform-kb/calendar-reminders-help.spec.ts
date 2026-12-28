import { calendars } from './articles/calendars';
import { routines } from './articles/routines';
import { renderArticle } from './render';

/**
 * Справка о напоминаниях и встречах без календаря (спека 2026-12-28-tg-bot-calendar-reminders,
 * часть 2). О Telegram здесь молчим: там это включается отдельно.
 */
describe('статья «Календари»: напоминания и встречи без календаря', () => {
  const web = renderArticle(calendars, 'ru', 'web');

  it('календарь подключать не обязательно — встречу хранит Linkeon', () => {
    expect(web).toContain('Календарь не подключён — встречу хранит Linkeon');
    expect(web).toContain('за 30 минут до начала');
  });

  it('о деле со временем напоминаем в этот час — если включены уведомления', () => {
    expect(web).toContain('О деле со временем приходит напоминание');
    expect(web).toContain('/profile?open=notifications');
  });

  it('отменить — попросить ассистента', () => {
    expect(web).toContain('попросить ассистента больше не напоминать');
  });

  it('прежней неполадки с Taler ID нет — в справке её тоже нет', () => {
    expect(web).not.toMatch(/известная неполадка|просит подключить календарь/);
  });

  it('«Напоминания»: разовое — дело, регулярное сообщение — здесь; статьи ссылаются друг на друга', () => {
    const r = renderArticle(routines, 'ru', 'web');
    expect(r).toContain('Разовое «напомни завтра в девять»');
    expect(routines.related).toContain('calendars');
    expect(calendars.related).toContain('routines');
  });
});
