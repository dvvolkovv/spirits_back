import { TG_LANGS, tgText } from './tg-i18n';

describe('строки хода через релей', () => {
  it.each(TG_LANGS)('%s: все три строки есть и не русские вне ru', (lang) => {
    for (const key of ['relay_waiting_web', 'relay_web_busy', 'relay_file_failed'] as const) {
      const t = tgText(lang, key, { name: 'plan.xlsx' });
      expect(t.length).toBeGreaterThan(10);
      if (lang !== 'ru') expect(t).not.toMatch(/[а-яё]/i);
    }
  });

  // Повторного хода после занятости нет: сохранённая реплика попадёт в хвост,
  // только когда человек напишет снова. Обещать ответить самому нельзя.
  it('«в вебе ещё идёт ответ» — сообщение сохранено, просим написать ещё раз, ответить сами не обещаем', () => {
    const ru = tgText('ru', 'relay_web_busy');
    expect(ru).toMatch(/сообщение сохранено/);
    expect(ru).toMatch(/напишите сюда ещё раз/);
    expect(ru).not.toMatch(/отвечу на него|как только закончу/);
    const en = tgText('en', 'relay_web_busy');
    expect(en).toMatch(/write here again/);
    expect(en).not.toMatch(/I'll answer it|as soon as I'm done/);
  });

  it('en: имя файла — в типографских кавычках', () => {
    expect(tgText('en', 'relay_file_failed', { name: 'plan.xlsx' })).toContain('\u201cplan.xlsx\u201d');
  });

  it('имя файла подставляется', () => {
    expect(tgText('ru', 'relay_file_failed', { name: 'plan.xlsx' })).toContain('plan.xlsx');
  });
});
