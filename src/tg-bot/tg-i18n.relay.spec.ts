import { TG_LANGS, tgText } from './tg-i18n';

describe('строки хода через релей', () => {
  it.each(TG_LANGS)('%s: все три строки есть и не русские вне ru', (lang) => {
    for (const key of ['relay_waiting_web', 'relay_web_busy', 'relay_file_failed'] as const) {
      const t = tgText(lang, key, { name: 'plan.xlsx' });
      expect(t.length).toBeGreaterThan(10);
      if (lang !== 'ru') expect(t).not.toMatch(/[а-яё]/i);
    }
  });

  // Сообщение из Telegram, пока в вебе идёт ответ, сохранено, и бот ответит
  // на него сам — просить «напишите позже» нельзя: человек напишет второй раз.
  it('«в вебе ещё идёт ответ» — сообщение сохранено, ответ будет, писать заново не просим', () => {
    const ru = tgText('ru', 'relay_web_busy');
    expect(ru).toMatch(/сообщение сохранено — отвечу/);
    expect(ru).not.toMatch(/[Нн]апишите/);
    const en = tgText('en', 'relay_web_busy');
    expect(en).toMatch(/I'll answer it/);
    expect(en).not.toMatch(/write here/i);
  });

  it('en: имя файла — в типографских кавычках', () => {
    expect(tgText('en', 'relay_file_failed', { name: 'plan.xlsx' })).toContain('\u201cplan.xlsx\u201d');
  });

  it('имя файла подставляется', () => {
    expect(tgText('ru', 'relay_file_failed', { name: 'plan.xlsx' })).toContain('plan.xlsx');
  });
});
