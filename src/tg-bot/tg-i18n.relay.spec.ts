import { TG_LANGS, tgText } from './tg-i18n';

describe('строки хода через релей', () => {
  it.each(TG_LANGS)('%s: все три строки есть и не русские вне ru', (lang) => {
    for (const key of ['relay_waiting_web', 'relay_web_busy', 'relay_file_failed'] as const) {
      const t = tgText(lang, key, { name: 'plan.xlsx' });
      expect(t.length).toBeGreaterThan(10);
      if (lang !== 'ru') expect(t).not.toMatch(/[а-яё]/i);
    }
  });

  it('имя файла подставляется', () => {
    expect(tgText('ru', 'relay_file_failed', { name: 'plan.xlsx' })).toContain('plan.xlsx');
  });
});
